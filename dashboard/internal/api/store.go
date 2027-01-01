package api

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/user"
	"strings"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/activity"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/storefetch"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/storesync"
)

func (l *Local) storeEnv() storesync.Env {
	return storesync.Env{TZ: timezone(), HW: l.hardwareInfo()}
}

// storeStatus is the App store state of each of the owner's store apps, by stack name.
func (l *Local) storeStatus(o docker.Owner, stacks []docker.Stack) map[string]storesync.Status {
	out := map[string]storesync.Status{}
	env := l.storeEnv()
	for _, s := range stacks {
		if s.App == "" || !s.InRoot {
			continue
		}
		if st, ok := storesync.Of(o, s.Name, env); ok {
			out[s.Name] = st
		}
	}
	return out
}

// recreateIfRunning restarts a stack on its new files, when it was running.
func (l *Local) recreateIfRunning(o docker.Owner, name string) (bool, error) {
	cs, _ := l.docker.Containers()
	for _, s := range docker.ListStacks(o, cs) {
		if s.Name == name && s.Running > 0 {
			_, err := l.stackJobs.Start(o, name, "apply", false)
			return true, err
		}
	}
	return false, nil
}

// storeSweep applies store updates to the apps whose files weren't edited, for every user.
// It runs a little after the dashboard starts and after every download that changed the store.
func (l *Local) storeSweep() {
	owners := storesync.Owners()
	if l.Dev {
		if u, err := user.Current(); err == nil {
			if o, err := docker.LookupOwner(u.Username); err == nil {
				owners = append(owners, o)
			}
		}
	}
	seen := map[int]bool{}
	for _, o := range owners {
		if seen[o.UID] {
			continue
		}
		seen[o.UID] = true
		for _, a := range storesync.Sweep([]docker.Owner{o}, l.storeEnv()) {
			what := "App store update for " + a.Name
			if a.Err == nil {
				if _, err := l.recreateIfRunning(a.Owner, a.Name); err != nil {
					a.Err = err
				}
			}
			if a.Err != nil {
				log.Printf("%s: %s failed: %v", a.Owner.Name, what, a.Err)
			} else {
				log.Printf("%s: %s applied", a.Owner.Name, what)
			}
			activity.Add(activity.Entry{User: a.Owner.Name, Via: "dashboard", Action: what, OK: a.Err == nil, Error: errText(a.Err)})
		}
	}
}

