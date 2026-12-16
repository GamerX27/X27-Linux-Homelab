package api

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/cluster"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/config"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/migrate"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/nodes"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/storage"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/tlsutil"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/vip"
)

// ---- Every node's side ------------------------------------------------------------------

// clusterRoutes are a node's half of the cluster: its status and the switchover steps.
func (l *Local) clusterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /cluster/local", func(rw http.ResponseWriter, r *http.Request) {
		v, st := vip.Load(), cluster.Load()
		host, _ := os.Hostname()
		writeJSON(rw, http.StatusOK, cluster.LocalStatus{Host: host, Enabled: v.Enabled,
			Holds: vip.Holds(), Releasing: vip.Releasing(), Rev: st.Rev})
	})
	mux.HandleFunc("POST /cluster/release", func(rw http.ResponseWriter, r *http.Request) {
		var body struct{ On bool }
		readJSON(r, &body)
		what := "compete for the virtual IP again"
		if body.On {
			what = "give up the virtual IP"
		}
		result(rw, r, what, "", vip.Release(body.On))
	})
}

// clusterPeer serves the main node's cluster API to the other members, who present the
// cluster secret: their status checks, nothing else.
func clusterPeer(localAPI http.Handler) http.Handler {
	allowed := []string{"/cluster/local"}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		sec := cluster.Load().Secret
		if !ok || sec == "" || subtle.ConstantTimeCompare([]byte(tok), []byte(sec)) != 1 {
			writeErr(w, http.StatusUnauthorized, errors.New("unauthorized"))
			return
		}
		p := strings.TrimPrefix(r.URL.Path, "/api/v1")
		if !slices.Contains(allowed, p) {
			writeErr(w, http.StatusNotFound, errors.New("not found"))
			return
		}
		http.StripPrefix("/api/v1", localAPI).ServeHTTP(w, withVia(withUser(r, r.Header.Get(nodes.UserHeader)), "cluster"))
	})
}

// ---- The main node's side ---------------------------------------------------------------

// clusterNodes is how the cluster code reaches every node, as the move does.
type clusterNodes struct{ moveNodes }

func (c clusterNodes) List() []cluster.NodeInfo {
	host, _ := os.Hostname()
	out := []cluster.NodeInfo{{ID: cluster.LocalID, Name: host}}
	for _, n := range c.store.List() {
		out = append(out, cluster.NodeInfo{ID: n.ID, Name: n.Name})
	}
	return out
}

func (c clusterNodes) JSON(user, id, method, path string, body, out any, timeout time.Duration) error {
	return c.moveNodes.JSON(migrate.Who{User: user, Via: "cluster"}, id, method, path, body, out, timeout)
}

type clusterMain struct {
	nodes    clusterNodes
	local    *Local
	shares   *cluster.Shares
	sync     *vipSync
	readOnly bool // a member standing in: it shows the cluster, the main node changes it
	switchMu sync.Mutex
}

// Kick runs what follows a change of nodes: shares on a new node, fresh copies to members.
func (c *clusterMain) Kick() {
	if c == nil || c.readOnly {
		return
	}
	c.shares.Kick()
	c.sync.Kick()
}

// forgetNode takes a node that's no longer paired out of the cluster settings. A virtual
// IP left with fewer than two members is turned off here too.
func (c *clusterMain) forgetNode(id string) error {
	if c == nil || c.readOnly {
		return nil
	}
	wasEnabled := cluster.Load().VIP.Enabled
	if _, err := cluster.RemoveNode(id); err != nil {
		return err
	}
	if wasEnabled && !cluster.Load().VIP.Enabled && vip.Load().Enabled {
		return vip.Apply(vip.Config{})
	}
	return nil
}

// pruneUnpaired forgets members that aren't paired anymore (removed before this cleanup
// existed, or while the main node was down).
func (c *clusterMain) pruneUnpaired() {
	if c == nil || c.readOnly {
		return
	}
	for _, id := range cluster.Load().MemberIDs() {
		if id == cluster.LocalID {
			continue
		}
		if _, ok := c.nodes.store.Get(id); ok {
			continue
		}
		if err := c.forgetNode(id); err != nil {
			log.Printf("cluster: forgetting unpaired node %s: %v", id, err)
		}
	}
}

