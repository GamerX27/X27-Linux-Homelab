package storesync

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
)

var env = Env{TZ: "Europe/Oslo"}

// install does what the install handler does, for nextcloud.
func install(t *testing.T, o docker.Owner, name string) string {
	t.Helper()
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("needs the docker CLI (SaveStack checks the file with docker compose config)")
	}
	a, _ := catalog.Get("nextcloud")
	res, err := a.Render(catalog.Install{Name: name, Options: map[string]string{
		"port": "8099", "domain": "cloud.lan", "adminpass": "s3cretAdmin99"}}, o.UID, o.GID, env.TZ, env.HW)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := docker.SaveStack(o, name, res.Compose, res.Env, true); err != nil {
		t.Fatal(err)
	}
	if err := docker.SeedStack(o, name, a.ID, res.Dirs, res.Files); err != nil {
		t.Fatal(err)
	}
	dir, _ := docker.StackDir(o, name)
	rec := docker.AppRecord{App: a.ID, Answers: res.Answers, Catalog: a.Hash(), Rendered: catalog.Sum(res.Compose)}
	if err := docker.WriteAppRecord(o, dir, rec); err != nil {
		t.Fatal(err)
	}
	return dir
}

func owner(t *testing.T) docker.Owner {
	home := t.TempDir()
	os.MkdirAll(filepath.Join(home, "docker"), 0o755)
	return docker.Owner{Name: "t", Home: home, UID: os.Getuid(), GID: os.Getgid()}
}

func oldStore(t *testing.T, dir string) {
	t.Helper()
	rec, _ := docker.ReadAppRecord(dir)
	rec.Catalog = "sha256:older"
	docker.WriteAppRecord(docker.Owner{UID: os.Getuid(), GID: os.Getgid()}, dir, rec)
}

func read(dir, f string) string {
	b, _ := os.ReadFile(filepath.Join(dir, f))
	return string(b)
}

func TestFreshInstallIsCurrent(t *testing.T) {
	o := owner(t)
	install(t, o, "cloud")
	st, ok := Of(o, "cloud", env)
	if !ok || st.State != Current || st.App != "nextcloud" {
		t.Fatalf("got %+v %v", st, ok)
	}
	if _, ok := Of(o, "nothing", env); ok {
		t.Fatal("a missing stack isn't a store app")
	}
}

func TestUneditedUpdatesBySweepAndUndo(t *testing.T) {
	o := owner(t)
	dir := install(t, o, "cloud")
	before := read(dir, "compose.yml")
	envBefore := read(dir, ".env")
	oldStore(t, dir)
	if st, _ := Of(o, "cloud", env); st.State != Update {
		t.Fatalf("state %q, want update", st.State)
	}
	done := Sweep([]docker.Owner{o}, env)
	if len(done) != 1 || done[0].Err != nil || done[0].Name != "cloud" {
		t.Fatalf("sweep: %+v", done)
	}
	st, _ := Of(o, "cloud", env)
	if st.State != Current || !st.Undo || st.Updated == 0 {
		t.Fatalf("after sweep: %+v", st)
	}
	if read(dir, ".env") != envBefore {
		t.Fatalf(".env changed:\n%s\nwas\n%s", read(dir, ".env"), envBefore)
	}
	if c := read(dir, "compose.yml"); c != before || !strings.Contains(c, "8099") {
		t.Fatalf("compose not rendered with the same answers:\n%s", c)
	}
	rec, _ := docker.ReadAppRecord(dir)
	if _, err := os.Stat(filepath.Join(dir, BackupDir, rec.Backup, "compose.yml")); err != nil {
		t.Fatal("no backup: ", err)
	}
	if len(Sweep([]docker.Owner{o}, env)) != 0 {
		t.Fatal("a second sweep applied again")
	}
	if err := Undo(o, "cloud"); err != nil {
		t.Fatal(err)
	}
	st, _ = Of(o, "cloud", env)
	if st.State != Current || st.Undo {
		t.Fatalf("after undo: %+v (kept, so not offered again)", st)
	}
}

func TestEditedWaitsForTheUser(t *testing.T) {
	o := owner(t)
	dir := install(t, o, "cloud")
	mine := read(dir, "compose.yml") + "# my change\n"
	os.WriteFile(filepath.Join(dir, "compose.yml"), []byte(mine), 0o644)
	if st, _ := Of(o, "cloud", env); st.State != Current {
		t.Fatalf("an edit alone isn't a store update: %q", st.State)
	}
	oldStore(t, dir)
	if st, _ := Of(o, "cloud", env); st.State != Edited {
		t.Fatalf("state %q, want edited", st.State)
	}
	if len(Sweep([]docker.Owner{o}, env)) != 0 || read(dir, "compose.yml") != mine {
		t.Fatal("sweep touched an edited app")
	}
	res, _, err := Render(o, "cloud", env)
	if err != nil || strings.Contains(res.Compose, "# my change") || !strings.Contains(res.Compose, "8099") {
		t.Fatalf("store version: %v\n%s", err, res.Compose)
	}
	if err := Keep(o, "cloud"); err != nil {
		t.Fatal(err)
	}
	if st, _ := Of(o, "cloud", env); st.State != Current || read(dir, "compose.yml") != mine {
		t.Fatalf("keep: %+v", st)
	}
	oldStore(t, dir) // and the user changes their mind: apply on purpose
	if err := Apply(o, "cloud", env); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(read(dir, "compose.yml"), "# my change") {
		t.Fatal("apply kept the edit")
	}
}

func TestLegacyRecordIsAdopted(t *testing.T) {
	o := owner(t)
	dir := install(t, o, "cloud")
	os.WriteFile(filepath.Join(dir, docker.AppFile), []byte("nextcloud\n"), 0o644)
	st, ok := Of(o, "cloud", env)
	if !ok || st.State != Current {
		t.Fatalf("got %+v", st)
	}
	rec, _ := docker.ReadAppRecord(dir)
	if !rec.Legacy || rec.Answers["port"] != "8099" || rec.Answers["domain"] != "cloud.lan" || rec.Catalog == "" {
		t.Fatalf("record: %+v", rec)
	}
	if _, secret := rec.Answers["adminpass"]; secret {
		t.Fatal("a secret was saved in the record")
	}
}

func TestLegacyEditedIsEdited(t *testing.T) {
	o := owner(t)
	dir := install(t, o, "cloud")
	os.WriteFile(filepath.Join(dir, "compose.yml"), []byte(read(dir, "compose.yml")+"# mine\n"), 0o644)
	os.WriteFile(filepath.Join(dir, docker.AppFile), []byte("nextcloud\n"), 0o644)
	if st, _ := Of(o, "cloud", env); st.State != Edited {
		t.Fatalf("state %q, want edited", st.State)
	}
	rec, _ := docker.ReadAppRecord(dir)
	if rec.Answers["port"] != "8099" {
		t.Fatalf("answers not worked out: %+v", rec)
	}
}

func TestMergeEnv(t *testing.T) {
	got := mergeEnv("A=1\n# B=x\nC=keep", "A=2\nB=new\nC=3\n")
	if got != "A=1\n# B=x\nC=keep\nB=new\n" {
		t.Fatalf("got %q", got)
	}
	if mergeEnv("A=1\n", "A=2\n") != "A=1\n" {
		t.Fatal("nothing new should change nothing")
	}
}
