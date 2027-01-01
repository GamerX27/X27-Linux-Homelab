// Package storesync keeps apps installed from the App store (internal/catalog) in step with
// the store. Every store app's stack folder has an AppRecord (.x27-app): the app, the answers
// it was installed with, the hash of the store template it came from and the hash of the
// compose.yml the store wrote. When a newer dashboard brings a changed template:
//
//   - a stack whose compose.yml is still what the store wrote is updated by itself (Apply,
//     run by Sweep when the dashboard starts): the old compose.yml and .env are backed up,
//     the template is rendered again with the same answers and secrets, keys new to .env are
//     added (the existing ones keep their values), and a running app is recreated;
//   - a stack the user edited isn't touched: it shows a store update, to apply (Apply) or
//     to keep their own file (Keep).
//
// Installs from before records were kept have a one-line .x27-app. Their answers are worked
// out from their files once (catalog.App.Recover) and saved.
package storesync

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/hardware"
)

// States of a store app.
const (
	Current = "current" // what the store has now (or the user kept their own over it)
	Update  = "update"  // the store changed and the file wasn't edited: updates by itself
	Edited  = "edited"  // the store changed and so did the file: the user decides
	Gone    = "gone"    // the app isn't in the store anymore
)

// BackupDir is the folder in a stack folder that holds the files from before store updates.
const BackupDir = ".x27-backup"

// Env is what rendering needs to know about the machine.
type Env struct {
	TZ string
	HW hardware.Info
}

// Status is a store app's state, for the UI.
type Status struct {
	App     string `json:"app"`
	State   string `json:"state"`
	Updated int64  `json:"updated,omitempty"` // when the store last updated it
	Undo    bool   `json:"undo,omitempty"`    // that update can be undone
	// UndoData: undoing it also puts back the database from before it. The app has to be
	// stopped first, and what was added to the database since is lost.
	UndoData bool `json:"undoData,omitempty"`
}

// Of reads a stack's record and says where it stands. A one-line record from an older
// install is upgraded on the way (its answers worked out from its files). ok is false for
// stacks that aren't store apps.
func Of(o docker.Owner, name string, env Env) (Status, bool) {
	dir, rec, ok := load(o, name)
	if !ok {
		return Status{}, false
	}
	a, found := catalog.Get(rec.App)
	if !found {
		return Status{App: rec.App, State: Gone}, true
	}
	if rec.Catalog == "" && !rec.Legacy {
		rec = adopt(o, dir, name, rec, a, env)
	}
	st := Status{App: rec.App, State: state(dir, rec, a), Updated: rec.Updated}
	if rec.Backup != "" {
		if _, err := os.Stat(filepath.Join(dir, BackupDir, rec.Backup, "compose.yml")); err == nil {
			st.Undo = true
			st.UndoData = findPgUpgrade(dir, rec, a) != nil
		}
	}
	return st, true
}

func state(dir string, rec docker.AppRecord, a *catalog.App) string {
	if rec.Catalog == a.Hash() || rec.Kept == a.Hash() {
		return Current
	}
	if rec.Rendered != "" && rec.Rendered == composeSum(dir) {
		return Update
	}
	return Edited
}

func load(o docker.Owner, name string) (string, docker.AppRecord, bool) {
	dir, err := docker.StackDir(o, name)
	if err != nil {
		return "", docker.AppRecord{}, false
	}
	rec, ok := docker.ReadAppRecord(dir)
	return dir, rec, ok
}

// ComposeFile is the stack folder's compose file (compose.yml when there's none yet).
func ComposeFile(dir string) string {
	for _, n := range []string{"compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"} {
		if _, err := os.Stat(filepath.Join(dir, n)); err == nil {
			return filepath.Join(dir, n)
		}
	}
	return filepath.Join(dir, "compose.yml")
}

func composeSum(dir string) string {
	b, err := os.ReadFile(ComposeFile(dir))
	if err != nil {
		return ""
	}
	return catalog.Sum(string(b))
}

func readEnv(dir string) string {
	b, _ := os.ReadFile(filepath.Join(dir, ".env"))
	return string(b)
}

