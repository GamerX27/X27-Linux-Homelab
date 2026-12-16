package api

import (
	"crypto/tls"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/activity"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/auth"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/cluster"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/config"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/network"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/nodes"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/tlsutil"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/vip"
)

type Options struct {
	Version string
	Mode    string
	Dev     bool
	Cert    tls.Certificate
	Web     fs.FS
	Auth    auth.Authenticator

	// A standby holding the virtual IP serves both: one Local for the two, and the main
	// node's name for the banner saying it stands in.
	Local      *Local
	StandbyFor string
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://gravatar.com https://www.gravatar.com; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		if r.TLS != nil {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		next.ServeHTTP(w, r)
	})
}

// summaryCache is the main node's memory of each node's last good summary, so a node
// that is slow to answer — rpm-ostree blocked on a transaction, a busy dockerd — doesn't
// flap offline on a blip: one retry, and the last answer keeps it online (marked stale)
// for a short grace period before it really is shown as offline.
type summaryCache struct {
	timeout time.Duration // per attempt
	grace   time.Duration // how long the last good summary keeps a node online

	mu   sync.Mutex
	last map[string]summaryLastGood
}

type summaryLastGood struct {
	s  Summary
	at time.Time
}

func newSummaryCache() *summaryCache {
	return &summaryCache{timeout: 10 * time.Second, grace: 45 * time.Second, last: map[string]summaryLastGood{}}
}

// transient is a network-level hiccup worth one retry: a timeout or a connection error.
// An HTTP answer (401, a bad certificate) is the node speaking; it fails at once.
func transient(err error) bool {
	if err == nil {
		return false
	}
	for _, s := range []string{"context deadline exceeded", "Client.Timeout", "connection refused",
		"connection reset", "no route to host", "broken pipe", "EOF", "dial tcp"} {
		if strings.Contains(err.Error(), s) {
			return true
		}
	}
	return false
}

// summaryErr puts a friendlier wording on Go's timeout text; anything else (cert
// mismatch, 401) surfaces as it is. The raw error stays in detail.
func summaryErr(name string, err error) (msg, detail string) {
	msg = err.Error()
	if transient(err) && (strings.Contains(msg, "context deadline exceeded") || strings.Contains(msg, "Client.Timeout")) {
		return fmt.Sprintf("%s didn't answer in time (it may be busy updating). Retrying.", name), msg
	}
	return msg, ""
}

// fetch gets a node's summary: a retry on a timeout or connection error, and the
// last good one (stale) while the node still answers within the grace period. The
// retry shares an overall budget with the first attempt, so a node that is down and
// dropping packets can't hold up the node list for twice the timeout.
func (c *summaryCache) fetch(store *nodes.Store, n nodes.Node) (s Summary, stale bool, err error) {
	start := time.Now()
	err = store.GetJSON(n, "/summary", c.timeout, &s)
	if err != nil && transient(err) {
		if left := c.timeout + 2*time.Second - time.Since(start); left > time.Second {
			if left > c.timeout {
				left = c.timeout
			}
			err = store.GetJSON(n, "/summary", left, &s)
		}
	}
	if err == nil {
		c.mu.Lock()
		c.last[n.ID] = summaryLastGood{s: s, at: time.Now()}
		c.mu.Unlock()
		return s, false, nil
	}
	c.mu.Lock()
	lg, ok := c.last[n.ID]
	c.mu.Unlock()
	if ok && time.Since(lg.at) < c.grace {
		return lg.s, true, nil
	}
	return Summary{}, false, err
}

