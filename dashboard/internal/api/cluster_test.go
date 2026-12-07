package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/cluster"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/config"
)

// GET /cluster/local is the members' liveness check: it must answer with holds and enabled
// even when nothing is set up.
func TestClusterLocalStatus(t *testing.T) {
	l := quietLocal(t)
	s := httptest.NewServer(l.Handler())
	defer s.Close()
	resp, err := http.Get(s.URL + "/cluster/local")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
	var ls map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&ls); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"host", "enabled", "holds", "releasing", "rev"} {
		if _, ok := ls[k]; !ok {
			t.Errorf("missing %q in %v", k, ls)
		}
	}
}

// The members reach the main node's cluster API with the cluster secret: only their
// status check is allowed, anything else (the old replica routes) is a 404.
func TestClusterPeerAllowsOnlyLocalStatus(t *testing.T) {
	old := config.StateDir
	config.StateDir = t.TempDir()
	t.Cleanup(func() { config.StateDir = old })
	st, err := cluster.Update(func(s *cluster.State) error { return nil })
	if err != nil || st.Secret == "" {
		t.Fatalf("%+v %v", st, err)
	}
	local := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	peer := clusterPeer(local)
	call := func(path, token string) int {
		req := httptest.NewRequest("POST", path, nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		rec := httptest.NewRecorder()
		peer.ServeHTTP(rec, req)
		return rec.Code
	}
	if c := call("/api/v1/cluster/snapshot/in", st.Secret); c != http.StatusNotFound {
		t.Errorf("snapshot/in: status %d, want 404", c)
	}
	if c := call("/api/v1/cluster/apps/jf/push", st.Secret); c != http.StatusNotFound {
		t.Errorf("apps push: status %d, want 404", c)
	}
	if c := call("/api/v1/cluster/local", "wrong"); c != http.StatusUnauthorized {
		t.Errorf("wrong secret: status %d, want 401", c)
	}
	req := httptest.NewRequest("GET", "/api/v1/cluster/local", nil)
	req.Header.Set("Authorization", "Bearer "+st.Secret)
	rec := httptest.NewRecorder()
	peer.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("local: status %d", rec.Code)
	}
	var v map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil || v["ok"] != true {
		t.Fatalf("%v %v", v, err)
	}
}