func (c *clusterMain) name(id string) string {
	if c.readOnly {
		// A stand-in: "local" in the settings is the main node, and this node is its own id.
		v := vip.Load()
		switch id {
		case cluster.LocalID:
			return v.MainName
		case v.Self:
			id = cluster.LocalID
		}
	}
	if id == cluster.LocalID {
		h, _ := os.Hostname()
		return h
	}
	if n, ok := c.nodes.store.Get(id); ok {
		return n.Name
	}
	return id
}

// memberView is one member of the virtual IP, as the Cluster page shows it.
type memberView struct {
	NodeID   string               `json:"nodeId"`
	Name     string               `json:"name"`
	Priority int                  `json:"priority"`
	Online   bool                 `json:"online"`
	Error    string               `json:"error,omitempty"`
	VIP      *vip.Status          `json:"vip,omitempty"`
	Local    *cluster.LocalStatus `json:"local,omitempty"`
	Sync     *memberSync          `json:"sync,omitempty"`
}

// members asks every member for its virtual IP status.
func (c *clusterMain) members(st cluster.State) ([]memberView, string) {
	self := ""
	if c.readOnly {
		self = vip.Load().Self
	}
	out := make([]memberView, len(st.VIP.Members))
	var syncs map[string]memberSync
	if c.sync != nil {
		syncs = c.sync.status()
	}
	var wg sync.WaitGroup
	for i, m := range st.VIP.Members {
		out[i] = memberView{NodeID: m.NodeID, Name: c.name(m.NodeID), Priority: m.Priority}
		if s, ok := syncs[m.NodeID]; ok {
			out[i].Sync = &s
		}
		id := cluster.Self(self, m.NodeID)
		if id == cluster.MainPeer {
			out[i].Name = vip.Load().MainName
			out[i].Error = "the main node; this stand-in doesn't ask it"
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			var vs vip.Status
			var ls cluster.LocalStatus
			if err := c.nodes.JSON("", id, "GET", "/settings/vip", nil, &vs, 6*time.Second); err != nil {
				out[i].Error = err.Error()
				return
			}
			out[i].Online, out[i].VIP = true, &vs
			if err := c.nodes.JSON("", id, "GET", "/cluster/local", nil, &ls, 6*time.Second); err == nil {
				out[i].Local = &ls
			}
		}()
	}
	wg.Wait()
	holder := ""
	for _, m := range out {
		if m.VIP != nil && m.VIP.Holds {
			holder = m.NodeID
		}
	}
	return out, holder
}

// nodeAddr is a member's own IPv4 address on the virtual IP's subnet and its dashboard port.
func (c *clusterMain) nodeAddr(id string, v cluster.VIPConfig) (string, int, error) {
	if id == cluster.LocalID {
		cfg, _ := config.Load()
		iface, err := vip.FindInterface(v.Address, v.Prefix)
		if err != nil {
			if vip.Fake {
				return "127.0.0.1", cfg.Port, nil
			}
			return "", 0, fmt.Errorf("%s: %w", c.name(id), err)
		}
		return iface.IP, cfg.Port, nil
	}
	n, ok := c.nodes.store.Get(id)
	if !ok {
		return "", 0, fmt.Errorf("node %s isn't paired", id)
	}
	host, port, err := net.SplitHostPort(n.Address)
	if err != nil || net.ParseIP(host).To4() == nil {
		return "", 0, fmt.Errorf("%s must be paired by its IPv4 address to be a member (it's %s)", n.Name, n.Address)
	}
	p, _ := strconv.Atoi(port)
	return host, p, nil
}

