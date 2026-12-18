package api

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/hardware"
)

// hardwareInfo is this node's GPUs, with Docker asked whether it has the NVIDIA runtime.
func (l *Local) hardwareInfo() hardware.Info {
	nv := false
	if info, err := l.docker.Info(); err == nil {
		_, nv = info.Runtimes["nvidia"]
	}
	return hardware.Detect(nv)
}

// timezone is the host's zone name (Europe/Oslo) from /etc/localtime, for the apps' TZ.
func timezone() string {
	if tz := os.Getenv("TZ"); tz != "" && !strings.ContainsAny(tz, "\"$\n:") {
		return tz
	}
	if p, err := os.Readlink("/etc/localtime"); err == nil {
		if _, zone, ok := strings.Cut(p, "zoneinfo/"); ok && zone != "" {
			return zone
		}
	}
	return "Etc/UTC"
}

type installBody struct {
	App string `json:"app"`
	catalog.Install
	// Edited in the dialog's compose view; used instead of the rendered files when set.
	Compose *string `json:"compose"`
	Env     *string `json:"env"`
}

// catalogRoutes serves the App store on this node: what can be installed (with
// this node's GPUs and what's installed already), a preview, and the install itself.
func (l *Local) catalogRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /apps/catalog", func(w http.ResponseWriter, r *http.Request) {
		o, err := l.owner(r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		hw := l.hardwareInfo()
		apps := []*catalog.App{}
		for _, a := range catalog.List() {
			if a.RunsOn(hw.Arch) {
				apps = append(apps, a)
			}
		}
		// Stacks installed from the catalog, by app; and every stack name, so the dialog can
		// suggest a free one. "store" is those stacks' App store state, for the Update badge.
		installed := map[string][]string{}
		names := []string{}
		cs, _ := l.docker.Containers()
		stacks := docker.ListStacks(o, cs)
		matchStacks(stacks, cs)
		for _, s := range stacks {
			names = append(names, s.Name)
			if s.App != "" {
				installed[s.App] = append(installed[s.App], s.Name)
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"apps": apps, "hardware": hw, "installed": installed,
			"stacks": names, "root": o.Root(), "store": l.storeStatus(o, stacks), "source": l.storeGet.Status()})
	})

	render := func(r *http.Request) (installBody, *catalog.App, catalog.Result, docker.Owner, error) {
		var body installBody
		if err := readJSON(r, &body); err != nil {
			return body, nil, catalog.Result{}, docker.Owner{}, err
		}
		a, found := catalog.Get(body.App)
		if !found {
			return body, nil, catalog.Result{}, docker.Owner{}, fmt.Errorf("no app %q in the catalog", body.App)
		}
		o, err := l.owner(r)
		if err != nil {
			return body, a, catalog.Result{}, o, err
		}
		if !docker.ValidStackName(body.Name) {
			return body, a, catalog.Result{}, o, errors.New("a name is lower-case letters, digits, - and _ (up to 64)")
		}
		res, err := a.Render(body.Install, o.UID, o.GID, timezone(), l.hardwareInfo())
		return body, a, res, o, err
	}

	mux.HandleFunc("POST /apps/render", func(w http.ResponseWriter, r *http.Request) {
		_, _, res, _, err := render(r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	})

	mux.HandleFunc("POST /apps/install", func(w http.ResponseWriter, r *http.Request) {
		body, a, res, o, err := render(r)
		what := "install " + body.App + " as " + body.Name
		if err != nil {
			act(r, what, err)
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if dir, _ := docker.StackDir(o, body.Name); dir != "" {
			if _, err := os.Stat(dir); err == nil {
				err = fmt.Errorf("there's already an app called %s (%s): pick another name", body.Name, filepath.Base(dir))
				writeErr(w, http.StatusConflict, err)
				return
			}
		}
		// Ports something else holds would only fail at start, after the files are written.
		published := map[string]bool{}
		if cs, err := l.docker.Containers(); err == nil {
			for _, c := range cs {
				for _, p := range c.Ports {
					if p.PublicPort > 0 {
						published[fmt.Sprintf("%d/%s", p.PublicPort, p.Type)] = true
					}
				}
			}
		}
		if busy := catalog.Busy(res.Ports, published); len(busy) > 0 {
			err := fmt.Errorf("port %s is already in use on this node: pick another one", strings.Join(busy, ", "))
			act(r, what, err)
			writeErr(w, http.StatusConflict, err)
			return
		}
		compose, env := res.Compose, res.Env
		if body.Compose != nil {
			compose = *body.Compose
		}
		if body.Env != nil {
			env = *body.Env
		}
		if _, err := docker.SaveStack(o, body.Name, compose, env, true); err != nil {
			act(r, what, err)
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if err := docker.SeedStack(o, body.Name, a.ID, res.Dirs, res.Files); err != nil {
			act(r, what, err)
			writeJSON(w, http.StatusOK, map[string]any{"startError": "saved, but preparing its folders failed: " + err.Error(), "notes": res.Notes})
			return
		}
		// What the store wrote, so later store changes can be applied (storesync).
		if dir, err := docker.StackDir(o, body.Name); err == nil {
			docker.WriteAppRecord(o, dir, docker.AppRecord{App: a.ID, Answers: res.Answers, GPU: body.GPU,
				Catalog: a.Hash(), Rendered: catalog.Sum(res.Compose)})
		}
		act(r, what, nil)
		job, err := l.stackJobs.Start(o, body.Name, "install", false)
		if err != nil {
			act(r, "stack start "+body.Name, err)
			writeJSON(w, http.StatusOK, map[string]any{"startError": err.Error(), "notes": res.Notes})
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{"job": job, "notes": res.Notes, "ports": res.Ports})
	})
}
