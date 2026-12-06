package api

import (
	"crypto/tls"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/config"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/nodes"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/tlsutil"
)

// A stub node whose /summary the test controls: "slow" answers after sleeping past the
// fetch timeout, "slowonce" only the first call, "unauth" refuses, and the rest answer
// with the given version.
type stubNode struct {
	mu    sync.Mutex
	mode  string
	calls atomic.Int32
}

func (s *stubNode) set(mode string) {
	s.mu.Lock()
	s.mode = mode
	s.mu.Unlock()
}

func (s *stubNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	mode := s.mode
	s.mu.Unlock()
	s.calls.Add(1)
	switch mode {
	case "slowonce":
		s.mu.Lock()
		s.mode = "ok"
		s.mu.Unlock()
		if s.calls.Load() == 1 {
			time.Sleep(time.Second)
		}
	case "slow":
		time.Sleep(time.Second)
	case "unauth":
		w.WriteHeader(http.StatusUnauthorized)
		w.Write([]byte(`{"error":"unauthorized"}`))
		return
	}
	w.Write([]byte(`{"version":"1.0","containers":2,"running":2}`))
}

// fetch() rides out a node that is slow once (a retry gets it), keeps it online on the
// last good summary while it stays slow, gives up after the grace period, and fails at
// once on an HTTP answer like 401.
func TestSummaryCache(t *testing.T) {
	config.StateDir = t.TempDir()
	cert, err := tlsutil.Ensure(filepath.Join(config.StateDir, "tls"))
	if err != nil {
		t.Fatal(err)
	}
	stub := &stubNode{mode: "slowonce"}
	node := httptest.NewUnstartedServer(stub)
	node.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	node.StartTLS()
	defer node.Close()

	store, err := nodes.Open()
	if err != nil {
		t.Fatal(err)
	}
	n := nodes.Node{ID: "n1", Name: "n1", Address: strings.TrimPrefix(node.URL, "https://"),
		Token: "t", Fingerprint: tlsutil.Fingerprint(cert)}
	c := &summaryCache{timeout: 150 * time.Millisecond, grace: 400 * time.Millisecond, last: map[string]summaryLastGood{}}

	// Slow once: the retry gets it, so the node is online and not stale.
	s1, stale, err := c.fetch(store, n)
	if err != nil || stale || s1.Version != "1.0" {
		t.Fatalf("first fetch: %v stale=%v s=%+v", err, stale, s1)
	}
	if got := stub.calls.Load(); got != 2 {
		t.Fatalf("%d calls, want 2 (one timed out, the retry got it)", got)
	}

	// Slow for a while: the last good summary keeps it online, marked stale.
	stub.set("slow")
	s2, stale, err := c.fetch(store, n)
	if err != nil || !stale || s2.Version != "1.0" {
		t.Fatalf("second fetch: %v stale=%v s=%+v", err, stale, s2)
	}

	// Past the grace period: it's really offline, with a friendly timeout message.
	// Both attempts time out quickly: the stub sleeps far longer than the budget, so
	// the fetch must come back well within it.
	time.Sleep(500 * time.Millisecond)
	before := stub.calls.Load()
	start := time.Now()
	_, stale, err = c.fetch(store, n)
	if d := time.Since(start); d > c.timeout+2*time.Second {
		t.Fatalf("a down node held up the fetch for %v", d)
	}
	if stub.calls.Load() > before+2 {
		t.Fatalf("more than the two budgeted attempts: %d calls", stub.calls.Load()-before)
	}
	if err == nil || stale {
		t.Fatalf("past the grace period it should be offline, got stale=%v err=%v", stale, err)
	}
	msg, detail := summaryErr(n.Name, err)
	if !strings.Contains(msg, "didn't answer in time") || !strings.Contains(detail, "context deadline exceeded") {
		t.Fatalf("unfriendly error %q (detail %q)", msg, detail)
	}

	// A 401 is the node speaking: no retry, and the error surfaces as it is.
	stub.set("unauth")
	calls401 := stub.calls.Load()
	start401 := time.Now()
	_, stale, err = c.fetch(store, n)
	if err == nil || stale || err.Error() != "unauthorized" {
		t.Fatalf("401: %v stale=%v", err, stale)
	}
	if stub.calls.Load() != calls401+1 {
		t.Fatalf("401 was retried: %d calls", stub.calls.Load()-calls401)
	}
	if d := time.Since(start401); d > c.timeout {
		t.Fatalf("401 took %v", d)
	}
	if _, detail := summaryErr(n.Name, errors.New("certificate is valid for x, not y")); detail != "" {
		t.Fatalf("a non-timeout error was reworded: %q", detail)
	}
}