// migrateVIP turns an old main/standby virtual IP into the cluster's.
func migrateVIP() {
	v := vip.Load()
	st := cluster.Load()
	if !v.Enabled || v.Role != vip.RoleMain || v.Standby == "" || st.VIP.Address != "" {
		return
	}
	_, err := cluster.Update(func(s *cluster.State) error {
		s.VIP = cluster.VIPConfig{Enabled: true, Address: v.Address, Prefix: v.Prefix, RouterID: v.RouterID, Password: v.Password,
			Failback: true, Members: []cluster.Member{{NodeID: cluster.LocalID, Priority: 150}, {NodeID: v.Standby, Priority: 100}}}
		return nil
	})
	if err != nil {
		log.Printf("cluster: moving the virtual IP's settings over: %v", err)
		return
	}
	log.Printf("cluster: the virtual IP %s is a cluster setting now (Settings → Cluster → Virtual IP)", v.Address)
}

func errList(errs []string) error {
	if len(errs) == 0 {
		return nil
	}
	return errors.New(strings.Join(errs, "; "))
}

// clusterMainRoutes: the Cluster page's API, on the main node (and, to look only, on a member
// standing in for it).
func clusterMainRoutes(api *http.ServeMux, local *Local, localAPI http.Handler, store *nodes.Store, readOnly bool) *clusterMain {
	c := &clusterMain{nodes: clusterNodes{moveNodes{localAPI: localAPI, store: store}}, local: local, readOnly: readOnly}
	if !readOnly {
		migrateVIP()
		c.pruneUnpaired()
		c.sync = newVIPSync(store)
		c.shares = cluster.NewShares(c.nodes)
		go c.shares.Loop()
	}
	refuse := func(w http.ResponseWriter) bool {
		if c.readOnly {
			writeErr(w, http.StatusConflict, errors.New("this node is standing in for the main node; change the cluster settings on the main node"))
		}
		return c.readOnly
	}

	api.HandleFunc("GET /api/cluster", func(w http.ResponseWriter, r *http.Request) {
		st := cluster.Load()
		members, holder := c.members(st)
		resp := map[string]any{"state": st.Public(), "members": members, "holder": holder, "readOnly": c.readOnly, "nodes": c.nodes.List()}
		if c.shares != nil {
			s, at := c.shares.Status()
			resp["shares"], resp["sharesAt"] = s, at
		} else {
			resp["shares"] = map[string]any{}
		}
		writeJSON(w, http.StatusOK, resp)
	})

	api.HandleFunc("POST /api/cluster/vip", func(w http.ResponseWriter, r *http.Request) {
		if refuse(w) {
			return
		}
		var body struct {
			Enabled  bool
			Address  string
			Prefix   int
			Members  []string
			Failback bool
		}
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		out, err := c.setVIP(r, body.Enabled, body.Address, body.Prefix, body.Members, body.Failback)
		what := "turn off the virtual IP"
		if body.Enabled {
			names := make([]string, len(body.Members))
			for i, id := range body.Members {
				names[i] = c.name(id)
			}
			what = fmt.Sprintf("set the virtual IP %s/%d on %s", body.Address, body.Prefix, strings.Join(names, ", "))
		}
		result(w, r, what, out, err)
	})

	type shareBody struct {
		storage.Mount
		Nodes    []string `json:"nodes"`
		Password string   `json:"password"`
	}
	saveShare := func(w http.ResponseWriter, r *http.Request, name string, create bool) {
		if refuse(w) {
			return
		}
		var body shareBody
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if !create {
			body.Name = name
		}
		what := "add cluster share " + body.Name
		if !create {
			what = "change cluster share " + body.Name
		}
		err := c.saveShare(r, body.Mount, body.Nodes, body.Password, create)
		if err != nil {
			result(w, r, what, "", err)
			return
		}
		c.shares.Once()
		c.sync.Kick()
		st, _ := c.shares.Status()
		act(r, what, nil)
		writeJSON(w, http.StatusOK, map[string]any{"nodes": st[body.Name]})
	}
	api.HandleFunc("POST /api/cluster/shares", func(w http.ResponseWriter, r *http.Request) { saveShare(w, r, "", true) })
	api.HandleFunc("POST /api/cluster/shares/{name}", func(w http.ResponseWriter, r *http.Request) {
		saveShare(w, r, r.PathValue("name"), false)
	})
	api.HandleFunc("POST /api/cluster/shares/{name}/retry", func(w http.ResponseWriter, r *http.Request) {
		if refuse(w) {
			return
		}
		c.shares.Once()
		st, _ := c.shares.Status()
		writeJSON(w, http.StatusOK, map[string]any{"nodes": st[r.PathValue("name")]})
	})
	api.HandleFunc("DELETE /api/cluster/shares/{name}", func(w http.ResponseWriter, r *http.Request) {
		if refuse(w) {
			return
		}
		name := r.PathValue("name")
		_, err := cluster.Update(func(s *cluster.State) error {
			i := slices.IndexFunc(s.Shares, func(sh cluster.Share) bool { return sh.Name == name })
			if i < 0 {
				return errors.New("no such cluster share")
			}
			s.Shares = slices.Delete(s.Shares, i, i+1)
			return nil
		})
		if err == nil {
			c.shares.Once()
			c.sync.Kick()
		}
		result(w, r, "remove cluster share "+name, "", err)
	})

	api.HandleFunc("POST /api/cluster/switchover", func(w http.ResponseWriter, r *http.Request) {
		if refuse(w) {
			return
		}
		var body struct{ To string }
		if err := readJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		out, err := c.switchover(body.To)
		result(w, r, "move the virtual IP to "+c.name(body.To), out, err)
	})
	return c
}

