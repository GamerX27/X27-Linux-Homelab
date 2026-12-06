// Package terminal bridges a browser websocket to a login shell on a PTY. The shell runs
// as the person who logged in to the dashboard (runuser -l), never as root unless they
// log in as root.
//
// A shell outlives its websocket: when the connection drops (a proxy or NAT closing an
// idle connection, a laptop going to sleep, leaving the Terminal tab), the shell and what
// runs in it keep going for a while, and the browser reattaches to it with the output it
// missed. Pings keep the connection from looking idle in the first place.
package terminal

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"sync"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
)

const (
	// How long a shell with nobody attached keeps running before it's ended.
	detachedGrace = 15 * time.Minute
	// Output kept for a browser that reattaches.
	replaySize = 256 << 10
	// Pings keep proxies and NAT from closing a quiet connection; no answer within
	// pongWait means the browser is gone.
	pingEvery = 25 * time.Second
	pongWait  = 70 * time.Second
	writeWait = 10 * time.Second
	// Shells one user may have at once; the one detached longest goes first.
	maxPerUser = 8
)

// Messages from the browser: {"type":"input","data":"..."} or {"type":"resize","cols":80,"rows":24}.
// Output goes back as binary frames.
type message struct {
	Type string `json:"type"`
	Data string `json:"data"`
	Cols uint16 `json:"cols"`
	Rows uint16 `json:"rows"`
}

// EndedReason is the close reason when the shell itself has exited, so the browser
// doesn't reconnect to it.
const EndedReason = "ended"

var idRe = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

// A session is one shell on a PTY, with at most one browser attached.
type session struct {
	user string
	cmd  *exec.Cmd
	pty  *os.File

	mu       sync.Mutex
	buf      []byte // the last replaySize bytes of output
	total    int64  // bytes of output so far; buf ends here
	att      *attachment
	detached time.Time
	timer    *time.Timer
	ended    bool
}

// An attachment is one websocket connected to a session.
type attachment struct {
	conn *websocket.Conn
	wmu  sync.Mutex
	done chan struct{}
	once sync.Once
}

func (a *attachment) write(kind int, data []byte) error {
	a.wmu.Lock()
	defer a.wmu.Unlock()
	a.conn.SetWriteDeadline(time.Now().Add(writeWait))
	return a.conn.WriteMessage(kind, data)
}

func (a *attachment) close(code int, reason string) {
	a.once.Do(func() {
		a.wmu.Lock()
		a.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
		a.wmu.Unlock()
		a.conn.Close()
		close(a.done)
	})
}

var (
	regMu    sync.Mutex
	sessions = map[string]*session{} // user + "\x00" + id
)

func key(user, id string) string { return user + "\x00" + id }

// Serve upgrades the request and attaches it to the user's shell named by ?session=,
// starting one if there's none. ?since= is how many bytes of output the browser has
// already shown, so a reattach sends only what it missed.
// When dev is true the shell is the current user's own $SHELL.
func Serve(w http.ResponseWriter, r *http.Request, up *websocket.Upgrader, username string, dev bool) {
	id := r.URL.Query().Get("session")
	if !idRe.MatchString(id) {
		id = "" // an old page: a shell just for this connection, ended with it
	}
	since, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)

	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	s, fresh, err := find(username, id, dev)
	if err != nil {
		conn.WriteMessage(websocket.TextMessage, []byte("could not start a shell: "+err.Error()+"\r\n"))
		conn.Close()
		return
	}
	a := &attachment{conn: conn, done: make(chan struct{})}
	s.attach(a, since, fresh)
	go a.pings()
	s.readInput(a)
	if id == "" {
		s.end()
	} else {
		s.detach(a)
	}
}

// find returns the user's session id, or starts it.
func find(user, id string, dev bool) (*session, bool, error) {
	regMu.Lock()
	defer regMu.Unlock()
	if id != "" {
		if s := sessions[key(user, id)]; s != nil {
			return s, false, nil
		}
	}
	s, err := start(user, dev)
	if err != nil {
		return nil, false, err
	}
	if id != "" {
		evictLocked(user)
		sessions[key(user, id)] = s
		go func() { s.pump(); regMu.Lock(); delete(sessions, key(user, id)); regMu.Unlock() }()
	} else {
		go s.pump()
	}
	return s, true, nil
}

// evictLocked ends the user's longest-detached shell when they're at the limit.
func evictLocked(user string) {
	var oldest *session
	n := 0
	for _, s := range sessions {
		if s.user != user {
			continue
		}
		n++
		s.mu.Lock()
		if s.att == nil && (oldest == nil || s.detached.Before(oldest.detached)) {
			oldest = s
		}
		s.mu.Unlock()
	}
	if n >= maxPerUser && oldest != nil {
		go oldest.end()
	}
}