// adopt upgrades a one-line record: it works out the answers (trying each GPU the machine
// has) and checks whether the current template gives exactly the stack's compose.yml. If it
// does, the stack is current and from now on updates like a new install. If not, either the
// template changed since or the user edited the file, so it counts as edited (the user
// decides once, then it's tracked too).
func adopt(o docker.Owner, dir, name string, rec docker.AppRecord, a *catalog.App, env Env) docker.AppRecord {
	compose, _ := os.ReadFile(ComposeFile(dir))
	envText := readEnv(dir)
	gpus := []string{""}
	if a.GPU != nil {
		for _, g := range env.HW.GPUs {
			gpus = append(gpus, g.ID)
		}
	}
	best := docker.AppRecord{App: rec.App, Legacy: true}
	bestFound := -1
	for _, g := range gpus {
		opts := a.Recover(name, o.UID, o.GID, env.TZ, env.HW, g, string(compose), envText)
		res, err := a.Render(catalog.Install{Name: name, Options: opts, GPU: g}, o.UID, o.GID, env.TZ, env.HW)
		if err != nil {
			continue
		}
		if res.Compose == string(compose) {
			best = docker.AppRecord{App: rec.App, Answers: res.Answers, GPU: g, Catalog: a.Hash(), Rendered: catalog.Sum(res.Compose), Legacy: true}
			bestFound = len(opts) + 1000 // an exact match wins
			break
		}
		if len(opts) > bestFound {
			best = docker.AppRecord{App: rec.App, Answers: res.Answers, GPU: g, Legacy: true}
			bestFound = len(opts)
		}
	}
	if err := docker.WriteAppRecord(o, dir, best); err != nil {
		return rec
	}
	return best
}

// Render gives what the store would write for this stack now: its compose.yml and .env,
// with the stack's answers and the secrets from its current .env.
func Render(o docker.Owner, name string, env Env) (catalog.Result, docker.AppRecord, error) {
	dir, rec, ok := load(o, name)
	if !ok {
		return catalog.Result{}, rec, errors.New(name + " isn't from the App store")
	}
	a, found := catalog.Get(rec.App)
	if !found {
		return catalog.Result{}, rec, fmt.Errorf("%s isn't in the App store anymore", rec.App)
	}
	compose, _ := os.ReadFile(ComposeFile(dir))
	envText := readEnv(dir)
	opts := map[string]string{}
	// Secrets (and anything the record lacks) from the stack's own files.
	for k, v := range a.Recover(name, o.UID, o.GID, env.TZ, env.HW, rec.GPU, string(compose), envText) {
		opts[k] = v
	}
	for k, v := range rec.Answers {
		opts[k] = v
	}
	res, err := a.Render(catalog.Install{Name: name, Options: opts, GPU: rec.GPU}, o.UID, o.GID, env.TZ, env.HW)
	if err != nil {
		return res, rec, err
	}
	res.Env = mergeEnv(envText, res.Env)
	return res, rec, nil
}

// mergeEnv keeps the stack's .env as it is and adds the lines of the new one whose keys it
// doesn't have yet.
func mergeEnv(have, want string) string {
	keys := map[string]bool{}
	for _, l := range strings.Split(have, "\n") {
		if k, _, ok := strings.Cut(strings.TrimSpace(l), "="); ok && !strings.HasPrefix(k, "#") {
			keys[strings.TrimSpace(k)] = true
		}
	}
	var add []string
	for _, l := range strings.Split(want, "\n") {
		if k, _, ok := strings.Cut(strings.TrimSpace(l), "="); ok && !strings.HasPrefix(k, "#") && !keys[strings.TrimSpace(k)] {
			add = append(add, l)
		}
	}
	if len(add) == 0 {
		return have
	}
	if have != "" && !strings.HasSuffix(have, "\n") {
		have += "\n"
	}
	return have + strings.Join(add, "\n") + "\n"
}