// setVIP works out each member's half and applies it: the other members first, then this
// node. Nodes that aren't members anymore turn theirs off.
func (c *clusterMain) setVIP(r *http.Request, enabled bool, address string, prefix int, ids []string, failback bool) (string, error) {
	old := cluster.Load().VIP
	off := func(id string) error {
		if id == cluster.LocalID {
			return vip.Apply(vip.Config{})
		}
		return c.nodes.JSON(userOf(r), id, "POST", "/settings/vip", vip.Config{}, nil, 30*time.Second)
	}
	if !enabled {
		var errs []string
		for _, id := range slices.Backward(old.MemberIDs()) {
			if id != cluster.LocalID {
				if _, ok := c.nodes.store.Get(id); !ok {
					continue // the node was removed; nothing to turn off there
				}
			}
			if err := off(id); err != nil {
				if id == cluster.LocalID {
					errs = append(errs, c.name(id)+": "+err.Error())
				} else {
					// A member that's off gets it turned off when it answers again (vipSync).
					log.Printf("virtual IP: turning it off on %s: %v", c.name(id), err)
				}
			}
		}
		if !slices.Contains(old.MemberIDs(), cluster.LocalID) && vip.Load().Enabled {
			if err := vip.Apply(vip.Config{}); err != nil {
				errs = append(errs, c.name(cluster.LocalID)+": "+err.Error())
			}
		}
		if _, err := cluster.Update(func(s *cluster.State) error {
			s.VIP.Enabled = false
			s.VIP.Members = slices.DeleteFunc(s.VIP.Members, func(m cluster.Member) bool {
				if m.NodeID == cluster.LocalID {
					return false
				}
				_, ok := c.nodes.store.Get(m.NodeID)
				return !ok
			})
			s.VIP.Members = cluster.Priorities(s.VIP.Members)
			return nil
		}); err != nil {
			return "", err
		}
		c.sync.Kick()
		return "", errList(errs)
	}
	if len(ids) < 2 {
		return "", errors.New("pick at least two member nodes")
	}
	for i, id := range ids {
		if slices.Contains(ids[:i], id) {
			return "", errors.New("each node can be a member once")
		}
	}
	if ip := net.ParseIP(address).To4(); ip == nil {
		return "", errors.New("the virtual IP must be an IPv4 address, like 192.168.1.50")
	}
	draft := cluster.VIPConfig{Enabled: true, Address: address, Prefix: prefix, Failback: failback, RouterID: old.RouterID, Password: old.Password}
	if draft.Password == "" || draft.RouterID == 0 {
		draft.Password, draft.RouterID = vip.NewSecret()
	}
	for _, id := range ids {
		draft.Members = append(draft.Members, cluster.Member{NodeID: id})
	}
	draft.Members = cluster.Priorities(draft.Members)
	ips, ports := map[string]string{}, map[string]int{}
	for _, id := range ids {
		ip, port, err := c.nodeAddr(id, draft)
		if err != nil {
			return "", err
		}
		if ip == address {
			return "", fmt.Errorf("%s is %s's own address; pick a free one", address, c.name(id))
		}
		ips[id], ports[id] = ip, port
	}
	cfgs := map[string]vip.Config{}
	for _, m := range draft.Members {
		var peers []string
		for _, id := range ids {
			if id != m.NodeID {
				peers = append(peers, ips[id])
			}
		}
		role := vip.RoleStandby
		if m.NodeID == cluster.LocalID {
			role = vip.RoleMain
		}
		cfg := vip.Config{Enabled: true, Address: address, Prefix: prefix, Role: role, Priority: m.Priority, Peers: peers,
			Nopreempt: !failback, RouterID: draft.RouterID, Password: draft.Password, Port: ports[m.NodeID], Self: m.NodeID}
		if err := vip.Validate(cfg); err != nil {
			return "", fmt.Errorf("%s: %w", c.name(m.NodeID), err)
		}
		cfgs[m.NodeID] = cfg
	}
	if _, err := cluster.Update(func(s *cluster.State) error { s.VIP = draft; return nil }); err != nil {
		return "", err
	}
	// The members first (they need the main node's state before they can stand in), this
	// node last; then nodes that left let go.
	var errs []string
	for _, id := range ids {
		if id == cluster.LocalID {
			continue
		}
		if err := c.nodes.JSON(userOf(r), id, "POST", "/settings/vip", cfgs[id], nil, 60*time.Second); err != nil {
			errs = append(errs, c.name(id)+": "+err.Error())
		}
	}
	if cfg, ok := cfgs[cluster.LocalID]; ok {
		if err := vip.Apply(cfg); err != nil {
			errs = append(errs, c.name(cluster.LocalID)+": "+err.Error())
		}
	}
	for _, id := range old.MemberIDs() {
		if slices.Contains(ids, id) {
			continue
		}
		if id != cluster.LocalID {
			if _, ok := c.nodes.store.Get(id); !ok {
				continue
			}
		}
		if err := off(id); err != nil {
			log.Printf("virtual IP: turning it off on %s: %v", c.name(id), err)
		}
	}
	if !slices.Contains(ids, cluster.LocalID) && vip.Load().Enabled {
		vip.Apply(vip.Config{})
	}
	// The main node's certificate must name the virtual IP: members show it there.
	_, changed, err := tlsutil.EnsureIPs(filepath.Join(config.StateDir, "tls"), []string{address})
	if err != nil {
		errs = append(errs, "certificate: "+err.Error())
	}
	for id, err := range c.sync.push() {
		if err != nil {
			log.Printf("virtual IP: copying to %s: %v", c.name(id), err)
		}
	}
	out := ""
	if changed && !c.local.Dev {
		out = "restart"
		restartSelf()
	}
	return out, errList(errs)
}

