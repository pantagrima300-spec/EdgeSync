package main

import (
	"bytes"
	"context"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func noEnv(string) string { return "" }

func envOf(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

// syncBuffer is a bytes.Buffer safe for the concurrent writes slog makes from goroutines.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func TestParseConfigDefaults(t *testing.T) {
	cfg, _, err := parseConfig(nil, noEnv, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != "127.0.0.1:8080" {
		t.Errorf("default addr = %q, want loopback", cfg.Addr)
	}
	if strings.Join(cfg.AllowedOrigins, ",") != "localhost:5173,127.0.0.1:5173" {
		t.Errorf("origins = %v", cfg.AllowedOrigins)
	}
	if cfg.Hub.MaxPeersPerRoom != 100 || cfg.Hub.MaxFrameBytes != 1<<20 {
		t.Errorf("hub defaults not applied: %+v", cfg.Hub)
	}
}

func TestEnvironmentThenFlagsOverrideDefaults(t *testing.T) {
	env := envOf(map[string]string{
		"EDGESYNC_ADDR":            "127.0.0.1:9999",
		"EDGESYNC_MAX_ROOMS":       "5",
		"EDGESYNC_ALLOWED_ORIGINS": "a.example, b.example",
		"EDGESYNC_PING_INTERVAL":   "45s",
	})
	cfg, _, err := parseConfig([]string{"--max-rooms", "7"}, env, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != "127.0.0.1:9999" {
		t.Errorf("env addr ignored: %q", cfg.Addr)
	}
	if cfg.Hub.MaxRooms != 7 {
		t.Errorf("flag should beat env: max rooms = %d", cfg.Hub.MaxRooms)
	}
	if strings.Join(cfg.AllowedOrigins, "|") != "a.example|b.example" {
		t.Errorf("origins = %v", cfg.AllowedOrigins)
	}
	if cfg.PingInterval != 45*time.Second {
		t.Errorf("ping interval = %v", cfg.PingInterval)
	}
}

func TestParseConfigRejectsBadInput(t *testing.T) {
	cases := map[string]struct {
		args []string
		env  map[string]string
	}{
		"non-numeric env":     {env: map[string]string{"EDGESYNC_MAX_ROOMS": "lots"}},
		"bad duration flag":   {args: []string{"--pong-timeout", "soon"}},
		"unknown flag":        {args: []string{"--nope"}},
		"unknown log level":   {args: []string{"--log-level", "loud"}},
		"wildcard origin":     {args: []string{"--allowed-origins", "*"}},
		"negative ping":       {args: []string{"--ping-interval", "-1s"}},
		"origin pattern typo": {args: []string{"--allowed-origins", "[x"}},
	}
	for name, c := range cases {
		if _, _, err := parseConfig(c.args, envOf(c.env), &bytes.Buffer{}); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestIsLoopback(t *testing.T) {
	cases := map[string]bool{"127.0.0.1:1": true, "[::1]:1": true, "0.0.0.0:1": false, "192.168.1.5:1": false}
	for addr, want := range cases {
		a, err := net.ResolveTCPAddr("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		if got := isLoopback(a); got != want {
			t.Errorf("isLoopback(%s) = %v, want %v", addr, got, want)
		}
	}
}

func TestRunServesThenStopsWhenContextIsCancelled(t *testing.T) {
	logs := &syncBuffer{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	addrCh := make(chan net.Addr, 1)
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"--addr", "127.0.0.1:0"}, noEnv, logs, func(a net.Addr) { addrCh <- a })
	}()

	var addr net.Addr
	select {
	case addr = <-addrCh:
	case err := <-done:
		t.Fatalf("run exited early: %v\nlogs:\n%s", err, logs.String())
	case <-time.After(5 * time.Second):
		t.Fatal("relay never started listening")
	}

	dctx, dcancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer dcancel()
	c, _, err := websocket.Dial(dctx, "ws://"+addr.String()+"/ws/smoke", nil)
	if err != nil {
		t.Fatalf("dial the real binary wiring: %v", err)
	}
	if _, _, err := c.Read(dctx); err != nil { // first preamble frame proves the hub is wired in
		t.Fatalf("no preamble: %v", err)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run returned %v, want nil after a clean shutdown", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("run did not stop")
	}
	if out := logs.String(); !strings.Contains(out, "relay listening") || !strings.Contains(out, "shutting down") {
		t.Errorf("expected startup and shutdown log lines, got:\n%s", out)
	}
}

func TestRunFailsClearlyWhenThePortIsTaken(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	err = run(context.Background(), []string{"--addr", ln.Addr().String()}, noEnv, &bytes.Buffer{}, nil)
	if err == nil || !strings.Contains(err.Error(), "listen on") {
		t.Fatalf("err = %v, want a 'listen on ...' error", err)
	}
}
