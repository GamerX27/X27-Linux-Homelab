// Package catalog is the App store: curated apps (Jellyfin, Immich, Forgejo) with an icon,
// a description and a compose template, installed from the dashboard without writing
// compose files by hand.
//
// The store isn't part of the dashboard binary. It's the store/ folder of the repo: the OS
// image ships a copy (/usr/share/x27/store), and internal/storefetch downloads newer ones,
// so apps can change without an OS update. Use swaps in another copy while running.
//
// A store is store.json ({"format": N}) and a folder per app under apps/: app.json (what
// the install dialog shows and asks), compose.yml, icon.svg, optionally env (the stack's
// .env) and files/... (starter files put in the stack folder before the first start, e.g.
// Jellyfin's encoding.xml). Templates use text/template with [[ ]] delimiters, so
// compose's own ${VAR} is left alone; see Data for what they get.
package catalog

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"net"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"text/template"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/compose"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/hardware"
)

// Option is one thing the install dialog asks.
type Option struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Kind     string `json:"kind"` // port, folder, text, secret (generated when left empty) or key (a pasted credential, kept in .env)
	Default  string `json:"default,omitempty"`
	Help     string `json:"help,omitempty"`
	Proto    string `json:"proto,omitempty"`    // port: tcp (default), udp or both
	Advanced bool   `json:"advanced,omitempty"` // folded away in the dialog
	Required bool   `json:"required,omitempty"` // text, secret, key: must be filled in (a secret isn't generated)
	// RequiredWhen makes Required apply only when these conditions hold: comma-separated
	// option IDs (non-empty), id=value or id!=value. The options it names come first.
	RequiredWhen string `json:"requiredWhen,omitempty"`
	Link         bool   `json:"link,omitempty"` // port: a web UI, linked after installing
}

type Port struct {
	Port   int    `json:"port"`
	Proto  string `json:"proto"`            // tcp, udp or both
	Option string `json:"option,omitempty"` // the option it came from
	Host   string `json:"host,omitempty"`   // bind address, empty for all interfaces
}

// GPUUse says what an app does with a GPU and which vendors' it can use.
type GPUUse struct {
	Use     string   `json:"use"`
	Vendors []string `json:"vendors"`
}

type App struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Icon        string   `json:"icon"` // <id>.svg, served from the store as /appicons/<id>.svg
	Category    string   `json:"category"`
	Description string   `json:"description"`
	Website     string   `json:"website"`
	Options     []Option `json:"options"`
	FixedPorts  []Port   `json:"fixedPorts,omitempty"` // published without an option (host network apps)
	WebPort     string   `json:"webPort,omitempty"`    // option holding the web UI's port
	WebFixed    int      `json:"webFixed,omitempty"`   // or a fixed one
	WebScheme   string   `json:"webScheme,omitempty"`  // https when the app serves that
	GPU         *GPUUse  `json:"gpu,omitempty"`
	Dirs        []string `json:"dirs,omitempty"`  // made in the stack folder, owned by the user
	Notes       string   `json:"notes,omitempty"` // shown after installing (a template)
	// PgData is the .env key holding the app's Postgres folder, for apps whose database image
	// upgrades it in place and keeps the old one in <major>.bak: undoing a store update then
	// puts the old database back (internal/storesync).
	PgData string   `json:"pgData,omitempty"`
	Arch   []string `json:"arch,omitempty"` // machines it runs on; empty is amd64 and arm64

	compose, env *template.Template
	files        map[string]*template.Template
	notes        *template.Template
	hash         string // of what it writes: compose.yml, env and starter files (see Hash)
	images       []imageRef // the images its compose template uses, for matching stacks
}

// Hash identifies the version of what the app writes into a stack folder: its compose and
// env templates, its starter files and the shared snippets. A newer dashboard with a changed
// template has a different hash; a changed description or icon doesn't change it.
func (a *App) Hash() string { return a.hash }