// saveShare checks a cluster share, tests it on one node it goes on, and keeps it.
func (c *clusterMain) saveShare(r *http.Request, m storage.Mount, targets []string, password string, create bool) error {
	m.Cluster = true
	clean, err := storage.Normalize(m)
	if err != nil {
		return err
	}
	all := c.nodes.List()
	ids := make([]string, len(all))
	for i, n := range all {
		ids[i] = n.ID
	}
	for _, id := range targets {
		if !slices.Contains(ids, id) {
			return fmt.Errorf("node %s isn't paired", id)
		}
	}
	old, exists := cluster.Load().Share(clean.Name)
	if create && exists {
		return fmt.Errorf("there's already a cluster share named %s", clean.Name)
	}
	if !create && !exists {
		return errors.New("no such cluster share")
	}
	pw := password
	if pw == "" && exists {
		pw = old.Password
	}
	if clean.Type == "smb" && !clean.Guest && pw == "" {
		return errors.New("enter the password")
	}
	sh := cluster.Share{Mount: clean, Nodes: targets, Password: pw}
	if sh.Type != "smb" || sh.Guest {
		sh.Password = ""
	}
	if sh.Nodes == nil {
		sh.Nodes = []string{}
	}
	if exists {
		sh.PassGen = old.PassGen
		if password != "" && password != old.Password {
			sh.PassGen++
		}
	}
	// Test it on the first node it goes on before anything is kept.
	if t := sh.Targets(ids); len(t) > 0 {
		var out struct{ Output string }
		if err := c.nodes.JSON(userOf(r), t[0], "POST", "/storage/test-mount", mountBody{Mount: clean, Password: pw}, &out, time.Minute); err != nil {
			return fmt.Errorf("testing it on %s: %w", c.name(t[0]), err)
		}
	}
	_, err = cluster.Update(func(s *cluster.State) error {
		i := slices.IndexFunc(s.Shares, func(x cluster.Share) bool { return x.Name == sh.Name })
		if i < 0 {
			s.Shares = append(s.Shares, sh)
		} else {
			s.Shares[i] = sh
		}
		return nil
	})
	return err
}

