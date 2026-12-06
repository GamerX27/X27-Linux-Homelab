package api

import (
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/channel"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/osupdate"
)

// waitFresh blocks until the startup warm-up of a cache has landed (osAt/chAt set), so a
// test can then swap the fetch hooks without racing the warm-up goroutine.
func waitFresh(t *testing.T, l *Local) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		l.osMu.Lock()
		osAt := l.osAt
		l.osMu.Unlock()
		l.chMu.Lock()
		chAt := l.chAt
		l.chMu.Unlock()
		if !osAt.IsZero() && !chAt.IsZero() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the startup warm-up never finished")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// quietLocal is a Local whose Docker client points at a socket that isn't there, so a
// summary's Docker call fails at once whatever the machine running the tests has.
func quietLocal(t *testing.T) *Local {
	t.Helper()
	l := NewLocal("test", true, nil)
	l.docker = docker.NewAt(filepath.Join(t.TempDir(), "docker.sock"))
	return l
}

// stuckPolls fails the test with every goroutine's stack, so a failure in CI (where
// there's no way to attach) shows what the polls were waiting on.
func stuckPolls(t *testing.T, release chan struct{}, msg string) {
	t.Helper()
	buf := make([]byte, 1<<20)
	buf = buf[:runtime.Stack(buf, true)]
	close(release) // let the stuck polls finish so the test can end
	t.Fatalf("%s\n\n%s", msg, buf)
}

// A summary must answer from the caches while the slow commands behind it (rpm-ostree
// status, the channel command) run in their own time: exactly one background refresh,
// no matter how many polls arrive while it's stale.
func TestSummaryFastWhileSlowCommandsRun(t *testing.T) {
	l := quietLocal(t)
	waitFresh(t, l)
	var osCalls, chCalls atomic.Int32
	release := make(chan struct{})
	l.osFetch = func() osupdate.Status {
		osCalls.Add(1)
		<-release
		return osupdate.Status{BootID: "b", Booted: &osupdate.Deployment{Version: "42.0"}}
	}
	l.chFetch = func() channel.Status {
		chCalls.Add(1)
		<-release
		return channel.Status{Current: "stable"}
	}
	l.osMu.Lock()
	l.osAt = time.Time{}
	l.osMu.Unlock()
	l.chMu.Lock()
	l.chAt = time.Time{}
	l.chMu.Unlock()

	// The fetches block until release is closed, so a poll that waits on them never
	// finishes. The limit only has to tell "blocked" from "slow": a busy build machine
	// (the image build runs this next to other stages) can take well over half a second.
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			l.summary()
		}()
	}
	polled := make(chan struct{})
	go func() { wg.Wait(); close(polled) }()
	select {
	case <-polled:
	case <-time.After(5 * time.Second):
		stuckPolls(t, release, "20 summary polls didn't finish: they waited on the slow commands")
	}
	// The refreshes run in goroutines the polls started and may not have been scheduled
	// yet when the polls are done: wait for them, then check there's one of each.
	for deadline := time.Now().Add(5 * time.Second); osCalls.Load() < 1 || chCalls.Load() < 1; {
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if osCalls.Load() != 1 || chCalls.Load() != 1 {
		t.Fatalf("started %d os and %d channel refreshes, want one of each", osCalls.Load(), chCalls.Load())
	}

	// Let the refresh land; the next poll serves the fresh caches without another run.
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for {
		l.osMu.Lock()
		at := l.osAt
		l.osMu.Unlock()
		if !at.IsZero() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the background refresh never landed")
		}
		time.Sleep(20 * time.Millisecond)
	}
	s := l.summary()
	if s.Version != "42.0" || s.Channel != "stable" {
		t.Fatalf("summary didn't pick up the refreshed caches: %+v", s)
	}
	if osCalls.Load() != 1 || chCalls.Load() != 1 {
		t.Fatalf("the caches were fetched again: %d os, %d channel calls", osCalls.Load(), chCalls.Load())
	}
}

// A fresh look (the OS page, GET /os) runs the command and waits for it. That must not
// hold the cache's mutex while it does: with rpm-ostree blocked, summary polls would
// queue behind it and time out, flapping the node offline from the main node.
func TestSummaryFastWhileFreshLookRuns(t *testing.T) {
	l := quietLocal(t)
	waitFresh(t, l)
	release := make(chan struct{})
	l.osFetch = func() osupdate.Status {
		<-release
		return osupdate.Status{BootID: "b", Booted: &osupdate.Deployment{Version: "42.0"}}
	}
	l.osMu.Lock()
	l.osAt = time.Time{}
	l.osMu.Unlock()

	freshDone := make(chan struct{})
	go func() {
		defer close(freshDone)
		l.osStatus(true)
	}()
	// As above: a poll stuck behind the fetch never finishes, so the limit is generous.
	polled := make(chan struct{})
	go func() {
		defer close(polled)
		for i := 0; i < 5; i++ {
			l.summary()
		}
	}()
	select {
	case <-polled:
	case <-time.After(5 * time.Second):
		stuckPolls(t, release, "summary polls waited on a fresh osStatus in flight")
	}
	select {
	case <-freshDone:
		t.Fatal("the fresh look finished before its fetch was released")
	default:
	}
	close(release)
	<-freshDone
	l.osMu.Lock()
	at := l.osAt
	l.osMu.Unlock()
	if at.IsZero() {
		t.Fatal("the fresh look didn't store its result")
	}
}

// fakeDocker serves /info on a unix socket and answers the given counts.
func fakeDocker(t *testing.T, running, containers int) string {
	t.Helper()
	dir := t.TempDir()
	sock := filepath.Join(dir, "docker.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(docker.Info{ContainersRunning: running, Containers: containers})
	}))
	return sock
}

// While dockerd is busy or gone, a summary keeps the last counts that did answer.
func TestSummaryDockerCountsFallback(t *testing.T) {
	l := NewLocal("test", true, nil)
	waitFresh(t, l)
	l.docker = docker.NewAt(fakeDocker(t, 2, 3))
	s := l.summary()
	if s.Running != 2 || s.Containers != 3 {
		t.Fatalf("summary docker counts: %d/%d", s.Running, s.Containers)
	}
	l.docker = docker.NewAt(filepath.Join(t.TempDir(), "missing.sock"))
	s = l.summary()
	if s.Running != 2 || s.Containers != 3 {
		t.Fatalf("the last known counts were lost: %d/%d", s.Running, s.Containers)
	}
}