// Apply writes the store's current version into the stack folder, after backing up the
// compose file and .env. The caller recreates the app if it's running.
func Apply(o docker.Owner, name string, env Env) error {
	dir, rec, ok := load(o, name)
	if !ok {
		return errors.New(name + " isn't from the App store")
	}
	a, found := catalog.Get(rec.App)
	if !found {
		return fmt.Errorf("%s isn't in the App store anymore", rec.App)
	}
	res, rec, err := Render(o, name, env)
	if err != nil {
		return err
	}
	stamp := strconv.FormatInt(time.Now().Unix(), 10)
	if err := backup(o, dir, stamp, rec); err != nil {
		return fmt.Errorf("backing up the current files: %w", err)
	}
	if _, err := docker.SaveStack(o, name, res.Compose, res.Env, false); err != nil {
		return err
	}
	// Starter files and folders new in this version; existing ones are left alone.
	if err := docker.SeedStack(o, name, "", res.Dirs, res.Files); err != nil {
		return err
	}
	rec.Answers, rec.Catalog, rec.Rendered = res.Answers, a.Hash(), catalog.Sum(res.Compose)
	rec.Kept, rec.Updated, rec.Backup, rec.Legacy = "", time.Now().Unix(), stamp, false
	return docker.WriteAppRecord(o, dir, rec)
}

// backup copies compose.yml, .env and the record into .x27-backup/<stamp>/, and keeps the
// newest three backups.
func backup(o docker.Owner, dir, stamp string, rec docker.AppRecord) error {
	root := filepath.Join(dir, BackupDir)
	bdir := filepath.Join(root, stamp)
	for _, d := range []string{root, bdir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return err
		}
		os.Chown(d, o.UID, o.GID)
	}
	copyOwned := func(from, to string, mode os.FileMode) error {
		b, err := os.ReadFile(from)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		} else if err != nil {
			return err
		}
		if err := os.WriteFile(to, b, mode); err != nil {
			return err
		}
		return os.Chown(to, o.UID, o.GID)
	}
	if err := copyOwned(ComposeFile(dir), filepath.Join(bdir, "compose.yml"), 0o644); err != nil {
		return err
	}
	if err := copyOwned(filepath.Join(dir, ".env"), filepath.Join(bdir, ".env"), 0o600); err != nil {
		return err
	}
	if err := copyOwned(filepath.Join(dir, docker.AppFile), filepath.Join(bdir, docker.AppFile), 0o644); err != nil {
		return err
	}
	entries, _ := os.ReadDir(root)
	var stamps []string
	for _, e := range entries {
		if e.IsDir() {
			stamps = append(stamps, e.Name())
		}
	}
	sort.Strings(stamps)
	for len(stamps) > 3 {
		os.RemoveAll(filepath.Join(root, stamps[0]))
		stamps = stamps[1:]
	}
	return nil
}

// Before is the compose file from before the last store update ("" when there's no backup).
func Before(o docker.Owner, name string) string {
	dir, rec, ok := load(o, name)
	if !ok || rec.Backup == "" {
		return ""
	}
	b, _ := os.ReadFile(filepath.Join(dir, BackupDir, rec.Backup, "compose.yml"))
	return string(b)
}

// Undo puts back the compose file and .env from before the last store update, and marks
// the store's version as kept so it isn't applied again by itself. When the update upgraded
// the app's database (Status.UndoData), the old database is put back too: the caller stops
// the app first. The caller recreates the app if it was running.
func Undo(o docker.Owner, name string) error {
	dir, rec, ok := load(o, name)
	if !ok || rec.Backup == "" {
		return errors.New("there's no store update to undo")
	}
	bdir := filepath.Join(dir, BackupDir, rec.Backup)
	compose, err := os.ReadFile(filepath.Join(bdir, "compose.yml"))
	if err != nil {
		return errors.New("the backup from before the update is gone")
	}
	env, _ := os.ReadFile(filepath.Join(bdir, ".env"))
	// The database first: if saving the files then fails, the newer version upgrades it again.
	if a, found := catalog.Get(rec.App); found {
		if up := findPgUpgrade(dir, rec, a); up != nil {
			if err := up.rollback(); err != nil {
				return fmt.Errorf("putting back the database from before the update: %w", err)
			}
		}
	}
	if _, err := docker.SaveStack(o, name, string(compose), string(env), false); err != nil {
		return err
	}
	old, _ := docker.ReadAppRecord(bdir)
	old.App = rec.App
	if a, found := catalog.Get(rec.App); found {
		old.Kept = a.Hash()
	}
	old.Backup, old.Updated = "", 0
	return docker.WriteAppRecord(o, dir, old)
}

