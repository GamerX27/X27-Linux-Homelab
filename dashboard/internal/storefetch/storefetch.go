// Package storefetch keeps the App store (internal/catalog) up to date without an OS update.
//
// The store is the store/ folder of the X27-Linux-Homelab repo. The OS image ships a copy;
// this package downloads the repo's archive for the machine's channel (main for stable,
// testing for testing), keeps only store/, checks it (catalog.Check: the format is one this
// dashboard reads, every app loads and renders) and only then makes it the store in use.
// A store that fails the check is never used: the machine stays on the copy it has.
//
// On disk (StateDir/store): active/ is the downloaded store in use, previous/ the one before
// it (used when active/ doesn't load anymore), state.json what was downloaded and when.
// Without a downloaded copy the OS image's copy is used.
package storefetch

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
)

// Sources are where the store is downloaded from, tried in order. {branch} is replaced.
// $DASHBOARD_STORE_URL (comma-separated, same placeholder) replaces them, e.g. for a fork.
var Sources = []string{
	"https://git.xlabsx27.com/XlabsX27/X27-Linux-Homelab/archive/{branch}.tar.gz",
	"https://codeload.github.com/gamerx27/x27-linux-homelab/tar.gz/refs/heads/{branch}",
}

// Limits for a downloaded archive: the whole repo is well under a megabyte.
const (
	maxArchive = 64 << 20 // compressed download
	maxStore   = 32 << 20 // store/ unpacked
	maxFile    = 4 << 20
	maxFiles   = 5000
)

// Status is what the App store page shows about the store.
type Status struct {
	catalog.Info
	Branch   string `json:"branch,omitempty"`
	Commit   string `json:"commit,omitempty"`   // the repo commit the download came from
	Updated  int64  `json:"updated,omitempty"`  // when the store in use was downloaded
	Checked  int64  `json:"checked,omitempty"`  // the last check that reached the server
	Error    string `json:"error,omitempty"`    // what went wrong in the last check
	Checking bool   `json:"checking,omitempty"` // a check is running now
}

type state struct {
	Branch  string `json:"branch"`
	Commit  string `json:"commit"`
	Updated int64  `json:"updated"`
	Checked int64  `json:"checked"`
}

type Fetcher struct {
	Root    string // StateDir/store
	Sources []string
	Client  *http.Client

	mu       sync.Mutex // guards st, lastErr, checking
	st       state
	lastErr  string
	checking bool
	run      sync.Mutex // one check at a time
}

func New(root string) *Fetcher {
	src := Sources
	if v := os.Getenv("DASHBOARD_STORE_URL"); v != "" {
		src = nil
		for _, u := range strings.Split(v, ",") {
			if u = strings.TrimSpace(u); u != "" {
				src = append(src, u)
			}
		}
	}
	return &Fetcher{Root: root, Sources: src, Client: &http.Client{Timeout: 2 * time.Minute}}
}

// Start uses the downloaded store when there is one that loads (active, else previous),
// and the OS image's copy otherwise.
func (f *Fetcher) Start() {
	b, _ := os.ReadFile(filepath.Join(f.Root, "state.json"))
	f.mu.Lock()
	json.Unmarshal(b, &f.st)
	f.mu.Unlock()
	for _, d := range []string{"active", "previous"} {
		dir := filepath.Join(f.Root, d)
		if _, err := os.Stat(dir); err != nil {
			continue
		}
		if err := catalog.Use(dir, "download"); err != nil {
			log.Printf("app store: the downloaded copy in %s doesn't load: %v", dir, err)
			continue
		}
		return
	}
	if err := catalog.Use(catalog.SeedDir(), "built-in"); err != nil {
		log.Printf("app store: the built-in copy doesn't load: %v", err)
	}
}

func (f *Fetcher) Status() Status {
	f.mu.Lock()
	defer f.mu.Unlock()
	s := Status{Info: catalog.Current(), Checked: f.st.Checked, Error: f.lastErr, Checking: f.checking}
	if s.From == "download" {
		s.Branch, s.Commit, s.Updated = f.st.Branch, f.st.Commit, f.st.Updated
	}
	return s
}

