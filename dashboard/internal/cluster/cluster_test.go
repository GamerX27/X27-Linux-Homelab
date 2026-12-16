package cluster

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/config"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/storage"
)

func tempState(t *testing.T) {
	t.Helper()
	old := config.StateDir
	config.StateDir = t.TempDir()
	mu.Lock()
	cached = nil
	mu.Unlock()
	t.Cleanup(func() {
		config.StateDir = old
		mu.Lock()
		cached = nil
		mu.Unlock()
	})
}

func TestStateUpdateAndCopies(t *testing.T) {
	tempState(t)
	if s := Load(); s.Rev != 0 || len(s.Shares) != 0 {
		t.Fatalf("%+v", s)
	}
	s, err := Update(func(s *State) error {
		s.VIP = VIPConfig{Enabled: true, Address: "10.0.0.5", Prefix: 24, Password: "vrrp", Members: Priorities([]Member{{NodeID: LocalID}, {NodeID: "a"}, {NodeID: "b"}})}
		s.Shares = append(s.Shares, Share{Mount: storage.Mount{Name: "media", Type: "smb"}, Password: "hunter2"})
		return nil
	})
	if err != nil || s.Rev != 1 || s.Secret == "" {
		t.Fatalf("%+v %v", s, err)
	}
	if p := s.VIP.Members; p[0].Priority != 150 || p[1].Priority != 140 || p[2].Priority != 130 {
		t.Fatalf("priorities %+v", p)
	}
	if _, err := Update(func(s *State) error { s.VIP.Address = "x"; return errors.New("no") }); err == nil || Load().VIP.Address != "10.0.0.5" {
		t.Fatal("a failed update was kept")
	}
	m := Load().ForMembers()
	if m.VIP.Password != "" || m.Shares[0].Password != "" || !m.Shares[0].HasPassword || m.Secret == "" {
		t.Fatalf("member copy %+v", m)
	}
	if p := Load().Public(); p.Secret != "" {
		t.Fatal("the browser saw the secret")
	}
	// A member stores the copy it gets.
	b, _ := json.Marshal(m)
	if err := Receive(b); err != nil || Load().Shares[0].Password != "" {
		t.Fatal("receive")
	}
}

func TestRemoveNode(t *testing.T) {
	tempState(t)
	Update(func(s *State) error {
		s.VIP = VIPConfig{Enabled: true, Address: "10.0.0.5", Prefix: 24, Password: "vrrp",
			Members: Priorities([]Member{{NodeID: LocalID}, {NodeID: "a"}, {NodeID: "b"}})}
		s.Shares = []Share{
			{Mount: storage.Mount{Name: "every", Type: "nfs"}},
			{Mount: storage.Mount{Name: "some", Type: "nfs"}, Nodes: []string{"a", "b"}},
			{Mount: storage.Mount{Name: "only", Type: "nfs"}, Nodes: []string{"a"}},
		}
		return nil
	})
	s, err := RemoveNode("a")
	if err != nil {
		t.Fatal(err)
	}
	if !s.VIP.Enabled || len(s.VIP.Members) != 2 || s.VIP.Members[0].NodeID != LocalID || s.VIP.Members[1].NodeID != "b" || s.VIP.Members[1].Priority != 140 {
		t.Fatalf("vip after removing a: %+v", s.VIP)
	}
	if len(s.Shares) != 2 || s.Shares[0].Name != "every" || len(s.Shares[0].Nodes) != 0 || len(s.Shares[1].Nodes) != 1 || s.Shares[1].Nodes[0] != "b" {
		t.Fatalf("shares after removing a: %+v", s.Shares)
	}
	// One member left: the virtual IP can't run anymore and is turned off.
	s, err = RemoveNode("b")
	if err != nil {
		t.Fatal(err)
	}
	if s.VIP.Enabled || len(s.VIP.Members) != 1 || s.VIP.Members[0].NodeID != LocalID {
		t.Fatalf("vip after removing b: %+v", s.VIP)
	}
}

func TestSelf(t *testing.T) {
	for _, c := range []struct{ self, id, want string }{
		{LocalID, "a", "a"}, {"", LocalID, LocalID}, {"a", "a", LocalID}, {"a", LocalID, MainPeer}, {"a", "b", "b"},
	} {
		if got := Self(c.self, c.id); got != c.want {
			t.Errorf("Self(%q, %q) = %q, want %q", c.self, c.id, got, c.want)
		}
	}
}

// An old cluster.json with "apps" (high-availability apps, removed) still loads; the
// field is unknown now and dropped on the next save.
func TestOldAppsFieldLoadsAndIsDropped(t *testing.T) {
	tempState(t)
	old := `{"vip":{"enabled":true,"address":"10.0.0.5","prefix":24,"members":[{"nodeId":"local","priority":150}]},"apps":[{"name":"jellyfin","owner":"me","data":"shared","created":1}],"rev":3}`
	if err := os.WriteFile(path(), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	if s := Load(); s.Rev != 3 || s.VIP.Address != "10.0.0.5" {
		t.Fatalf("%+v", s)
	}
	if _, err := Update(func(s *State) error { return nil }); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(path())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "apps") || strings.Contains(string(b), "jellyfin") {
		t.Fatalf("the old apps were kept: %s", b)
	}
	if s := Load(); s.Rev != 4 {
		t.Fatalf("rev %d", s.Rev)
	}
}

