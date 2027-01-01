package storesync

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
)

const immichV3 = `services:
  immich-server:
    image: ghcr.io/immich-app/immich-server:${IMMICH_VERSION:-release}
    ports:
      - "2299:2283"
  database:
    image: ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0
`

const immichV3Env = "UPLOAD_LOCATION=/mnt/photos\nDB_DATA_LOCATION=./postgres\nTZ=Europe/Oslo\nIMMICH_VERSION=v3\n" +
	"DB_PASSWORD=myOldPassword123\nDB_USERNAME=postgres\nDB_DATABASE_NAME=immich\n"

// immichInstalled is an unedited Immich v3 install with a Postgres 14 cluster.
func immichInstalled(t *testing.T) (docker.Owner, string) {
	t.Helper()
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("needs the docker CLI")
	}
	o := owner(t)
	dir := filepath.Join(o.Root(), "photos")
	put(t, filepath.Join(dir, "compose.yml"), immichV3)
	put(t, filepath.Join(dir, ".env"), immichV3Env)
	put(t, filepath.Join(dir, "postgres", "PG_VERSION"), "14\n")
	put(t, filepath.Join(dir, "postgres", "base", "1"), "old")
	rec := docker.AppRecord{App: "immich", Answers: map[string]string{"port": "2299", "library": "/mnt/photos"},
		Catalog: "sha256:v3", Rendered: catalog.Sum(immichV3)}
	if err := docker.WriteAppRecord(o, dir, rec); err != nil {
		t.Fatal(err)
	}
	return o, dir
}

func put(t *testing.T, p, s string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

func sweepOne(t *testing.T, o docker.Owner) {
	t.Helper()
	if done := Sweep([]docker.Owner{o}, env); len(done) != 1 || done[0].Err != nil {
		t.Fatalf("sweep: %+v", done)
	}
}

// upgradePg does what the database image does on its first start.
func upgradePg(t *testing.T, pg string) {
	t.Helper()
	os.MkdirAll(filepath.Join(pg, "14.bak"), 0o700)
	put(t, filepath.Join(pg, "19", "PG_VERSION"), "19\n")
	for _, n := range []string{"base", "PG_VERSION"} {
		if err := os.Rename(filepath.Join(pg, n), filepath.Join(pg, "14.bak", n)); err != nil {
			t.Fatal(err)
		}
	}
}

func oldClusterBack(t *testing.T, pg string) {
	t.Helper()
	if read(pg, "PG_VERSION") != "14\n" || read(pg, "base/1") != "old" {
		t.Fatal("the old cluster isn't back")
	}
	for _, n := range []string{"19", "14.bak"} {
		if _, err := os.Stat(filepath.Join(pg, n)); err == nil {
			t.Fatalf("%s is still there, so the next upgrade would trip over it", n)
		}
	}
}

func TestImmichV3GoesToV4(t *testing.T) {
	o, dir := immichInstalled(t)
	sweepOne(t, o)
	c, e := read(dir, "compose.yml"), read(dir, ".env")
	for _, want := range []string{"immich-server:v4\n", "immich-machine-learning:v4\n", "-upgrade@sha256:", `"2299:2283"`} {
		if !strings.Contains(c, want) {
			t.Errorf("no %q in:\n%s", want, c)
		}
	}
	if e != immichV3Env {
		t.Errorf(".env changed:\n%s", e)
	}
}

func TestUndoPutsTheDatabaseBack(t *testing.T) {
	o, dir := immichInstalled(t)
	pg := filepath.Join(dir, "postgres")
	sweepOne(t, o)
	if st, _ := Of(o, "photos", env); !st.Undo || st.UndoData {
		t.Fatalf("before the database upgraded: %+v", st)
	}
	upgradePg(t, pg)
	if st, _ := Of(o, "photos", env); !st.UndoData {
		t.Fatalf("after the database upgraded: %+v", st)
	}
	if err := Undo(o, "photos"); err != nil {
		t.Fatal(err)
	}
	oldClusterBack(t, pg)
	if kept, _ := filepath.Glob(filepath.Join(pg, "19.undone-*", "PG_VERSION")); len(kept) != 1 {
		t.Fatalf("the newer database wasn't kept: %v", kept)
	}
	if read(dir, "compose.yml") != immichV3 || read(dir, ".env") != immichV3Env {
		t.Fatal("the old files aren't back")
	}
}

func TestUndoAfterAnInterruptedUpgrade(t *testing.T) {
	t.Run("old cluster half moved", func(t *testing.T) {
		o, dir := immichInstalled(t)
		pg := filepath.Join(dir, "postgres")
		sweepOne(t, o)
		upgradePg(t, pg)
		os.Rename(filepath.Join(pg, "14.bak", "PG_VERSION"), filepath.Join(pg, "PG_VERSION"))
		if err := Undo(o, "photos"); err != nil {
			t.Fatal(err)
		}
		oldClusterBack(t, pg)
	})
	t.Run("new cluster made, old one not moved", func(t *testing.T) {
		o, dir := immichInstalled(t)
		pg := filepath.Join(dir, "postgres")
		sweepOne(t, o)
		os.MkdirAll(filepath.Join(pg, "14.bak"), 0o700)
		put(t, filepath.Join(pg, "19", "PG_VERSION"), "19\n")
		if err := Undo(o, "photos"); err != nil {
			t.Fatal(err)
		}
		oldClusterBack(t, pg)
	})
}

// Undoing a later store update must not take the database back with it.
func TestUndoOfALaterUpdateKeepsTheDatabase(t *testing.T) {
	o, dir := immichInstalled(t)
	pg := filepath.Join(dir, "postgres")
	sweepOne(t, o)
	upgradePg(t, pg)
	past := time.Now().Add(-time.Hour)
	os.Chtimes(filepath.Join(pg, "14.bak"), past, past)
	oldStore(t, dir)
	sweepOne(t, o)
	if st, _ := Of(o, "photos", env); !st.Undo || st.UndoData {
		t.Fatalf("got %+v", st)
	}
	if err := Undo(o, "photos"); err != nil {
		t.Fatal(err)
	}
	if read(pg, "19/PG_VERSION") != "19\n" || read(pg, "14.bak/PG_VERSION") != "14\n" {
		t.Fatal("the database was moved")
	}
}

func TestRollbackLeavesAnUnexpectedFolderAlone(t *testing.T) {
	o, dir := immichInstalled(t)
	pg := filepath.Join(dir, "postgres")
	sweepOne(t, o)
	upgradePg(t, pg)
	put(t, filepath.Join(pg, "base", "2"), "someone else's")
	if err := Undo(o, "photos"); err == nil {
		t.Fatal("moved over an existing folder")
	}
	if read(pg, "19/PG_VERSION") != "19\n" || read(pg, "14.bak/PG_VERSION") != "14\n" || read(dir, "compose.yml") == immichV3 {
		t.Fatal("something was changed anyway")
	}
}
