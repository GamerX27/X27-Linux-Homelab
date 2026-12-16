package storefetch

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
)

type entry struct {
	name, body string
	flag       byte
}

func archive(t *testing.T, commit string, entries []entry) []byte {
	var b bytes.Buffer
	gz := gzip.NewWriter(&b)
	tw := tar.NewWriter(gz)
	if commit != "" {
		tw.WriteHeader(&tar.Header{Typeflag: tar.TypeXGlobalHeader, Name: "pax_global_header", PAXRecords: map[string]string{"comment": commit}})
	}
	for _, e := range entries {
		h := &tar.Header{Name: e.name, Mode: 0o644, Typeflag: e.flag}
		switch e.flag {
		case tar.TypeReg:
			h.Size = int64(len(e.body))
		case tar.TypeSymlink:
			h.Linkname = e.body
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if e.flag == tar.TypeReg {
			tw.Write([]byte(e.body))
		}
	}
	tw.Close()
	gz.Close()
	return b.Bytes()
}

// The repo's own store/ folder as an archive like Forgejo's.
func repoArchive(t *testing.T, commit string, change func(rel, body string) string) []byte {
	seed := catalog.SeedDir()
	var es []entry
	filepath.Walk(seed, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(seed, p)
		b, _ := os.ReadFile(p)
		body := string(b)
		if change != nil {
			body = change(filepath.ToSlash(rel), body)
		}
		es = append(es, entry{name: "x27-linux-homelab/store/" + filepath.ToSlash(rel), body: body, flag: tar.TypeReg})
		return nil
	})
	es = append(es, entry{name: "x27-linux-homelab/README.md", body: "not the store", flag: tar.TypeReg})
	return archive(t, commit, es)
}

func TestUnpackKeepsOnlyTheStore(t *testing.T) {
	dir := t.TempDir()
	commit, err := Unpack(bytes.NewReader(archive(t, "0123456789abcdef0123456789abcdef01234567", []entry{
		{name: "repo/README.md", body: "x", flag: tar.TypeReg},
		{name: "repo/store/", flag: tar.TypeDir},
		{name: "repo/store/store.json", body: `{"format":1}`, flag: tar.TypeReg},
		{name: "repo/store/apps/a/link", body: "/etc/shadow", flag: tar.TypeSymlink},
		{name: "repo/store/../../escape", body: "x", flag: tar.TypeReg},
		{name: "repo/other/store/evil", body: "x", flag: tar.TypeReg},
	})), dir)
	if err != nil {
		t.Fatal(err)
	}
	if commit != "0123456789abcdef0123456789abcdef01234567" {
		t.Errorf("commit %q", commit)
	}
	var got []string
	filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		rel, _ := filepath.Rel(dir, p)
		got = append(got, rel)
		return nil
	})
	if strings.Join(got, ",") != ".,store.json" {
		t.Errorf("unpacked %v", got)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(filepath.Dir(dir)), "escape")); err == nil {
		t.Error("a path left the folder")
	}
	if _, err := Unpack(bytes.NewReader(archive(t, "", []entry{{name: "repo/README.md", body: "x", flag: tar.TypeReg}})), t.TempDir()); err == nil {
		t.Error("an archive without store/ was accepted")
	}
}

func TestCheckDownloadsSwapsAndFallsBack(t *testing.T) {
	before := catalog.Current()
	defer catalog.Use(before.Dir, before.From)

	body := repoArchive(t, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nil)
	var asked []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.URL.Path)
		if strings.HasPrefix(r.URL.Path, "/down/") {
			http.Error(w, "no", http.StatusBadGateway)
			return
		}
		w.Write(body)
	}))
	defer srv.Close()

	f := New(t.TempDir())
	f.Sources = []string{srv.URL + "/down/{branch}.tar.gz", srv.URL + "/up/{branch}.tar.gz"}
	changed, err := f.Check(context.Background(), "testing")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(asked, " ") != "/down/testing.tar.gz /up/testing.tar.gz" {
		t.Errorf("asked %v", asked)
	}
	// Same files as the built-in copy: now the downloaded copy, but nothing changed.
	st := f.Status()
	if changed || st.From != "download" || st.Commit[:4] != "aaaa" || st.Branch != "testing" {
		t.Errorf("changed=%v status %+v", changed, st)
	}

	// A new version of an app: swapped in, and the old copy kept.
	body = repoArchive(t, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", func(rel, b string) string {
		if rel == "apps/it-tools/app.json" {
			return strings.Replace(b, `"name": "IT-Tools"`, `"name": "IT Tools 2"`, 1)
		}
		return b
	})
	if changed, err = f.Check(context.Background(), "testing"); err != nil || !changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	if a, _ := catalog.Get("it-tools"); a.Name != "IT Tools 2" {
		t.Errorf("not swapped: %s", a.Name)
	}
	if _, err := os.Stat(filepath.Join(f.Root, "previous", "store.json")); err != nil {
		t.Error("no previous copy kept")
	}

	// A broken store is turned down and the machine stays on what it has.
	version := catalog.Current().Version
	body = repoArchive(t, "cccccccccccccccccccccccccccccccccccccccc", func(rel, b string) string {
		if rel == "apps/jellyfin/compose.yml" {
			return b + "\n[[ .Nope"
		}
		return b
	})
	if _, err = f.Check(context.Background(), "testing"); err == nil || !strings.Contains(err.Error(), "turned down") {
		t.Fatalf("broken store: %v", err)
	}
	if catalog.Current().Version != version || f.Status().Error == "" {
		t.Error("a broken store replaced the working one, or the failure isn't shown")
	}

	// A newer dashboard's store (higher format) is turned down too.
	body = repoArchive(t, "dddddddddddddddddddddddddddddddddddddddd", func(rel, b string) string {
		if rel == "store.json" {
			return fmt.Sprintf(`{"format": %d}`, catalog.Format+1)
		}
		return b
	})
	if _, err = f.Check(context.Background(), "testing"); err == nil {
		t.Fatal("a newer format was used")
	}

	// After a restart the downloaded copy is used again.
	g := New(f.Root)
	g.Start()
	if st := g.Status(); st.From != "download" || st.Commit[:4] != "bbbb" {
		t.Errorf("after restart: %+v", st)
	}
	// A downloaded copy that doesn't load anymore falls back to the one before it.
	os.WriteFile(filepath.Join(f.Root, "active", "store.json"), []byte("{"), 0o644)
	g.Start()
	if st := g.Status(); st.From != "download" || st.Version == version {
		t.Errorf("no fallback to previous: %+v", st)
	}
}

func TestBranch(t *testing.T) {
	for ch, want := range map[string]string{"stable": "main", "testing": "testing", "": "main"} {
		if Branch(ch) != want {
			t.Errorf("%q -> %s", ch, Branch(ch))
		}
	}
}