func start(user string, dev bool) (*session, error) {
	var cmd *exec.Cmd
	if dev {
		sh := os.Getenv("SHELL")
		if sh == "" {
			sh = "/bin/sh"
		}
		cmd = exec.Command(sh, "-l")
	} else {
		cmd = exec.Command("runuser", "-l", user)
	}
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: 80, Rows: 24})
	if err != nil {
		return nil, err
	}
	log.Printf("terminal opened for %s", user)
	return &session{user: user, cmd: cmd, pty: f}, nil
}

// pump copies the shell's output to the replay buffer and the attached browser until the
// shell exits.
func (s *session) pump() {
	buf := make([]byte, 32*1024)
	for {
		n, err := s.pty.Read(buf)
		if n > 0 {
			s.mu.Lock()
			s.buf = append(s.buf, buf[:n]...)
			if over := len(s.buf) - replaySize; over > 0 {
				s.buf = append(s.buf[:0], s.buf[over:]...)
			}
			s.total += int64(n)
			a := s.att
			s.mu.Unlock()
			if a != nil && a.write(websocket.BinaryMessage, buf[:n]) != nil {
				a.close(websocket.CloseGoingAway, "")
			}
		}
		if err != nil {
			break
		}
	}
	s.mu.Lock()
	s.ended = true
	a := s.att
	if s.timer != nil {
		s.timer.Stop()
	}
	s.mu.Unlock()
	if a != nil {
		a.write(websocket.TextMessage, []byte("\r\n[session ended]\r\n"))
		a.close(websocket.CloseNormalClosure, EndedReason)
	}
	s.pty.Close()
	s.cmd.Wait()
	log.Printf("terminal closed for %s", s.user)
}

// attach makes a the session's browser, replacing any other (a second tab takes it over),
// and sends the output the browser hasn't seen.
func (s *session) attach(a *attachment, since int64, fresh bool) {
	s.mu.Lock()
	old := s.att
	s.att = a
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	start := s.total - int64(len(s.buf))
	var replay []byte
	switch {
	case fresh:
	case since >= start && since <= s.total:
		replay = append(replay, s.buf[since-start:]...)
	default:
		// The browser's screen doesn't line up with what's kept: clear it and send it all.
		replay = append([]byte("\x1bc"), s.buf...)
	}
	ended := s.ended
	// Hold the connection's write lock until the replay is out, so output the shell writes
	// meanwhile (pump) comes after it, not before.
	a.wmu.Lock()
	s.mu.Unlock()
	if len(replay) > 0 {
		a.conn.SetWriteDeadline(time.Now().Add(writeWait))
		a.conn.WriteMessage(websocket.BinaryMessage, replay)
	}
	a.wmu.Unlock()
	if old != nil {
		old.close(4001, "taken over")
	}
	if ended {
		a.close(websocket.CloseNormalClosure, EndedReason)
	}
}

// detach leaves the shell running without a browser; it ends after detachedGrace unless
// one attaches again.
func (s *session) detach(a *attachment) {
	a.close(websocket.CloseNormalClosure, "")
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.att != a || s.ended {
		return
	}
	s.att = nil
	s.detached = time.Now()
	s.timer = time.AfterFunc(detachedGrace, func() {
		s.mu.Lock()
		idle := s.att == nil
		s.mu.Unlock()
		if idle {
			s.end()
		}
	})
}

// end stops the shell.
func (s *session) end() {
	s.cmd.Process.Kill()
	s.pty.Close()
}

// readInput feeds the browser's keys and resizes to the shell until the connection ends.
func (s *session) readInput(a *attachment) {
	conn := a.conn
	conn.SetReadDeadline(time.Now().Add(pongWait))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(pongWait)) })
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		conn.SetReadDeadline(time.Now().Add(pongWait))
		var m message
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		switch m.Type {
		case "input":
			s.pty.Write([]byte(m.Data))
		case "resize":
			if m.Cols > 0 && m.Rows > 0 {
				pty.Setsize(s.pty, &pty.Winsize{Cols: m.Cols, Rows: m.Rows})
			}
		}
	}
}

// pings keeps the connection busy while the shell is quiet.
func (a *attachment) pings() {
	t := time.NewTicker(pingEvery)
	defer t.Stop()
	for {
		select {
		case <-a.done:
			return
		case <-t.C:
			a.wmu.Lock()
			err := a.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeWait))
			a.wmu.Unlock()
			if err != nil {
				a.close(websocket.CloseGoingAway, "")
				return
			}
		}
	}
}