// fakeNodes keeps each node's mounts in memory, like storage's fake mode does for one.
type fakeNodes struct {
	mu     sync.Mutex
	list   []NodeInfo
	mounts map[string]map[string]storage.Mount
	down   map[string]bool
	calls  []string
}

func (f *fakeNodes) List() []NodeInfo { return f.list }

func (f *fakeNodes) JSON(user, id, method, path string, body, out any, timeout time.Duration) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down[id] {
		return errors.New("unreachable")
	}
	ms := f.mounts[id]
	if method == "GET" {
		var list []storage.Mount
		for _, m := range ms {
			list = append(list, m)
		}
		b, _ := json.Marshal(map[string]any{"mounts": list})
		return json.Unmarshal(b, out)
	}
	f.calls = append(f.calls, id+" "+path)
	switch {
	case strings.HasSuffix(path, "/remove"):
		delete(ms, strings.TrimSuffix(strings.TrimPrefix(path, "/storage/mounts/"), "/remove"))
	default:
		mb := body.(mountBody)
		if mb.Server == "fail.example" {
			return fmt.Errorf("mount error(112): Host is down")
		}
		mb.Mount.State = "mounted"
		mb.Mount.HasPassword = mb.Password != ""
		ms[mb.Name] = mb.Mount
	}
	return nil
}

func TestSharesReconcile(t *testing.T) {
	tempState(t)
	f := &fakeNodes{list: []NodeInfo{{LocalID, "tower"}, {"a", "nas"}, {"b", "mini"}},
		mounts: map[string]map[string]storage.Mount{LocalID: {}, "a": {}, "b": {"own": {Name: "own", Type: "nfs", State: "mounted"}}},
		down:   map[string]bool{}}
	r := NewShares(f)
	media := Share{Mount: storage.Mount{Name: "media", Type: "nfs", Server: "10.0.0.9", Path: "/export/media", DockerWaits: true}}
	Update(func(s *State) error { s.Shares = []Share{media}; return nil })
	r.Once()
	for _, id := range []string{LocalID, "a", "b"} {
		if m, ok := f.mounts[id]["media"]; !ok || !m.Cluster || !m.DockerWaits {
			t.Fatalf("media on %s: %+v", id, f.mounts[id])
		}
	}
	st, _ := r.Status()
	if len(st["media"]) != 3 || st["media"][1].State != "mounted" || st["media"][1].Name != "nas" {
		t.Fatalf("status %+v", st)
	}

	// Nothing changed: no calls. Then only two nodes, and read-only.
	f.calls = nil
	r.Once()
	if len(f.calls) != 0 {
		t.Fatalf("needless calls %v", f.calls)
	}
	Update(func(s *State) error {
		s.Shares[0].Nodes = []string{LocalID, "a"}
		s.Shares[0].ReadOnly = true
		return nil
	})
	r.Once()
	if _, ok := f.mounts["b"]["media"]; ok {
		t.Fatal("not removed from the node no longer targeted")
	}
	if _, ok := f.mounts["b"]["own"]; !ok {
		t.Fatal("removed a node's own share")
	}
	if !f.mounts["a"]["media"].ReadOnly {
		t.Fatal("change not applied")
	}

	// A node that's off, a share that fails, and a name clash with a node's own share.
	f.down["a"] = true
	Update(func(s *State) error {
		s.Shares = append(s.Shares, Share{Mount: storage.Mount{Name: "bad", Type: "nfs", Server: "fail.example", Path: "/x"}},
			Share{Mount: storage.Mount{Name: "own", Type: "nfs", Server: "10.0.0.9", Path: "/own"}, Nodes: []string{"b"}})
		return nil
	})
	r.Once()
	st, _ = r.Status()
	byNode := func(share, node string) NodeShare {
		for _, ns := range st[share] {
			if ns.Node == node {
				return ns
			}
		}
		return NodeShare{}
	}
	if ns := byNode("media", "a"); ns.State != "offline" {
		t.Errorf("offline node: %+v", ns)
	}
	if ns := byNode("bad", LocalID); ns.State != "failed" || !strings.Contains(ns.Error, "Host is down") {
		t.Errorf("failing share: %+v", ns)
	}
	if ns := byNode("own", "b"); ns.State != "failed" || !strings.Contains(ns.Error, "of its own") {
		t.Errorf("clash: %+v", ns)
	}
	// The timed check doesn't try a failed share again right away; Once (a change) does.
	f.calls = nil
	r.run1(false)
	for _, c := range f.calls {
		if strings.Contains(c, "bad") || c == LocalID+" /storage/mounts" {
			t.Errorf("retried a failed share too soon: %v", f.calls)
		}
	}
	if st, _ := r.Status(); !strings.Contains(st["bad"][0].Error, "Host is down") {
		t.Errorf("lost the error: %+v", st["bad"])
	}
	f.calls = nil
	r.Once()
	if len(f.calls) == 0 {
		t.Error("Once didn't try again")
	}

	// Removing the share from the cluster removes it from every node.
	f.down["a"] = false
	Update(func(s *State) error { s.Shares = nil; return nil })
	r.Once()
	for _, id := range []string{LocalID, "a"} {
		if _, ok := f.mounts[id]["media"]; ok {
			t.Errorf("media still on %s", id)
		}
	}
}