// Keep leaves the user's own compose file as it is and stops showing the store's current
// version as an update. The next change in the store shows again.
func Keep(o docker.Owner, name string) error {
	dir, rec, ok := load(o, name)
	if !ok {
		return errors.New(name + " isn't from the App store")
	}
	a, found := catalog.Get(rec.App)
	if !found {
		return fmt.Errorf("%s isn't in the App store anymore", rec.App)
	}
	rec.Kept = a.Hash()
	return docker.WriteAppRecord(o, dir, rec)
}

// Owners are the users whose ~/docker holds stacks: root and the regular users (UID 1000
// and up) with a docker folder in their home.
func Owners() []docker.Owner {
	b, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return nil
	}
	var out []docker.Owner
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Split(l, ":")
		if len(f) < 7 {
			continue
		}
		uid, err := strconv.Atoi(f[2])
		if err != nil || (uid != 0 && uid < 1000) || uid == 65534 {
			continue
		}
		o, err := docker.LookupOwner(f[0])
		if err != nil {
			continue
		}
		if st, err := os.Stat(o.Root()); err == nil && st.IsDir() {
			out = append(out, o)
		}
	}
	return out
}

// Applied is one stack Sweep updated (or failed to).
type Applied struct {
	Owner docker.Owner
	Name  string
	App   string
	Err   error
}

// Sweep applies the store's version to every store app that's due (State Update) in the
// owners' ~/docker folders.
func Sweep(owners []docker.Owner, env Env) []Applied {
	var out []Applied
	for _, o := range owners {
		entries, _ := os.ReadDir(o.Root())
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			name := docker.ProjectName(e.Name())
			st, ok := Of(o, name, env)
			if !ok || st.State != Update {
				continue
			}
			out = append(out, Applied{Owner: o, Name: name, App: st.App, Err: Apply(o, name, env)})
		}
	}
	return out
}

// Settings are an installed store app's answers that can be changed after installing: every
// option except secrets (those stay in .env, generated or given once).
type Settings struct {
	App     string            `json:"app"`
	Name    string            `json:"name"` // the app's name in the store
	Options []catalog.Option  `json:"options"`
	Values  map[string]string `json:"values"`
	Edited  bool              `json:"edited"` // its compose.yml was changed by hand since the store wrote it
}

// current is the stack's answers now: the record's, with anything it lacks (secrets
// included) worked out from its files.
func current(o docker.Owner, name string, env Env) (string, docker.AppRecord, *catalog.App, map[string]string, error) {
	dir, rec, ok := load(o, name)
	if !ok {
		return "", rec, nil, nil, errors.New(name + " isn't from the App store")
	}
	a, found := catalog.Get(rec.App)
	if !found {
		return "", rec, nil, nil, fmt.Errorf("%s isn't in the App store anymore", rec.App)
	}
	compose, _ := os.ReadFile(ComposeFile(dir))
	opts := map[string]string{}
	for k, v := range a.Recover(name, o.UID, o.GID, env.TZ, env.HW, rec.GPU, string(compose), readEnv(dir)) {
		opts[k] = v
	}
	for k, v := range rec.Answers {
		opts[k] = v
	}
	return dir, rec, a, opts, nil
}

// SettingsOf gives the changeable answers of a store app.
func SettingsOf(o docker.Owner, name string, env Env) (Settings, error) {
	dir, rec, a, opts, err := current(o, name, env)
	if err != nil {
		return Settings{}, err
	}
	s := Settings{App: a.ID, Name: a.Name, Values: map[string]string{}}
	for _, opt := range a.Options {
		if opt.Kind == "secret" || opt.Kind == "key" {
			continue
		}
		s.Options = append(s.Options, opt)
		v, ok := opts[opt.ID]
		if !ok {
			v = opt.Default
		}
		s.Values[opt.ID] = v
	}
	s.Edited = rec.Rendered != "" && rec.Rendered != composeSum(dir)
	return s, nil
}

