// Package catalog is the built-in app catalog: curated apps (Jellyfin, Immich, …) with an
// icon, a description and a compose template, installed from the Apps page without
// writing compose files by hand. Everything is embedded in the binary.
//
// Each app is a folder under apps/: app.json (what the install dialog shows and asks),
// compose.yml, optionally env (the stack's .env) and files/… (starter files put in the
// stack folder before the first start, e.g. Jellyfin's encoding.xml). Templates use
// text/template with [[ ]] delimiters, so compose's own ${VAR} is left alone; see Data
// for what they get.
package catalog

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"text/template"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/hardware"
)

//go:embed apps
var appsFS embed.FS

// Option is one thing the install dialog asks.
type Option struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Kind     string `json:"kind"` // port, folder, text or secret (generated when left empty)
	Default  string `json:"default,omitempty"`
	Help     string `json:"help,omitempty"`
	Proto    string `json:"proto,omitempty"`    // port: tcp (default), udp or both
	Advanced bool   `json:"advanced,omitempty"` // folded away in the dialog
	Link     bool   `json:"link,omitempty"`     // port: a web UI, linked after installing
}

type Port struct {
	Port   int    `json:"port"`
	Proto  string `json:"proto"`            // tcp, udp or both
	Option string `json:"option,omitempty"` // the option it came from
}

// GPUUse says what an app does with a GPU and which vendors' it can use.
type GPUUse struct {
	Use     string   `json:"use"`
	Vendors []string `json:"vendors"`
}

type App struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Icon        string   `json:"icon"` // web/appicons/<id>.svg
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
	Arch        []string `json:"arch,omitempty"`  // machines it runs on; empty is amd64 and arm64

	compose, env *template.Template
	files        map[string]*template.Template
	notes        *template.Template
	hash         string // of what it writes: compose.yml, env and starter files (see Hash)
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
	textRe   = regexp.MustCompile(`^[A-Za-z0-9._@+:/ -]*$`)
	secretRe = regexp.MustCompile(`^[A-Za-z0-9]{8,128}$`)
)

var apps = mustLoad()

func mustLoad() []*App {
	list, err := load(appsFS)
	if err != nil {
		panic("catalog: " + err.Error())
	}
	return list
}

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

func load(fsys fs.FS) ([]*App, error) {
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
			if !slices.Contains([]string{"port", "folder", "text", "secret"}, o.Kind) {
				return nil, fmt.Errorf("%s: option %s has kind %q", dir, o.ID, o.Kind)
			}
		}
		c, err := fs.ReadFile(fsys, dir+"/compose.yml")
		if err != nil {
			return nil, err
		}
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

// List returns every app, by name.
func List() []*App { return apps }

func Get(id string) (*App, bool) {
	for _, a := range apps {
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
	d := Data{Name: in.Name, UID: uid, GID: gid, TZ: tz, Opt: map[string]string{}, Secret: map[string]string{}}
	var res Result
	used := map[string]string{}
	for _, o := range a.Options {
		v := strings.TrimSpace(in.Options[o.ID])
		if v == "" {
			v = o.Default
		}
		switch o.Kind {
		case "port":
			p, err := strconv.Atoi(v)
			if err != nil || p < 1 || p > 65535 {
				return Result{}, fmt.Errorf("%s: enter a port from 1 to 65535", o.Label)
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
			res.Ports = append(res.Ports, Port{Port: p, Proto: proto, Option: o.ID})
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
			if !textRe.MatchString(v) {
				return Result{}, fmt.Errorf("%s: use letters, digits and . _ @ + : / - only", o.Label)
			}
		case "secret":
			if v == "" {
				v = randomSecret(32)
			} else if !secretRe.MatchString(v) {
				return Result{}, fmt.Errorf("%s: use 8 or more letters and digits", o.Label)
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