// Sum is the hash used for rendered files, so a stack can tell whether its compose.yml is
// still exactly what the store wrote.
func Sum(s string) string {
	h := sha256.Sum256([]byte(s))
	return "sha256:" + hex.EncodeToString(h[:])
}

// GPUData is the GPU picked in the dialog, for templates.
type GPUData struct {
	Vendor string // intel, amd or nvidia
	Name   string
	Render string // /dev/dri/renderD128 (intel, amd)
	GIDs   []int  // groups to add for the render and card nodes (intel, amd)
	Index  string // NVIDIA device index ("0")
}

// Data is what templates get.
type Data struct {
	Name     string // the stack name, also used for container names
	UID, GID int    // the owner, for apps that run as the user
	TZ       string
	Opt      map[string]string // option values by ID
	Bind     map[string]string // port options: host-side binding ("8222" or "127.0.0.1:8222")
	Secret   map[string]string // secret options, generated when left empty
	GPU      *GPUData          // nil without one
}

// Result is a rendered app, ready to save as a stack.
type Result struct {
	Compose string            `json:"compose"`
	Env     string            `json:"env"`
	Files   map[string]string `json:"files,omitempty"`
	Dirs    []string          `json:"dirs,omitempty"`
	Notes   string            `json:"notes,omitempty"`
	Ports   []Port            `json:"ports"`
	// Answers are the option values it was rendered with, defaults filled in, secrets left
	// out (those stay in .env only). Kept in the stack's .x27-app, to render it again when
	// the store's template changes.
	Answers map[string]string `json:"-"`
}

var (
	idRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,40}$`)
	folderRe = regexp.MustCompile(`^(\./|/)[A-Za-z0-9._@+ /-]*$`)
	textRe   = regexp.MustCompile(`^[A-Za-z0-9._@+:/, -]*$`)
	secretRe = regexp.MustCompile(`^[A-Za-z0-9]{8,128}$`)
	keyRe    = regexp.MustCompile(`^[A-Za-z0-9+/=_.@:-]{1,256}$`) // WireGuard keys and similar
)

func tmpl(name, text string) (*template.Template, error) {
	return template.New(name).Delims("[[", "]]").Option("missingkey=error").Parse(shared + text)
}

// Snippets every compose template can use: [[template "gpu" .]] hands the picked GPU to
// a service the way jellyfin-hw-transcoding.sh does (the device folder plus the groups that
// own it, or an NVIDIA reservation).
const shared = `[[define "dri"]]
    devices:
      - /dev/dri:/dev/dri
[[- if .GPU.GIDs]]
    group_add:
[[- range .GPU.GIDs]]
      - "[[.]]"
[[- end]]
[[- end]]
[[- end]]
[[- define "nvidia"]]
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              device_ids: ["[[.GPU.Index]]"]
              capabilities: [gpu, compute, utility, video]