// NewMain serves the UI, login, the node list, and every node's API under /api/n/{id}/.
func NewMain(o Options) (http.Handler, error) {
	store, err := nodes.Open()
	if err != nil {
		return nil, err
	}
	// Same-origin websockets only (gorilla's default origin check).
	local := o.Local
	if local == nil {
		local = NewLocal(o.Version, o.Dev, &websocket.Upgrader{})
	}
	local.Fingerprint = tlsutil.Fingerprint(o.Cert)
	localAPI := local.Handler()
	sessions := auth.NewManager(o.Auth, !o.Dev)
	sessions.Persist(filepath.Join(config.StateDir, "sessions.json"))
	profiles := auth.NewProfiles(config.StateDir)
	fingerprint := tlsutil.Fingerprint(o.Cert)

	mux := http.NewServeMux()
	static := http.FileServerFS(o.Web)
	mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Embedded files have no modification time, so make browsers revalidate: the UI
		// changes with every image update.
		w.Header().Set("Cache-Control", "no-cache")
		static.ServeHTTP(w, r)
	}))
	// App icons come from the App store in use, which can change without a new dashboard.
	mux.HandleFunc("GET /appicons/{file}", func(w http.ResponseWriter, r *http.Request) {
		id, ok := strings.CutSuffix(r.PathValue("file"), ".svg")
		f := ""
		if ok {
			f = catalog.IconFile(id)
		}
		if f == "" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeFile(w, r, f)
	})

	mux.HandleFunc("POST /auth/login", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Username, Password string }
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		s, err := sessions.Login(w, r, body.Username, body.Password)
		if err != nil {
			log.Printf("failed login for %q from %s", body.Username, r.RemoteAddr)
			activity.Add(activity.Entry{User: body.Username, Via: "web", Action: "log in from " + r.RemoteAddr, Error: "wrong user name or password, or not allowed"})
			writeErr(w, http.StatusUnauthorized, err)
			return
		}
		log.Printf("%s logged in from %s", s.User, r.RemoteAddr)
		activity.Add(activity.Entry{User: s.User, Via: "web", Action: "log in from " + r.RemoteAddr, OK: true})
		writeJSON(w, http.StatusOK, map[string]string{"user": s.User, "csrf": s.CSRF})
	})
	mux.HandleFunc("POST /auth/logout", func(w http.ResponseWriter, r *http.Request) {
		sessions.Logout(w, r)
		writeJSON(w, http.StatusOK, map[string]string{})
	})
	mux.HandleFunc("GET /auth/me", func(w http.ResponseWriter, r *http.Request) {
		s := sessions.Session(r)
		if s == nil {
			writeErr(w, http.StatusUnauthorized, errors.New("not logged in"))
			return
		}
		host, _ := os.Hostname()
		writeJSON(w, http.StatusOK, map[string]string{"user": s.User, "csrf": s.CSRF,
			"version": o.Version, "hostname": host, "fingerprint": fingerprint,
			"gravatar": profiles.Gravatar(s.User), "standbyFor": o.StandbyFor})
	})

	api := http.NewServeMux()
	var cl *clusterMain // set below; pairing a node kicks it
	// Each node's last good summary: a node that is slow to answer (busy updating, a
	// stalled dockerd) stays online for a short while instead of flapping offline.
	summaries := newSummaryCache()
	api.HandleFunc("GET /api/nodes", func(w http.ResponseWriter, r *http.Request) {
		type entry struct {
			nodes.Public
			Local   bool     `json:"local"`
			Online  bool     `json:"online"`
			Error   string   `json:"error,omitempty"`
			Detail  string   `json:"detail,omitempty"` // the raw error behind a friendlier Error
			Summary *Summary `json:"summary,omitempty"`
			// A member standing in: StandIn on this node; Absent on the main node it stands
			// in for, which it can't manage (Up: it answers anyway).
			StandIn bool `json:"standIn,omitempty"`
			Absent  bool `json:"absent,omitempty"`
			Up      bool `json:"up,omitempty"`
			// Answered late; the summary is the last one that did answer.
			Stale bool `json:"stale,omitempty"`
		}
		host, _ := os.Hostname()
		ls := local.summary()
		out := []entry{{Public: nodes.Public{ID: "local", Name: host, Address: "this node", Fingerprint: fingerprint},
			Local: true, Online: true, Summary: &ls, StandIn: o.StandbyFor != ""}}
		if o.StandbyFor != "" {
			m := entry{Public: nodes.Public{ID: standInMainID, Name: o.StandbyFor, Address: vip.Load().MainAddr}, Absent: true}
			if mainUp(store, fingerprint) {
				m.Up = true
				m.Error = fmt.Sprintf("%s is up, but %s holds the virtual IP. Manage %s on its own address, or move the virtual IP back to it under Settings → Cluster.", o.StandbyFor, host, o.StandbyFor)
			} else {
				m.Error = fmt.Sprintf("%s doesn't answer: it's down, or %s can't reach it. %s holds the virtual IP and shows its dashboard here meanwhile.", o.StandbyFor, host, host)
			}
			out = append(out, m)
		}
		list := store.List()
		rest := make([]entry, len(list))
		var wg sync.WaitGroup
		for i, n := range list {
			wg.Add(1)
			go func() {
				defer wg.Done()
				e := entry{Public: n.Public()}
				if s, stale, err := summaries.fetch(store, n); err != nil {
					e.Error, e.Detail = summaryErr(n.Name, err)
				} else {
					e.Online, e.Summary, e.Stale = true, &s, stale
				}
				rest[i] = e
			}()
		}
		wg.Wait()
		writeJSON(w, http.StatusOK, append(out, rest...))
	})
	api.HandleFunc("POST /api/nodes", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Name, Address, Password string }
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		n, err := store.Pair(body.Address, body.Password, body.Name)
		if err != nil {
			act(r, "pair node "+body.Address, err)
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		act(r, fmt.Sprintf("pair node %s (%s)", n.Name, n.Address), nil)
		cl.Kick() // cluster shares meant for every node go on this one too
		writeJSON(w, http.StatusOK, n.Public())
	})
	api.HandleFunc("POST /api/nodes/{id}/rename", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Name string }
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		result(w, r, "rename node "+r.PathValue("id"), "", store.Rename(r.PathValue("id"), body.Name))
	})
	// A node's port: the node restarts on it, then the main node uses the new address.
	api.HandleFunc("POST /api/nodes/{id}/port", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Port int }
		if err := readJSON(r, &body); err != nil || !config.ValidPort(body.Port) {
			writeErr(w, http.StatusBadRequest, errors.New("enter a port from 1 to 65535"))
			return
		}
		n, ok := store.Get(r.PathValue("id"))
		if !ok {
			writeErr(w, http.StatusNotFound, errors.New("no such node"))
			return
		}
		host, _, err := net.SplitHostPort(n.Address)
		if err != nil {
			host = n.Address
		}
		if err = store.PostBody(n, userOf(r), "/dashboard/port", 15*time.Second, body, nil); err == nil {
			err = store.SetAddress(n.ID, net.JoinHostPort(host, strconv.Itoa(body.Port)))
		}
		result(w, r, "port of node "+n.Name+" to "+strconv.Itoa(body.Port), "Restarting on port "+strconv.Itoa(body.Port)+".", err)
	})
	// A paired node's network change. If it moves the address the main node reaches it on,
	// the main node follows it there and keeps the change itself once the node answers;
	// if it never does, NetworkManager on the node reverts and the old address comes back.
	api.HandleFunc("POST /api/nodes/{id}/network/{uuid}", func(w http.ResponseWriter, r *http.Request) {
		var body network.Conn
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		n, ok := store.Get(r.PathValue("id"))
		if !ok {
			writeErr(w, http.StatusNotFound, errors.New("no such node"))
			return
		}
		uuid := r.PathValue("uuid")
		var before struct{ Connections []network.Conn }
		if err := store.GetJSON(n, "/settings/network", 15*time.Second, &before); err != nil {
			writeErr(w, http.StatusBadGateway, err)
			return
		}
		var out struct{ Pending network.Pending }
		if err := store.PostBody(n, userOf(r), "/settings/network/"+uuid, 15*time.Second, body, &out); err != nil {
			result(w, r, "network change on node "+n.Name, "", err)
			return
		}
		moved := ""
		if host, port, err := net.SplitHostPort(n.Address); err == nil && body.Method == "manual" && len(body.Addresses) > 0 {
			newIP, _, _ := strings.Cut(body.Addresses[0], "/")
			for _, c := range before.Connections {
				if c.UUID == uuid && hasIP(c.Current.Addresses, host) && !hasIP(body.Addresses, host) {
					moved = net.JoinHostPort(newIP, port)
				}
			}
		}
		if moved != "" {
			go followNode(store, n, moved)
		}
		act(r, "network change on node "+n.Name, nil)
		writeJSON(w, http.StatusOK, map[string]any{"pending": out.Pending, "movedTo": moved})
	})
	api.HandleFunc("DELETE /api/nodes/{id}", func(w http.ResponseWriter, r *http.Request) {
		n, err := store.Remove(r.PathValue("id"))
		if err == nil {
			go store.Unpair(n)
			if err = cl.forgetNode(n.ID); err == nil {
				cl.Kick()
			}
		}
		result(w, r, "remove node "+n.Name, "", err)
	})
	api.HandleFunc("POST /api/profile", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Email string }
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		hash, err := profiles.SetEmail(userOf(r), body.Email)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"gravatar": hash})
	})
	// The activity of every node (or ?node=<id>), merged newest first.
	api.HandleFunc("GET /api/activity", func(w http.ResponseWriter, r *http.Request) {
		q := activityQuery(r)
		if q.Limit <= 0 {
			q.Limit = activity.DefaultLimit
		}
		q.Limit = min(q.Limit, activity.MaxLimit)
		host, _ := os.Hostname()
		want := r.URL.Query().Get("node")
		var mu sync.Mutex
		var all []activity.Entry
		var failed []string
		if want == "" || want == "local" {
			es, _ := activity.Read(q)
			for i := range es {
				es[i].Node = host
			}
			all = append(all, es...)
		}
		var wg sync.WaitGroup
		for _, n := range store.List() {
			if want != "" && want != n.ID {
				continue
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				var res struct{ Entries []activity.Entry }
				if err := store.GetJSON(n, "/activity?"+r.URL.Query().Encode(), 8*time.Second, &res); err != nil {
					mu.Lock()
					failed = append(failed, n.Name)
					mu.Unlock()
					return
				}
				mu.Lock()
				for _, e := range res.Entries {
					e.Node = n.Name
					all = append(all, e)
				}
				mu.Unlock()
			}()
		}
		wg.Wait()
		sort.SliceStable(all, func(a, b int) bool { return all[a].Time > all[b].Time })
		more := len(all) > q.Limit
		if more {
			all = all[:q.Limit]
		}
		if all == nil {
			all = []activity.Entry{}
		}
		writeJSON(w, http.StatusOK, map[string]any{"entries": all, "unreachable": failed, "more": more || len(all) == q.Limit})
	})
	rolloutRoutes(api, local, store)
	moveMainRoutes(api, localAPI, store)
	cl = clusterMainRoutes(api, local, localAPI, store, o.StandbyFor != "")
	// The other members of the virtual IP reach the main node's cluster API with the
	// cluster's secret (their status checks).
	mux.Handle("/api/v1/cluster/", clusterPeer(localAPI))
	tokens, _, err := aiRoutes(mux, api, o)
	if err != nil {
		return nil, err
	}
	// Export & import carry the paired nodes and API tokens, which only the main node has.
	local.backups.Server.Nodes, local.backups.Server.Tokens = store, tokens
	if o.StandbyFor == "" {
		local.backups.Server.ClusterExport, local.backups.Server.ClusterImport = exportClusterShares, cl.importShares
	}
	api.HandleFunc("/api/n/{id}/", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		prefix := "/api/n/" + id
		if id == "local" {
			http.StripPrefix(prefix, localAPI).ServeHTTP(w, r)
			return
		}
		n, ok := store.Get(id)
		if !ok {
			writeErr(w, http.StatusNotFound, errors.New("no such node"))
			return
		}
		http.StripPrefix(prefix, store.Proxy(n, userOf(r), viaOf(r))).ServeHTTP(w, r)
	})

	mux.Handle("/api/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s := sessions.Session(r)
		if s == nil {
			writeErr(w, http.StatusUnauthorized, errors.New("not logged in"))
			return
		}
		if !auth.CheckCSRF(s, r) {
			writeErr(w, http.StatusForbidden, errors.New("missing or wrong CSRF token, reload the page"))
			return
		}
		api.ServeHTTP(w, withVia(withUser(r, s.User), "web"))
	}))
	return securityHeaders(fakeReboot(mux)), nil
}

