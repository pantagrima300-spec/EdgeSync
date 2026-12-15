package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5/pgxpool"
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
	opts, err := parseConfig(nil, noEnv, &bytes.Buffer{})
	cfg := opts.Server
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
	opts, err := parseConfig([]string{"--max-rooms", "7"}, env, &bytes.Buffer{})
	cfg := opts.Server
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
		if _, err := parseConfig(c.args, envOf(c.env), &bytes.Buffer{}); err == nil {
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

// ------------------------------------------------------------------ database wiring

func TestDatabaseOptionsAndTheirPrecedence(t *testing.T) {
	opts, err := parseConfig(nil, envOf(map[string]string{"EDGESYNC_DATABASE_URL": "postgres://u:p@h/db"}), &bytes.Buffer{})
	if err != nil || opts.DatabaseURL != "postgres://u:p@h/db" || opts.Migrate {
		t.Fatalf("env: %+v err=%v", opts, err)
	}
	opts, err = parseConfig([]string{"--database-url", "postgres://flag@h/db", "--migrate"},
		envOf(map[string]string{"EDGESYNC_DATABASE_URL": "postgres://env@h/db"}), &bytes.Buffer{})
	if err != nil || opts.DatabaseURL != "postgres://flag@h/db" || !opts.Migrate {
		t.Fatalf("flag must beat env: %+v err=%v", opts, err)
	}
	if _, err := parseConfig([]string{"--migrate"}, noEnv, &bytes.Buffer{}); err == nil {
		t.Fatal("--migrate without a database URL must be rejected")
	}
	opts, err = parseConfig(nil, noEnv, &bytes.Buffer{})
	if err != nil || opts.DatabaseURL != "" {
		t.Fatalf("default must be in-memory: %+v err=%v", opts, err)
	}
}

func TestDatabaseErrorsNeverContainThePassword(t *testing.T) {
	const pw = "hunter2-very-secret"
	for _, dsn := range []string{
		"postgres://app:" + pw + "@127.0.0.1:1/db?sslmode=disable&connect_timeout=2", // refused
		"postgres://app:" + pw + "@host:notaport/db",                                 // malformed
		"postgres://app:" + pw + "@/db?host=%zz",                                     // malformed
	} {
		_, err := openStore(context.Background(), dsn, false)
		if err == nil {
			t.Fatalf("expected an error for %q", dsn)
		}
		if strings.Contains(err.Error(), pw) {
			t.Fatalf("error leaks the password: %v", err)
		}
	}
	if got := redact("failed: "+"postgres://a:"+pw+"@h/db", "postgres://a:"+pw+"@h/db"); strings.Contains(got, pw) {
		t.Fatalf("redact left the password in %q", got)
	}
}

func TestRunWithPostgresPersistsValidatesAndNeverLogsTheDSN(t *testing.T) {
	dsn := os.Getenv("EDGESYNC_TEST_DATABASE_URL")
	if dsn == "" {
		if os.Getenv("EDGESYNC_REQUIRE_DB") == "1" {
			t.Fatal("EDGESYNC_TEST_DATABASE_URL is not set but EDGESYNC_REQUIRE_DB=1")
		}
		t.Skip("EDGESYNC_TEST_DATABASE_URL not set")
	}
	// Seed one workspace directly (the relay itself cannot create workspaces until M4d/M4e).
	// The relay migrates first, so run it before the insert.
	logs := &syncBuffer{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	addrCh := make(chan net.Addr, 1)
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"--addr", "127.0.0.1:0", "--migrate"},
			envOf(map[string]string{"EDGESYNC_DATABASE_URL": dsn}), logs, func(a net.Addr) { addrCh <- a })
	}()
	var addr net.Addr
	select {
	case addr = <-addrCh:
	case err := <-done:
		t.Fatalf("run exited early: %v\nlogs:\n%s", err, logs.String())
	case <-time.After(15 * time.Second):
		t.Fatal("relay never started listening")
	}

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	var ws string
	if err := pool.QueryRow(ctx, `insert into workspaces (owner_id, title) values (gen_random_uuid(), 'relay test') returning id::text`).Scan(&ws); err != nil {
		t.Fatal(err)
	}

	status := func(path string) int {
		resp, err := http.Get("http://" + addr.String() + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if got := status("/ws/not-a-uuid"); got != http.StatusBadRequest {
		t.Fatalf("non-UUID: %d, want 400", got)
	}
	if got := status("/ws/00000000-0000-4000-8000-000000000000"); got != http.StatusNotFound {
		t.Fatalf("unknown workspace: %d, want 404", got)
	}

	dctx, dcancel := context.WithTimeout(ctx, 5*time.Second)
	defer dcancel()
	c, _, err := websocket.Dial(dctx, "ws://"+addr.String()+"/ws/"+ws, nil)
	if err != nil {
		t.Fatalf("dial a real workspace: %v", err)
	}
	if _, _, err := c.Read(dctx); err != nil {
		t.Fatalf("no preamble from a persistent room: %v", err)
	}
	c.Close(websocket.StatusNormalClosure, "")

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run returned %v after shutdown", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("run did not stop")
	}
	u, _ := url.Parse(dsn)
	if pw, ok := u.User.Password(); ok && strings.Contains(logs.String(), pw) {
		t.Fatalf("the relay logged the database password:\n%s", logs.String())
	}
	if !strings.Contains(logs.String(), "persistence enabled") {
		t.Fatalf("missing startup line:\n%s", logs.String())
	}
}

func TestCompactionIsOffByDefaultAndNeedsADatabase(t *testing.T) {
	noEnv := func(string) string { return "" }
	opts, err := parseConfig(nil, noEnv, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if opts.Server.Hub.CompactEnabled {
		t.Fatal("compaction must be off unless asked for: the relay has no authentication yet")
	}
	if opts.RetainRetired != 24*time.Hour || opts.PurgeInterval != time.Hour {
		t.Fatalf("retention defaults = %v / %v, want 24h / 1h", opts.RetainRetired, opts.PurgeInterval)
	}

	if _, err := parseConfig([]string{"-enable-compaction"}, noEnv, io.Discard); err == nil {
		t.Fatal("-enable-compaction without a database must be refused")
	}
	env := func(k string) string {
		if k == "EDGESYNC_DATABASE_URL" {
			return "postgres://u:p@127.0.0.1:1/db"
		}
		return ""
	}
	opts, err = parseConfig([]string{"-enable-compaction", "-compact-min-updates", "50", "-retain-retired", "2h", "-purge-interval", "0"}, env, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if !opts.Server.Hub.CompactEnabled || opts.Server.Hub.CompactMinUpdates != 50 || opts.RetainRetired != 2*time.Hour || opts.PurgeInterval != 0 {
		t.Fatalf("flags not applied: %+v", opts)
	}
	if _, err := parseConfig([]string{"-retain-retired", "0s"}, noEnv, io.Discard); err == nil {
		t.Fatal("a zero retention would purge rows the moment they are retired and must be refused")
	}
}