// switchover moves the virtual IP to one member on purpose: every member but the target
// gives the address up so only it can take it, and then they all compete for it again
// (with no automatic failback, it stays on the target).
func (c *clusterMain) switchover(to string) (string, error) {
	if !c.switchMu.TryLock() {
		return "", errors.New("a switchover is running already")
	}
	defer c.switchMu.Unlock()
	st := cluster.Load()
	if !st.VIP.Enabled || !st.IsMember(to) {
		return "", errors.New("pick a member of the virtual IP")
	}
	members, holder := c.members(st)
	for _, m := range members {
		if m.NodeID == to && (!m.Online || m.VIP == nil || !m.VIP.Active) {
			return "", fmt.Errorf("%s isn't ready to take it (offline, or keepalived isn't running there)", m.Name)
		}
	}
	if holder == to {
		return c.name(to) + " holds it already.", nil
	}
	release := func(on bool) {
		for _, m := range members {
			if m.NodeID == to && on {
				continue
			}
			if err := c.nodes.JSON("", m.NodeID, "POST", "/cluster/release", map[string]bool{"on": on}, nil, 15*time.Second); err != nil && m.Online {
				log.Printf("cluster: release %v on %s: %v", on, m.Name, err)
			}
		}
	}
	release(true)
	defer release(false)
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		var vs vip.Status
		if err := c.nodes.JSON("", to, "GET", "/settings/vip", nil, &vs, 5*time.Second); err == nil && vs.Holds {
			return c.name(to) + " holds the virtual IP now.", nil
		}
		time.Sleep(2 * time.Second)
	}
	return "", fmt.Errorf("%s didn't take the virtual IP within a minute; it stays where it was", c.name(to))
}

// exportClusterShares is the cluster shares, with their passwords, for an export.
func exportClusterShares() (json.RawMessage, []string) {
	st := cluster.Load()
	if len(st.Shares) == 0 {
		return nil, nil
	}
	b, _ := json.Marshal(st.Shares)
	names := make([]string, len(st.Shares))
	for i, sh := range st.Shares {
		names[i] = sh.Name
	}
	return b, names
}

// importShares puts the cluster shares from an export back (replacing ones with the same
// name) and mounts them on their nodes.
func (c *clusterMain) importShares(raw json.RawMessage) (string, error) {
	var list []cluster.Share
	if err := json.Unmarshal(raw, &list); err != nil {
		return "", fmt.Errorf("reading them: %w", err)
	}
	var names []string
	_, err := cluster.Update(func(s *cluster.State) error {
		for _, sh := range list {
			if sh.Nodes == nil {
				sh.Nodes = []string{}
			}
			sh.Cluster = true
			names = append(names, sh.Name)
			if i := slices.IndexFunc(s.Shares, func(x cluster.Share) bool { return x.Name == sh.Name }); i >= 0 {
				sh.PassGen = s.Shares[i].PassGen + 1
				s.Shares[i] = sh
			} else {
				s.Shares = append(s.Shares, sh)
			}
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	c.Kick()
	return fmt.Sprintf("cluster shares %s restored; they're mounted on their nodes in the background (Settings → Cluster → Shared storage)", strings.Join(names, ", ")), nil
}