// Check downloads the store of branch and uses it when it differs from the one in use.
// changed says it switched.
func (f *Fetcher) Check(ctx context.Context, branch string) (changed bool, err error) {
	f.run.Lock()
	defer f.run.Unlock()
	f.mu.Lock()
	f.checking = true
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		f.checking = false
		if err != nil {
			f.lastErr = err.Error()
		} else {
			f.lastErr = ""
		}
		f.mu.Unlock()
	}()
	if err := os.MkdirAll(f.Root, 0o755); err != nil {
		return false, err
	}
	incoming, err := os.MkdirTemp(f.Root, "incoming-")
	if err != nil {
		return false, err
	}
	defer os.RemoveAll(incoming)
	var commit string
	var errs []string
	for _, src := range f.Sources {
		url := strings.ReplaceAll(src, "{branch}", branch)
		os.RemoveAll(incoming)
		os.MkdirAll(incoming, 0o755)
		if commit, err = f.download(ctx, url, incoming); err == nil {
			break
		}
		errs = append(errs, fmt.Sprintf("%s: %v", hostOf(url), err))
	}
	if err != nil {
		return false, errors.New("couldn't download the App store: " + strings.Join(errs, "; "))
	}
	now := time.Now().Unix()
	if _, err := catalog.Check(incoming); err != nil {
		return false, fmt.Errorf("the downloaded App store was turned down: %w", err)
	}
	version, err := catalog.TreeHash(incoming)
	if err != nil {
		return false, err
	}
	cur := catalog.Current()
	if cur.From == "download" && cur.Version == version {
		f.save(func(s *state) { s.Checked, s.Branch = now, branch })
		return false, nil
	}
	active, previous := filepath.Join(f.Root, "active"), filepath.Join(f.Root, "previous")
	os.RemoveAll(previous)
	if _, err := os.Stat(active); err == nil {
		if err := os.Rename(active, previous); err != nil {
			return false, err
		}
	}
	if err := os.Rename(incoming, active); err != nil {
		os.Rename(previous, active)
		return false, err
	}
	os.Chmod(active, 0o755)
	if err := catalog.Use(active, "download"); err != nil {
		return false, err
	}
	f.save(func(s *state) { *s = state{Branch: branch, Commit: commit, Updated: now, Checked: now} })
	log.Printf("app store: now on %s (%s, commit %s)", version, branch, short(commit))
	return cur.Version != version, nil
}

func (f *Fetcher) save(change func(*state)) {
	f.mu.Lock()
	change(&f.st)
	b, _ := json.MarshalIndent(f.st, "", "  ")
	f.mu.Unlock()
	tmp := filepath.Join(f.Root, "state.json.tmp")
	if os.WriteFile(tmp, append(b, '\n'), 0o644) == nil {
		os.Rename(tmp, filepath.Join(f.Root, "state.json"))
	}
}

// download fetches a repo archive (.tar.gz) and unpacks its store/ folder into dir. It
// returns the commit the archive was made from (git archive puts it in a pax header).
func (f *Fetcher) download(ctx context.Context, url, dir string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "x27-dashboard")
	resp, err := f.Client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return Unpack(io.LimitReader(resp.Body, maxArchive), dir)
}

// Unpack writes the store/ folder of a repo archive (.tar.gz, one top folder) into dir.
// Only regular files and folders are written; links and anything outside store/ are skipped.
func Unpack(r io.Reader, dir string) (commit string, err error) {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return "", err
	}
	tr := tar.NewReader(gz)
	var total int64
	files := 0
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
		if h.Typeflag == tar.TypeXGlobalHeader {
			if c := h.PAXRecords["comment"]; len(c) >= 7 && len(c) <= 64 {
				commit = c
			}
			continue
		}
		name := path.Clean(strings.TrimPrefix(h.Name, "/"))
		_, rest, ok := strings.Cut(name, "/") // the archive's top folder
		if !ok {
			continue
		}
		rel, ok := strings.CutPrefix(rest, "store/")
		if !ok || rel == "" || strings.HasPrefix(rel, "../") || strings.Contains(rel, "/../") {
			continue
		}
		dest := filepath.Join(dir, filepath.FromSlash(rel))
		if !strings.HasPrefix(dest, filepath.Clean(dir)+string(os.PathSeparator)) {
			continue
		}
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(dest, 0o755); err != nil {
				return "", err
			}
		case tar.TypeReg:
			if files++; files > maxFiles {
				return "", errors.New("the store has too many files")
			}
			if h.Size > maxFile {
				return "", fmt.Errorf("%s is too big", rel)
			}
			if total += h.Size; total > maxStore {
				return "", errors.New("the store is too big")
			}
			if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
				return "", err
			}
			out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
			if err != nil {
				return "", err
			}
			_, err = io.Copy(out, io.LimitReader(tr, maxFile))
			if cerr := out.Close(); err == nil {
				err = cerr
			}
			if err != nil {
				return "", err
			}
		}
	}
	if files == 0 {
		return "", errors.New("there's no store/ folder in the download")
	}
	return commit, nil
}

// Branch is the repo branch whose store a channel follows.
func Branch(channel string) string {
	if channel == "testing" {
		return "testing"
	}
	return "main"
}

func hostOf(url string) string {
	s := strings.TrimPrefix(strings.TrimPrefix(url, "https://"), "http://")
	h, _, _ := strings.Cut(s, "/")
	return h
}

func short(c string) string {
	if len(c) > 10 {
		return c[:10]
	}
	if c == "" {
		return "unknown"
	}
	return c
}

// Every is how often the store is checked.
const Every = 6 * time.Hour