[[- end]]
[[- define "gpu"]]
[[- if .GPU]][[if eq .GPU.Vendor "nvidia"]][[template "nvidia" .]][[else]][[template "dri" .]][[end]][[end]]
[[- end]]`

// Format is the newest store format this dashboard understands. A store that needs a newer
// dashboard (new app.json fields, new option kinds, new template fields) says so with a
// higher format, and is turned down instead of half understood.
const Format = 4

type storeFile struct {
	Format int `json:"format"`
}

func load(fsys fs.FS) ([]*App, error) {
	b, err := fs.ReadFile(fsys, "store.json")
	if err != nil {
		return nil, fmt.Errorf("not an App store (no store.json): %w", err)
	}
	var sf storeFile
	if err := json.Unmarshal(b, &sf); err != nil {
		return nil, fmt.Errorf("store.json: %w", err)
	}
	if sf.Format < 1 || sf.Format > Format {
		return nil, fmt.Errorf("the store has format %d and this dashboard reads up to %d: update the OS to get its apps", sf.Format, Format)
	}
	entries, err := fs.ReadDir(fsys, "apps")
	if err != nil {
		return nil, err
	}
	var list []*App
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		dir := "apps/" + e.Name()
		b, err := fs.ReadFile(fsys, dir+"/app.json")
		if err != nil {
			return nil, err
		}
		a := &App{}
		dec := json.NewDecoder(bytes.NewReader(b))
		dec.DisallowUnknownFields()
		if err := dec.Decode(a); err != nil {
			return nil, fmt.Errorf("%s/app.json: %w", dir, err)
		}
		a.ID = e.Name()
		a.Icon = a.ID + ".svg"
		if !idRe.MatchString(a.ID) || a.Name == "" || a.Description == "" {
			return nil, fmt.Errorf("%s: needs an id, name and description", dir)
		}
		for _, o := range a.Options {
			if !slices.Contains([]string{"port", "folder", "text", "secret", "key"}, o.Kind) {
				return nil, fmt.Errorf("%s: option %s has kind %q", dir, o.ID, o.Kind)
			}
		}
		if st, err := fs.Stat(fsys, dir+"/icon.svg"); err != nil || st.IsDir() {
			return nil, fmt.Errorf("%s: no icon.svg", dir)
		}
		c, err := fs.ReadFile(fsys, dir+"/compose.yml")
		if err != nil {
			return nil, err
		}
		a.images = parseImages(compose.Images(string(c)))
		sum := sha256.New()
		sum.Write([]byte(shared))
		sum.Write([]byte("\x00compose\x00"))
		sum.Write(c)
		if a.compose, err = tmpl(a.ID, string(c)); err != nil {
			return nil, err
		}
		env, _ := fs.ReadFile(fsys, dir+"/env")
		sum.Write([]byte("\x00env\x00"))
		sum.Write(env)
		if a.env, err = tmpl(a.ID+"-env", string(env)); err != nil {
			return nil, err
		}
		if a.notes, err = tmpl(a.ID+"-notes", a.Notes); err != nil {
			return nil, err
		}
		a.files = map[string]*template.Template{}
		root := dir + "/files"
		_ = fs.WalkDir(fsys, root, func(p string, d fs.DirEntry, werr error) error {
			if werr != nil || d.IsDir() {
				return nil
			}
			b, rerr := fs.ReadFile(fsys, p)
			if rerr != nil {
				err = rerr
				return rerr
			}
			sum.Write([]byte("\x00file:" + p + "\x00"))
			sum.Write(b)
			t, perr := tmpl(a.ID+":"+p, string(b))
			if perr != nil {
				err = perr
				return perr
			}
			a.files[strings.TrimPrefix(p, root+"/")] = t
			return nil
		})
		if err != nil {
			return nil, err
		}
		for _, d := range a.Dirs {
			sum.Write([]byte("\x00dir:" + d))
		}
		a.hash = "sha256:" + hex.EncodeToString(sum.Sum(nil))
		list = append(list, a)
	}
	sort.Slice(list, func(i, j int) bool { return strings.ToLower(list[i].Name) < strings.ToLower(list[j].Name) })
	return list, nil
}

// Info says which copy of the store is in use.
type Info struct {
	From    string `json:"from"` // "download" or "built-in" (the copy in the OS image)
	Dir     string `json:"-"`
	Version string `json:"version"` // a hash of the store's files
	Apps    int    `json:"apps"`
}

var (
	mu      sync.RWMutex
	apps    []*App
	current Info
	loaded  bool
)

// Check loads the store in dir and renders every app with its defaults, without using it.
func Check(dir string) ([]*App, error) {
	list, err := load(os.DirFS(dir))
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, errors.New("the store has no apps")
	}
	for _, a := range list {
		opts := map[string]string{}
		for _, o := range a.Options {
			if o.Required && o.Default == "" {
				opts[o.ID] = "x27check1"
			}
		}
		if _, err := a.Render(Install{Name: a.ID, Options: opts}, 1000, 1000, "Etc/UTC", hardware.Info{}); err != nil {
			return nil, fmt.Errorf("%s doesn't render: %w", a.ID, err)
		}
	}
	return list, nil
}

// Use checks the store in dir and makes it the one in use. from is "download" or "built-in".
func Use(dir, from string) error {
	list, err := Check(dir)
	if err != nil {
		return err
	}
	version, err := TreeHash(dir)
	if err != nil {
		return err
	}
	mu.Lock()
	apps, current, loaded = list, Info{From: from, Dir: dir, Version: version, Apps: len(list)}, true
	mu.Unlock()
	return nil
}

// SeedDir is the store copy that comes with the OS image: $DASHBOARD_STORE_SEED, else
// /usr/share/x27/store, else (development and tests) the repo's store/ folder found by
// walking up from the working directory.
func SeedDir() string {
	if d := os.Getenv("DASHBOARD_STORE_SEED"); d != "" {
		return d
	}
	if _, err := os.Stat("/usr/share/x27/store/store.json"); err == nil {
		return "/usr/share/x27/store"
	}
	if wd, err := os.Getwd(); err == nil {
		for d := wd; ; d = filepath.Dir(d) {
			if _, err := os.Stat(filepath.Join(d, "store", "store.json")); err == nil {
				return filepath.Join(d, "store")
			}
			if filepath.Dir(d) == d {
				break
			}
		}
	}
	return "/usr/share/x27/store"
}

// ensure loads the built-in store the first time the catalog is used without Use.
func ensure() {
	mu.RLock()
	ok := loaded
	mu.RUnlock()
	if ok {
		return
	}
	if err := Use(SeedDir(), "built-in"); err != nil {
		mu.Lock()
		if !loaded {
			loaded, current = true, Info{From: "built-in", Dir: SeedDir()}
		}
		mu.Unlock()
	}
}

// Current says which store is in use.
func Current() Info {
	ensure()
	mu.RLock()
	defer mu.RUnlock()
	return current
}

// IconFile is the path of an app's icon in the store in use ("" when there's no such app).
func IconFile(id string) string {
	if _, ok := Get(id); !ok {
		return ""
	}
	mu.RLock()
	defer mu.RUnlock()
	return filepath.Join(current.Dir, "apps", id, "icon.svg")
}

// TreeHash is a short hash of every file under dir (paths and contents), to tell copies of
// the store apart.
func TreeHash(dir string) (string, error) {
	h := sha256.New()
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		fmt.Fprintf(h, "%s\x00%d\x00", filepath.ToSlash(rel), len(b))
		h.Write(b)
		return nil
	})
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil))[:12], nil
}

// List returns every app, by name.
func List() []*App {
	ensure()
	mu.RLock()
	defer mu.RUnlock()
	return apps
}

func Get(id string) (*App, bool) {
	for _, a := range List() {
		if a.ID == id {
			return a, true
		}
	}
	return nil, false
}

// RunsOn says whether the app has images for this machine (uname -m).
func (a *App) RunsOn(machine string) bool {
	norm := map[string]string{"x86_64": "amd64", "aarch64": "arm64"}[machine]
	if norm == "" {
		norm = machine
	}
	if len(a.Arch) == 0 {
		return norm == "amd64" || norm == "arm64" || machine == ""
	}
	return slices.Contains(a.Arch, norm) || machine == ""
}

// Install is what the dialog sends.
type Install struct {
	Name    string            `json:"name"`
	Options map[string]string `json:"options"`
	GPU     string            `json:"gpu"` // a hardware.GPU ID, or "" for none
}

// Render fills the app's templates. hw is the node's hardware, to look up the picked GPU.
func (a *App) Render(in Install, uid, gid int, tz string, hw hardware.Info) (Result, error) {
	d := Data{Name: in.Name, UID: uid, GID: gid, TZ: tz, Opt: map[string]string{}, Bind: map[string]string{}, Secret: map[string]string{}}
	var res Result
	used := map[string]string{}
	portAnswers := map[string]string{}
	for _, o := range a.Options {
		v := strings.TrimSpace(in.Options[o.ID])
		if v == "" {
			v = o.Default
		}
		need := o.Required
		if o.RequiredWhen != "" {
			need = whenHolds(o.RequiredWhen, d.Opt)
		}
		switch o.Kind {
		case "port":
			p, host, bind, err := parsePort(v)
			if err != nil {
				return Result{}, fmt.Errorf("%s: %w", o.Label, err)
			}
			proto := o.Proto
			if proto == "" {
				proto = "tcp"
			}
			for _, pr := range protos(proto) {
				key := fmt.Sprintf("%d/%s", p, pr)
				if other, dup := used[key]; dup {
					return Result{}, fmt.Errorf("%s and %s can't both be port %d", other, o.Label, p)
				}
				used[key] = o.Label
			}
			res.Ports = append(res.Ports, Port{Port: p, Proto: proto, Option: o.ID, Host: host})
			d.Bind[o.ID] = bind
			portAnswers[o.ID] = bind
			v = strconv.Itoa(p)
		case "folder":
			v = strings.TrimSuffix(v, "/")
			if v == "" || v == "." {
				return Result{}, fmt.Errorf("%s: enter a folder", o.Label)
			}
			if !folderRe.MatchString(v) || slices.Contains(strings.Split(v, "/"), "..") {
				return Result{}, fmt.Errorf("%s: a folder is ./name (in the app's folder) or a full path like /var/mnt/media, with no quotes, : or $", o.Label)
			}
			if strings.HasPrefix(v, "./") && !strings.Contains(strings.TrimPrefix(v, "./"), "/") {
				res.Dirs = append(res.Dirs, strings.TrimPrefix(v, "./"))
			}
		case "text":
			if need && v == "" {
				return Result{}, fmt.Errorf("%s: fill this in", o.Label)
			}
			if !textRe.MatchString(v) {
				return Result{}, fmt.Errorf("%s: use letters, digits and . _ @ + : / , - only", o.Label)
			}
		case "secret":
			if need && v == "" {
				return Result{}, fmt.Errorf("%s: fill this in", o.Label)
			}
			if v == "" {
				v = randomSecret(32)
			} else if !secretRe.MatchString(v) {
				return Result{}, fmt.Errorf("%s: use 8 or more letters and digits", o.Label)
			}
			d.Secret[o.ID] = v
		case "key":
			if need && v == "" {
				return Result{}, fmt.Errorf("%s: fill this in", o.Label)
			}
			if v != "" && !keyRe.MatchString(v) {
				return Result{}, fmt.Errorf("%s: use letters, digits and + / = _ . @ : - only", o.Label)
			}
			d.Secret[o.ID] = v
		}
		d.Opt[o.ID] = v
	}
	res.Ports = append(res.Ports, a.FixedPorts...)
	for _, fp := range a.FixedPorts {
		for _, pr := range protos(fp.Proto) {
			if other, dup := used[fmt.Sprintf("%d/%s", fp.Port, pr)]; dup {
				return Result{}, fmt.Errorf("%s can't be port %d: %s needs it", other, fp.Port, a.Name)
			}
		}
	}
	if in.GPU != "" {
		if a.GPU == nil {
			return Result{}, fmt.Errorf("%s doesn't use a GPU", a.Name)
		}
		g, ok := hw.Find(in.GPU)
		if !ok {
			return Result{}, errors.New("that GPU isn't available on this node")
		}
		if !slices.Contains(a.GPU.Vendors, g.Vendor) {
			return Result{}, fmt.Errorf("%s can't use %s GPUs", a.Name, g.Vendor)
		}
		d.GPU = &GPUData{Vendor: g.Vendor, Name: g.Name, Render: g.Render, GIDs: g.GIDs,
			Index: strings.TrimPrefix(g.ID, "nvidia")}
	}
	res.Answers = map[string]string{}
	for k, v := range d.Opt {
		if _, secret := d.Secret[k]; !secret {
			res.Answers[k] = v
		}
	}
	for k, v := range portAnswers {
		res.Answers[k] = v
	}
	exec := func(t *template.Template) (string, error) { return a.exec(t, d) }
	var err error
	if res.Compose, res.Env, err = a.files2(d); err != nil {
		return Result{}, err
	}
	if res.Notes, err = exec(a.notes); err != nil {
		return Result{}, err
	}
	res.Notes = strings.TrimSpace(res.Notes)
	for p, t := range a.files {
		s, err := exec(t)
		if err != nil {
			return Result{}, err
		}
		// A file template that comes out empty isn't wanted this time (no GPU picked).
		if s = strings.TrimSpace(s); s != "" {
			if res.Files == nil {
				res.Files = map[string]string{}
			}
			res.Files[path.Clean(p)] = s + "\n"
		}
	}
	res.Dirs = append(res.Dirs, a.Dirs...)
	return res, nil
}

// whenHolds checks a RequiredWhen expression: comma-separated option IDs (non-empty),
// id=value or id!=value; all must hold.
func whenHolds(expr string, opt map[string]string) bool {
	for _, c := range strings.Split(expr, ",") {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		if k, v, ok := strings.Cut(c, "!="); ok {
			if opt[strings.TrimSpace(k)] == strings.TrimSpace(v) {
				return false
			}
		} else if k, v, ok := strings.Cut(c, "="); ok {
			if opt[strings.TrimSpace(k)] != strings.TrimSpace(v) {
				return false
			}
		} else if opt[c] == "" {
			return false
		}
	}
	return true
}

func (a *App) exec(t *template.Template, d Data) (string, error) {
	var b bytes.Buffer
	if err := t.Execute(&b, d); err != nil {
		return "", fmt.Errorf("catalog %s: %w", a.ID, err)
	}
	return b.String(), nil
}

// files2 renders the compose file and the .env.
func (a *App) files2(d Data) (compose, env string, err error) {
	if compose, err = a.exec(a.compose, d); err != nil {
		return "", "", err
	}
	if env, err = a.exec(a.env, d); err != nil {
		return "", "", err
	}
	return strings.TrimLeft(compose, "\n"), strings.TrimLeft(env, "\n"), nil
}

// parsePort reads a port option: "8222", or "127.0.0.1:8222" to bind only that address.
// It returns the port, the bind address ("" for all interfaces) and the host-side
// binding for compose ("8222" or "127.0.0.1:8222").
func parsePort(v string) (port int, host, bind string, err error) {
	if p, aerr := strconv.Atoi(v); aerr == nil {
		if p < 1 || p > 65535 {
			return 0, "", "", errors.New("enter a port from 1 to 65535, or address:port like 127.0.0.1:8222")
		}
		return p, "", strconv.Itoa(p), nil
	}
	h, ps, serr := net.SplitHostPort(v)
	if serr != nil {
		return 0, "", "", errors.New("enter a port from 1 to 65535, or address:port like 127.0.0.1:8222")
	}
	p, aerr := strconv.Atoi(ps)
	if aerr != nil || p < 1 || p > 65535 {
		return 0, "", "", errors.New("enter a port from 1 to 65535, or address:port like 127.0.0.1:8222")
	}
	if h == "" {
		return p, "", strconv.Itoa(p), nil
	}
	ip := net.ParseIP(h)
	if ip == nil {
		return 0, "", "", errors.New("the address must be an IP address, like 127.0.0.1")
	}
	host = ip.String()
	return p, host, net.JoinHostPort(host, strconv.Itoa(p)), nil
}

func protos(p string) []string {
	if p == "both" {
		return []string{"tcp", "udp"}
	}
	return []string{p}
}

func randomSecret(n int) string {
	const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
	b := make([]byte, n)
	for i := range b {
		k, _ := rand.Int(rand.Reader, big.NewInt(int64(len(chars))))
		b[i] = chars[k.Int64()]
	}
	return string(b)
}
