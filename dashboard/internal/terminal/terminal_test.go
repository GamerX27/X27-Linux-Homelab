package terminal

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func server(t *testing.T) *httptest.Server {
	t.Setenv("SHELL", "/bin/sh")
	up := &websocket.Upgrader{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		Serve(w, r, up, "tester", true)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func dial(t *testing.T, srv *httptest.Server, query string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/?"+query, nil)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func send(t *testing.T, c *websocket.Conn, input string) {
	t.Helper()
	b, _ := json.Marshal(message{Type: "input", Data: input})
	if err := c.WriteMessage(websocket.TextMessage, b); err != nil {
		t.Fatal(err)
	}
}

// readUntil collects output until it contains want; it returns the binary bytes seen.
func readUntil(t *testing.T, c *websocket.Conn, want string) (string, int) {
	t.Helper()
	var out strings.Builder
	n := 0
	c.SetReadDeadline(time.Now().Add(10 * time.Second))
	for !strings.Contains(out.String(), want) {
		kind, data, err := c.ReadMessage()
		if err != nil {
			t.Fatalf("waiting for %q: %v (got %q)", want, err, out.String())
		}
		if kind == websocket.BinaryMessage {
			n += len(data)
		}
		out.Write(data)
	}
	return out.String(), n
}

func TestShellOutlivesItsConnection(t *testing.T) {
	srv := server(t)
	c := dial(t, srv, "session=testsession1&since=0")
	send(t, c, "X=kept; echo ready-$((1+1))\n")
	_, shown := readUntil(t, c, "ready-2")

	// The connection drops while a command is still running.
	send(t, c, "sleep 1; echo after-$X\n")
	time.Sleep(200 * time.Millisecond)
	_, n := readUntil(t, c, "sleep 1") // the echo of what was typed
	shown += n
	c.Close()

	time.Sleep(1500 * time.Millisecond)
	c2 := dial(t, srv, "session=testsession1&since="+itoa(shown))
	defer c2.Close()
	out, _ := readUntil(t, c2, "after-kept")
	if strings.Contains(out, "ready-2") {
		t.Errorf("the reattach replayed output the browser had already shown: %q", out)
	}
}

func TestExitEndsTheSession(t *testing.T) {
	srv := server(t)
	c := dial(t, srv, "session=testsession2&since=0")
	defer c.Close()
	send(t, c, "exit\n")
	c.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		_, _, err := c.ReadMessage()
		if err == nil {
			continue
		}
		var ce *websocket.CloseError
		if !asClose(err, &ce) || ce.Text != EndedReason {
			t.Fatalf("want a close with reason %q, got %v", EndedReason, err)
		}
		break
	}
	time.Sleep(200 * time.Millisecond)
	regMu.Lock()
	_, still := sessions[key("tester", "testsession2")]
	regMu.Unlock()
	if still {
		t.Error("an exited shell is still registered")
	}
}

func asClose(err error, ce **websocket.CloseError) bool {
	e, ok := err.(*websocket.CloseError)
	*ce = e
	return ok
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}