func (l *Local) storeRoutes(mux *http.ServeMux) {
	// Where this machine's App store comes from, and a check for a newer one.
	mux.HandleFunc("GET /apps/store", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, l.storeGet.Status())
	})
	mux.HandleFunc("POST /apps/store/check", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
		defer cancel()
		changed, err := l.checkStore(ctx)
		act(r, "check for App store updates", err)
		if changed {
			go l.storeSweep()
		}
		writeJSON(w, http.StatusOK, map[string]any{"changed": changed, "store": l.storeGet.Status()})
	})
	// What the store would write now next to what the app has, for the side-by-side view.
	mux.HandleFunc("GET /docker/stacks/{name}/store", func(w http.ResponseWriter, r *http.Request) {
		o, err := l.owner(r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		name := r.PathValue("name")
		st, isStore := storesync.Of(o, name, l.storeEnv())
		if !isStore {
			writeErr(w, http.StatusNotFound, errNotStore(name))
			return
		}
		out := map[string]any{"status": st}
		if st.State != storesync.Gone {
			res, _, err := storesync.Render(o, name, l.storeEnv())
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			dir, _ := docker.StackDir(o, name)
			mine, _ := os.ReadFile(storesync.ComposeFile(dir))
			out["store"], out["mine"] = res.Compose, string(mine)
		}
		if st.Undo {
			out["before"] = storesync.Before(o, name)
		}
		writeJSON(w, http.StatusOK, out)
	})
	// An installed store app's answers (ports, folders, addresses), to change them later.
	mux.HandleFunc("GET /docker/stacks/{name}/store/settings", func(w http.ResponseWriter, r *http.Request) {
		o, err := l.owner(r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		st, err := storesync.SettingsOf(o, r.PathValue("name"), l.storeEnv())
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, st)
	})
	mux.HandleFunc("POST /docker/stacks/{name}/store/settings", func(w http.ResponseWriter, r *http.Request) {
		o, err := l.owner(r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		name := r.PathValue("name")
		var body struct {
			Options map[string]string `json:"options"`
		}
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if j, _ := l.stackJobs.Job(name); j != nil && j.Running() {
			writeErr(w, http.StatusConflict, docker.ErrStackBusy)
			return
		}
		what := "change the settings of " + name
		plan, err := storesync.Plan(o, name, l.storeEnv(), body.Options)
		if err != nil {
			act(r, what, err)
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		// Ports the app doesn't publish yet must be free.
		had := map[string]bool{}
		for _, p := range plan.Before.Ports {
			had[fmt.Sprintf("%d/%s", p.Port, p.Proto)] = true
		}
		var fresh []catalog.Port
		for _, p := range plan.After.Ports {
			if !had[fmt.Sprintf("%d/%s", p.Port, p.Proto)] {
				fresh = append(fresh, p)
			}
		}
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
		if busy := catalog.Busy(fresh, published); len(busy) > 0 {
			err := fmt.Errorf("port %s is already in use on this machine: pick another one", strings.Join(busy, ", "))
			act(r, what, err)
			writeErr(w, http.StatusConflict, err)
			return
		}
		_, err = storesync.Reconfigure(o, name, l.storeEnv(), body.Options)
		act(r, what, err)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		restarted, err := l.recreateIfRunning(o, name)
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"startError": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"restarted": restarted})
	})
	mux.HandleFunc("POST /docker/stacks/{name}/store/{op}", func(w http.ResponseWriter, r *http.Request) {
		o, err := l.owner(r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		name, op := r.PathValue("name"), r.PathValue("op")
		// Changing the files under a running start or restart would leave the app on the old ones.
		if j, _ := l.stackJobs.Job(name); j != nil && j.Running() {
			writeErr(w, http.StatusConflict, docker.ErrStackBusy)
			return
		}
		var what string
		switch op {
		case "apply":
			what, err = "use the App store version of "+name, storesync.Apply(o, name, l.storeEnv())
		case "undo":
			what = "undo the App store update of " + name
			// An app whose update upgrades its database is stopped first, also when nothing shows
			// of that yet: the upgrade may be running right now.
			if st, ok := storesync.Of(o, name, l.storeEnv()); ok {
				if a, found := catalog.Get(st.App); found && a.PgData != "" {
					l.undoStopped(w, r, o, name, what)
					return
				}
			}
			err = storesync.Undo(o, name)
		case "keep":
			what, err = "keep my own compose file for "+name, storesync.Keep(o, name)
		default:
			writeErr(w, http.StatusNotFound, errNotStore(name))
			return
		}
		act(r, what, err)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		restarted := false
		if op != "keep" {
			if restarted, err = l.recreateIfRunning(o, name); err != nil {
				writeJSON(w, http.StatusOK, map[string]any{"startError": err.Error()})
				return
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"restarted": restarted})
	})
}

// undoStopped undoes the store update of an app whose database may have been upgraded by it:
// the app is stopped while the old files and database are put back, and started again if it
// was running.
func (l *Local) undoStopped(w http.ResponseWriter, r *http.Request, o docker.Owner, name, what string) {
	fail := func(err error) {
		act(r, what, err)
		writeErr(w, http.StatusBadRequest, err)
	}
	cs, err := l.docker.Containers()
	if err != nil {
		fail(err)
		return
	}
	// Anything not stopped counts: a crash-looping database is "restarting", not running.
	exists, active := false, false
	for _, c := range cs {
		if c.Labels["com.docker.compose.project"] == name {
			exists = true
			active = active || (c.State != "exited" && c.State != "created" && c.State != "dead")
		}
	}
	if exists {
		if _, err := l.docker.StackAction(o, name, "stop"); err != nil {
			fail(fmt.Errorf("stopping %s: %w", name, err))
			return
		}
	}
	if err := storesync.Undo(o, name); err != nil {
		if active {
			if _, rerr := l.docker.StackAction(o, name, "resume"); rerr != nil {
				err = fmt.Errorf("%w (starting it again failed too: %v)", err, rerr)
			}
		}
		fail(err)
		return
	}
	act(r, what, nil)
	if active {
		if _, err := l.stackJobs.Start(o, name, "apply", false); err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"startError": err.Error()})
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"restarted": active})
}

type storeErr string

func (e storeErr) Error() string { return string(e) }

func errNotStore(name string) error { return storeErr(name + " isn't from the App store") }

// checkStore downloads the store for this machine's channel; a changed store is swept in
// right away (unedited apps get the new version).
func (l *Local) checkStore(ctx context.Context) (bool, error) {
	changed, err := l.storeGet.Check(ctx, storefetch.Branch(l.channelStatus(false).Current))
	if err != nil {
		log.Printf("app store: %v", err)
	}
	return changed, err
}

// startStoreSweep checks the store and sweeps once the dashboard has settled, then checks
// again every storefetch.Every.
func (l *Local) startStoreSweep() {
	go func() {
		time.Sleep(20 * time.Second)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		l.checkStore(ctx)
		cancel()
		l.storeSweep()
		for {
			time.Sleep(storefetch.Every)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			changed, _ := l.checkStore(ctx)
			cancel()
			if changed {
				l.storeSweep()
			}
		}
	}()
}
