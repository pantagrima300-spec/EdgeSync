package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"edgesync/server/internal/protocol"
)

// ---- helpers ---------------------------------------------------------------------

func testConfig(mut func(*Config)) Config {
	cfg := DefaultConfig()
	cfg.AllowedOrigins = []string{"allowed.example"}
	cfg.CloseTimeout = 500 * time.Millisecond
	cfg.ShutdownTimeout = 5 * time.Second
	if mut != nil {
		mut(&cfg)
	}
	return cfg
}

func quietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func newTestServer(t *testing.T, mut func(*Config)) (*Server, *httptest.Server) {
	t.Helper()
	s, err := New(testConfig(mut), quietLogger())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Hub().Shutdown(ctx)
		ts.Close()
	})
	return s, ts
}

func wsURL(ts *httptest.Server, path string) string {
	return "ws" + strings.TrimPrefix(ts.URL, "http") + path
}

func dial(t *testing.T, ts *httptest.Server, path, origin string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	opts := &websocket.DialOptions{}
	if origin != "" {
		opts.HTTPHeader = http.Header{"Origin": {origin}}
	}
	c, resp, err := websocket.Dial(ctx, wsURL(ts, path), opts)
	if c != nil {
		c.SetReadLimit(8 << 20)
		t.Cleanup(func() { _ = c.CloseNow() })
	}
	return c, resp, err
}

func mustDial(t *testing.T, ts *httptest.Server, path string) *websocket.Conn {
	t.Helper()
	c, _, err := dial(t, ts, path, "")
	if err != nil {
		t.Fatalf("dial %s: %v", path, err)
	}
	return c
}

func readFrame(t *testing.T, c *websocket.Conn) protocol.Frame {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	typ, b, err := c.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if typ != websocket.MessageBinary {
		t.Fatalf("server sent a non-binary message (type %v)", typ)
	}
	f, err := protocol.Parse(b)
	if err != nil {
		t.Fatalf("server sent an unparseable frame: %v", err)
	}
	return f
}

// preamble consumes the two frames every join of an empty room starts with.
func preamble(t *testing.T, c *websocket.Conn) {
	t.Helper()
	if f := readFrame(t, c); f.Sync != protocol.SyncStep2 {
		t.Fatalf("first frame = %+v, want Step2", f)
	}
	if f := readFrame(t, c); f.Sync != protocol.SyncStep1 {
		t.Fatalf("second frame = %+v, want Step1", f)
	}
}

func writeBinary(t *testing.T, c *websocket.Conn, b []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageBinary, b); err != nil {
		t.Fatalf("write: %v", err)
	}
}

// closeStatusAfter reads until the connection fails and returns the close code received.
func closeStatusAfter(t *testing.T, c *websocket.Conn) websocket.StatusCode {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	for {
		if _, _, err := c.Read(ctx); err != nil {
			return websocket.CloseStatus(err)
		}
	}
}

func waitPeers(t *testing.T, s *Server, want int64) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if s.Hub().Stats().Peers == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d peers, have %d", want, s.Hub().Stats().Peers)
}

func settledGoroutines() int {
	for i := 0; i < 20; i++ {
		runtime.GC()
		time.Sleep(10 * time.Millisecond)
	}
	return runtime.NumGoroutine()
}

func expectGoroutinesAtMost(t *testing.T, baseline int) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if tr, ok := http.DefaultTransport.(*http.Transport); ok {
			tr.CloseIdleConnections()
		}
		if runtime.NumGoroutine() <= baseline {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	buf := make([]byte, 1<<16)
	n := runtime.Stack(buf, true)
	t.Fatalf("goroutine leak: %d running, baseline %d\n%s", runtime.NumGoroutine(), baseline, buf[:n])
}

// ---- tests -----------------------------------------------------------------------