// standInMainID is the main node in a stand-in's node list.
const standInMainID = "main-node"

// mainUp asks the main node's cluster API (with the cluster's secret) whether it answers;
// fingerprint is the main node's certificate, which the stand-in serves too.
func mainUp(store *nodes.Store, fingerprint string) bool {
	v, st := vip.Load(), cluster.Load()
	if v.MainAddr == "" || st.Secret == "" {
		return false
	}
	var ls cluster.LocalStatus
	n := nodes.Node{ID: "cluster-main", Name: v.MainName, Address: v.MainAddr, Token: st.Secret, Fingerprint: fingerprint}
	return store.GetJSON(n, "/cluster/local", 3*time.Second, &ls) == nil
}

// NewNode serves only the API, to the one main node holding its token, plus /pair.
func NewNode(o Options) http.Handler {
	// The main node proxies browser websockets; the bearer token is the protection here.
	local := o.Local
	if local == nil {
		local = NewLocal(o.Version, o.Dev, &websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }})
	}
	fingerprint := tlsutil.Fingerprint(o.Cert)
	local.Fingerprint = fingerprint
	localAPI := local.Handler()

	var pairMu sync.Mutex
	var pairFails int
	var pairLockUntil time.Time

	mux := http.NewServeMux()
	mux.HandleFunc("POST /pair", func(w http.ResponseWriter, r *http.Request) {
		pairMu.Lock()
		defer pairMu.Unlock()
		if time.Now().Before(pairLockUntil) {
			writeErr(w, http.StatusTooManyRequests, errors.New("too many wrong pairing passwords, wait a minute"))
			return
		}
		var body struct{ Password string }
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		cfg, err := config.Load()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		if cfg.PairHash == "" {
			writeErr(w, http.StatusForbidden, errors.New("this node isn't waiting to be paired (run `dashboard pair` on it)"))
			return
		}
		if !config.Check(cfg.PairHash, config.NormalizePairPassword(body.Password)) {
			if pairFails++; pairFails >= 5 {
				pairFails, pairLockUntil = 0, time.Now().Add(time.Minute)
			}
			log.Printf("wrong pairing password from %s", r.RemoteAddr)
			activity.Add(activity.Entry{Via: "main node", Action: "pair with a main node at " + r.RemoteAddr, Error: "wrong pairing password"})
			writeErr(w, http.StatusForbidden, errors.New("wrong pairing password"))
			return
		}
		token := config.NewToken()
		cfg.TokenHash, cfg.PairHash = config.Hash(token), ""
		if err := cfg.Save(); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		pairFails = 0
		host, _ := os.Hostname()
		log.Printf("paired with main node at %s", r.RemoteAddr)
		activity.Add(activity.Entry{Via: "main node", Action: "pair with the main node at " + r.RemoteAddr, OK: true})
		writeJSON(w, http.StatusOK, map[string]string{"token": token, "hostname": host, "fingerprint": fingerprint})
	})

	authorized := func(r *http.Request) bool {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || tok == "" {
			return false
		}
		cfg, err := config.Load()
		return err == nil && config.Check(cfg.TokenHash, tok)
	}

	mux.HandleFunc("POST /unpair", func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r) {
			writeErr(w, http.StatusUnauthorized, errors.New("unauthorized"))
			return
		}
		cfg, err := config.Load()
		if err == nil {
			cfg.TokenHash = ""
			err = cfg.Save()
		}
		if vip.Load().Enabled {
			if verr := vip.Apply(vip.Config{}); verr != nil && err == nil {
				err = verr
			}
		}
		log.Printf("main node at %s unpaired this node", r.RemoteAddr)
		activity.Add(activity.Entry{Via: "main node", Action: "unpaired by the main node at " + r.RemoteAddr, OK: true})
		result(w, r, "unpair", "", err)
	})

	mux.Handle("/api/v1/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r) {
			writeErr(w, http.StatusUnauthorized, errors.New("unauthorized"))
			return
		}
		via := r.Header.Get(nodes.ViaHeader)
		if via == "" {
			via = "main node"
		}
		http.StripPrefix("/api/v1", localAPI).ServeHTTP(w, withVia(withUser(r, r.Header.Get(nodes.UserHeader)), via))
	}))
	return securityHeaders(mux)
}

// NewSharedLocal is one Local for a standby that serves the node API and the dashboard.
func NewSharedLocal(version string, dev bool) *Local {
	return NewLocal(version, dev, &websocket.Upgrader{})
}

// StandbyHandler is a standby holding the virtual IP: the node API (for a main node that's
// back) and everything else from the dashboard it stands in for.
func StandbyHandler(node, main http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if strings.HasPrefix(p, "/api/v1/") || p == "/pair" || p == "/unpair" {
			node.ServeHTTP(w, r)
			return
		}
		main.ServeHTTP(w, r)
	})
}