// Reconfigured is what Reconfigure changed, for the caller (ports to check, a restart).
type Reconfigured struct {
	Before, After catalog.Result
}

// Plan renders the app with changed answers (only non-secret options can change) next to
// how it renders now, without writing anything.
func Plan(o docker.Owner, name string, env Env, changes map[string]string) (Reconfigured, error) {
	_, rec, a, opts, err := current(o, name, env)
	if err != nil {
		return Reconfigured{}, err
	}
	next := map[string]string{}
	for k, v := range opts {
		next[k] = v
	}
	for _, opt := range a.Options {
		if v, ok := changes[opt.ID]; ok && opt.Kind != "secret" && opt.Kind != "key" {
			next[opt.ID] = v
		}
	}
	var r Reconfigured
	if r.Before, err = a.Render(catalog.Install{Name: name, Options: opts, GPU: rec.GPU}, o.UID, o.GID, env.TZ, env.HW); err != nil {
		return r, err
	}
	r.After, err = a.Render(catalog.Install{Name: name, Options: next, GPU: rec.GPU}, o.UID, o.GID, env.TZ, env.HW)
	return r, err
}

// Reconfigure writes the app again with changed answers: compose.yml from the store's
// template, and in .env only the keys whose rendered value changed (the rest keep what the
// file has, new keys are added). The old files are backed up first. The caller recreates
// the app if it's running.
func Reconfigure(o docker.Owner, name string, env Env, changes map[string]string) (Reconfigured, error) {
	r, err := Plan(o, name, env, changes)
	if err != nil {
		return r, err
	}
	dir, rec, a, _, err := current(o, name, env)
	if err != nil {
		return r, err
	}
	stamp := strconv.FormatInt(time.Now().Unix(), 10)
	if err := backup(o, dir, stamp, rec); err != nil {
		return r, fmt.Errorf("backing up the current files: %w", err)
	}
	envText := changedEnv(readEnv(dir), r.Before.Env, r.After.Env)
	if _, err := docker.SaveStack(o, name, r.After.Compose, envText, false); err != nil {
		return r, err
	}
	if err := docker.SeedStack(o, name, "", r.After.Dirs, r.After.Files); err != nil {
		return r, err
	}
	rec.Answers, rec.Catalog, rec.Rendered, rec.Kept, rec.Legacy = r.After.Answers, a.Hash(), catalog.Sum(r.After.Compose), "", false
	return r, docker.WriteAppRecord(o, dir, rec)
}

func envMap(s string) map[string]string {
	m := map[string]string{}
	for _, l := range strings.Split(s, "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(l), "="); ok && !strings.HasPrefix(k, "#") {
			m[strings.TrimSpace(k)] = v
		}
	}
	return m
}

// changedEnv updates have (the stack's .env) for a change of answers: keys whose value is
// different between the old render and the new one get the new value, keys new in the new
// render are added, everything else stays as the file has it.
func changedEnv(have, before, after string) string {
	b, a := envMap(before), envMap(after)
	set := map[string]string{}
	for k, v := range a {
		if old, ok := b[k]; !ok || old != v {
			set[k] = v
		}
	}
	lines := strings.Split(strings.TrimRight(have, "\n"), "\n")
	if have == "" {
		lines = nil
	}
	seen := map[string]bool{}
	for i, l := range lines {
		k, _, ok := strings.Cut(strings.TrimSpace(l), "=")
		k = strings.TrimSpace(k)
		if !ok || strings.HasPrefix(k, "#") {
			continue
		}
		seen[k] = true
		if v, change := set[k]; change {
			lines[i] = k + "=" + v
		}
	}
	for _, l := range strings.Split(after, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(l), "=")
		k = strings.TrimSpace(k)
		if ok && !strings.HasPrefix(k, "#") && !seen[k] {
			lines = append(lines, k+"="+v)
			seen[k] = true
		}
	}
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n"
}