func TestTwoClientsExchangeFramesThroughTheRealStack(t *testing.T) {
	_, ts := newTestServer(t, nil)
	a, b := mustDial(t, ts, "/ws/room1"), mustDial(t, ts, "/ws/room1")
	preamble(t, a)
	preamble(t, b)

	writeBinary(t, a, protocol.NewSync(protocol.SyncUpdate, []byte{1, 2, 3}).Encode())
	f := readFrame(t, b)
	if f.Type != protocol.TypeSync || f.Sync != protocol.SyncUpdate || string(f.Payload) != "\x01\x02\x03" {
		t.Fatalf("b received %+v", f)
	}

	// A different workspace never sees it.
	other := mustDial(t, ts, "/ws/room2")
	preamble(t, other) // empty: nothing leaked across rooms
}

func TestWorkspaceIDValidationHappensBeforeUpgrade(t *testing.T) {
	_, ts := newTestServer(t, nil)
	for _, path := range []string{"/ws/has.dot", "/ws/" + strings.Repeat("a", 65), "/ws/semi;colon"} {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", path, resp.StatusCode)
		}
	}
	// A valid id without an upgrade request is refused by the WebSocket handshake.
	resp, err := http.Get(ts.URL + "/ws/valid-id_1")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode < 400 {
		t.Errorf("plain GET on a ws route returned %d", resp.StatusCode)
	}
}

func TestOriginPolicy(t *testing.T) {
	_, ts := newTestServer(t, nil)

	_, resp, err := dial(t, ts, "/ws/r", "http://evil.example")
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign origin: err=%v resp=%v, want 403", err, resp)
	}
	if c, _, err := dial(t, ts, "/ws/r", "http://allowed.example"); err != nil {
		t.Fatalf("allowed origin refused: %v", err)
	} else {
		preamble(t, c)
	}
	// No Origin header: not a browser, so no CSRF risk; allowed (until M4 adds auth).
	if c, _, err := dial(t, ts, "/ws/r", ""); err != nil {
		t.Fatalf("origin-less client refused: %v", err)
	} else {
		preamble(t, c)
	}
}

func TestTextFrameIsRejectedWith1003(t *testing.T) {
	_, ts := newTestServer(t, nil)
	c := mustDial(t, ts, "/ws/r")
	preamble(t, c)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	if got := closeStatusAfter(t, c); got != websocket.StatusUnsupportedData {
		t.Fatalf("close status = %d, want 1003", got)
	}
}

func TestReadLimitIsHonouredAndNotTheLibraryDefault(t *testing.T) {
	// Over the configured limit: closed with 1009.
	_, small := newTestServer(t, func(c *Config) { c.Hub.MaxFrameBytes = 64 << 10 })
	c := mustDial(t, small, "/ws/r")
	preamble(t, c)
	writeBinary(t, c, protocol.NewSync(protocol.SyncUpdate, make([]byte, 100<<10)).Encode())
	if got := closeStatusAfter(t, c); got != websocket.StatusMessageTooBig {
		t.Fatalf("close status = %d, want 1009", got)
	}

	// 100 KB is far above coder/websocket's 32 KiB default; the default config must pass it.
	_, big := newTestServer(t, nil)
	a, b := mustDial(t, big, "/ws/r"), mustDial(t, big, "/ws/r")
	preamble(t, a)
	preamble(t, b)
	payload := make([]byte, 100<<10)
	payload[0] = 0xAB
	writeBinary(t, a, protocol.NewSync(protocol.SyncUpdate, payload).Encode())
	f := readFrame(t, b)
	if len(f.Payload) != len(payload) || f.Payload[0] != 0xAB {
		t.Fatalf("large update mangled: %d bytes", len(f.Payload))
	}
}

func TestSilentPeerIsDroppedButAnAnsweringPeerSurvives(t *testing.T) {
	s, ts := newTestServer(t, func(c *Config) {
		c.PingInterval = 50 * time.Millisecond
		c.PongTimeout = 100 * time.Millisecond
	})

	// This client keeps reading, which is what lets the library answer pings.
	alive := mustDial(t, ts, "/ws/r")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		for {
			if _, _, err := alive.Read(ctx); err != nil {
				return
			}
		}
	}()
	// This one never reads, so it never answers a ping.
	_ = mustDial(t, ts, "/ws/r")
	waitPeers(t, s, 2)

	waitPeers(t, s, 1) // the silent peer was dropped by the ping timeout
	time.Sleep(400 * time.Millisecond)
	if got := s.Hub().Stats().Peers; got != 1 {
		t.Fatalf("answering peer was dropped too: peers = %d", got)
	}
}

func TestHealthzAndDrain(t *testing.T) {
	s, ts := newTestServer(t, nil)
	get := func() (int, healthResponse) {
		resp, err := http.Get(ts.URL + "/healthz")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var h healthResponse
		if err := json.NewDecoder(resp.Body).Decode(&h); err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, h
	}

	code, h := get()
	if code != 200 || h.Status != "ok" || h.Peers != 0 {
		t.Fatalf("healthz = %d %+v", code, h)
	}
	c := mustDial(t, ts, "/ws/r")
	preamble(t, c)
	if _, h = get(); h.Peers != 1 || h.Rooms != 1 {
		t.Fatalf("stats after connect: %+v", h)
	}

	s.Drain()
	if code, h = get(); code != http.StatusServiceUnavailable || h.Status != "shutting_down" {
		t.Fatalf("draining healthz = %d %+v", code, h)
	}
	_, resp, err := dial(t, ts, "/ws/r", "")
	if err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("upgrade while draining: err=%v resp=%v, want 503", err, resp)
	}
}

func TestRunShutsDownGracefullyWithGoAwayAndNoLeaks(t *testing.T) {
	baseline := settledGoroutines()

	s, err := New(testConfig(nil), quietLogger())
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runErr := make(chan error, 1)
	go func() { runErr <- s.Run(ctx, ln) }()

	base := "ws://" + ln.Addr().String()
	dialRaw := func(path string) *websocket.Conn {
		dctx, dcancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer dcancel()
		c, _, err := websocket.Dial(dctx, base+path, nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		return c
	}
	a, b := dialRaw("/ws/r1"), dialRaw("/ws/r2")
	preamble(t, a)
	preamble(t, b)

	cancel() // what SIGINT does in main
	for i, c := range []*websocket.Conn{a, b} {
		if got := closeStatusAfter(t, c); got != websocket.StatusGoingAway {
			t.Fatalf("client %d close status = %d, want 1001", i, got)
		}
		_ = c.CloseNow()
	}
	select {
	case err := <-runErr:
		if err != nil {
			t.Fatalf("Run returned %v after a clean shutdown", err)
		}
	case <-time.After(6 * time.Second):
		t.Fatal("Run did not return")
	}
	if _, err := http.Get("http://" + ln.Addr().String() + "/healthz"); err == nil {
		t.Fatal("listener still accepting after shutdown")
	}
	expectGoroutinesAtMost(t, baseline)
}

func TestConfigValidation(t *testing.T) {
	bad := map[string]func(*Config){
		"wildcard origin":    func(c *Config) { c.AllowedOrigins = []string{"*"} },
		"malformed pattern":  func(c *Config) { c.AllowedOrigins = []string{"[unclosed"} },
		"zero ping interval": func(c *Config) { c.PingInterval = 0 },
		"empty addr":         func(c *Config) { c.Addr = "" },
	}
	for name, mut := range bad {
		cfg := DefaultConfig()
		mut(&cfg)
		if err := cfg.Validate(); err == nil {
			t.Errorf("%s: Validate accepted it", name)
		}
	}
	good := DefaultConfig()
	if err := good.Validate(); err != nil {
		t.Fatalf("defaults invalid: %v", err)
	}
	if good.Hub.MaxFrameBytes == 0 {
		t.Error("Validate must resolve hub defaults")
	}
}
