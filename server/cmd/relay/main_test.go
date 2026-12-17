package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/golang-jwt/jwt/v5"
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

func TestKeepaliveFlag(t *testing.T) {
	cases := map[string]struct {
		args []string
		env  map[string]string
		want time.Duration // as the hub sees it after defaults: negative = off
	}{
		"default is 10 s":        {want: 10 * time.Second},
		"flag sets it":           {args: []string{"--keepalive", "5s"}, want: 5 * time.Second},
		"environment sets it":    {env: map[string]string{"EDGESYNC_KEEPALIVE": "7s"}, want: 7 * time.Second},
		"flag beats environment": {args: []string{"--keepalive", "3s"}, env: map[string]string{"EDGESYNC_KEEPALIVE": "7s"}, want: 3 * time.Second},
	}
	for name, c := range cases {
		opts, err := parseConfig(c.args, envOf(c.env), &bytes.Buffer{})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := opts.Server.Hub.Keepalive; got != c.want {
			t.Errorf("%s: keepalive = %v, want %v", name, got, c.want)
		}
	}
	opts, err := parseConfig([]string{"--keepalive", "0"}, envOf(nil), &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if opts.Server.Hub.Keepalive >= 0 {
		t.Errorf("--keepalive 0 must turn it off, got %v", opts.Server.Hub.Keepalive)
	}
	if _, err := parseConfig([]string{"--keepalive", "-1s"}, envOf(nil), &bytes.Buffer{}); err == nil {
		t.Error("a negative keepalive was accepted")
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

func TestAuthFlagsAndTheirRules(t *testing.T) {
	db := map[string]string{"EDGESYNC_DATABASE_URL": "postgres://u:p@127.0.0.1:1/db"}
	if _, err := parseConfig(nil, envOf(map[string]string{"EDGESYNC_JWT_SECRET": "some-long-enough-secret-value"}), io.Discard); err == nil {
		t.Error("a JWT secret without a database was accepted")
	}
	if _, err := parseConfig([]string{"-jwks-url", "https://keys.example/jwks"}, noEnv, io.Discard); err == nil {
		t.Error("a JWKS URL without a database was accepted")
	}
	if _, err := parseConfig([]string{"-jwt-issuer", "https://x"}, envOf(db), io.Discard); err == nil {
		t.Error("an issuer without any key source was accepted")
	}
	// The secret is deliberately not a flag: it would be visible in the process list.
	if _, err := parseConfig([]string{"-jwt-secret", "abc"}, envOf(db), io.Discard); err == nil {
		t.Error("a -jwt-secret flag exists; the secret must come from the environment only")
	}
	env := map[string]string{"EDGESYNC_DATABASE_URL": db["EDGESYNC_DATABASE_URL"], "EDGESYNC_JWT_SECRET": "some-long-enough-secret-value"}
	opts, err := parseConfig([]string{"-jwt-issuer", "https://x/auth/v1", "-insecure"}, envOf(env), io.Discard)
	if err != nil || opts.JWTSecret == "" || opts.JWTIssuer != "https://x/auth/v1" || !opts.Insecure {
		t.Fatalf("opts = %+v, err = %v", opts, err)
	}
	if opts.JWTAudience != "" {
		t.Errorf("default audience = %q, want empty (the verifier then uses \"authenticated\")", opts.JWTAudience)
	}
	opts, err = parseConfig([]string{"-jwt-audience", "edgesync-web", "-insecure"}, envOf(env), io.Discard)
	if err != nil || opts.JWTAudience != "edgesync-web" {
		t.Fatalf("flag: opts = %+v, err = %v", opts, err)
	}
	env["EDGESYNC_JWT_AUDIENCE"] = "from-env"
	opts, err = parseConfig([]string{"-insecure"}, envOf(env), io.Discard)
	if err != nil || opts.JWTAudience != "from-env" {
		t.Fatalf("env: opts = %+v, err = %v", opts, err)
	}
}

func TestADatabaseRelayWithoutAuthRefusesANonLoopbackAddress(t *testing.T) {
	dsn := os.Getenv("EDGESYNC_TEST_DATABASE_URL")
	if dsn == "" {
		if os.Getenv("EDGESYNC_REQUIRE_DB") == "1" {
			t.Fatal("EDGESYNC_TEST_DATABASE_URL is not set but EDGESYNC_REQUIRE_DB=1")
		}
		t.Skip("EDGESYNC_TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	err := run(ctx, []string{"--addr", "0.0.0.0:0", "--migrate"}, envOf(map[string]string{"EDGESYNC_DATABASE_URL": dsn}), io.Discard, nil)
	if err == nil || !strings.Contains(err.Error(), "without authentication") {
		t.Fatalf("err = %v, want a refusal to serve without authentication", err)
	}
	if strings.Contains(err.Error(), dsn) {
		t.Fatal("the refusal leaked the database URL")
	}

	// --insecure is the explicit opt-out; the relay then starts (and we stop it).
	ictx, icancel := context.WithCancel(context.Background())
	up := make(chan net.Addr, 1)
	done := make(chan error, 1)
	go func() {
		done <- run(ictx, []string{"--addr", "0.0.0.0:0", "--insecure"}, envOf(map[string]string{"EDGESYNC_DATABASE_URL": dsn}), io.Discard, func(a net.Addr) { up <- a })
	}()
	select {
	case <-up:
	case err := <-done:
		t.Fatalf("--insecure did not start: %v", err)
	case <-time.After(15 * time.Second):
		t.Fatal("no start")
	}
	icancel()
	<-done
}

func TestRunWithAuthRefusesStrangersAdmitsMembersAndNeverLogsSecrets(t *testing.T) {
	dsn := os.Getenv("EDGESYNC_TEST_DATABASE_URL")
	if dsn == "" {
		if os.Getenv("EDGESYNC_REQUIRE_DB") == "1" {
			t.Fatal("EDGESYNC_TEST_DATABASE_URL is not set but EDGESYNC_REQUIRE_DB=1")
		}
		t.Skip("EDGESYNC_TEST_DATABASE_URL not set")
	}
	const secret = "relay-test-jwt-secret-0123456789abcdef"
	logs := &syncBuffer{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	addrCh := make(chan net.Addr, 1)
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"--addr", "127.0.0.1:0", "--migrate", "--jwt-issuer", "https://proj.test/auth/v1"},
			envOf(map[string]string{"EDGESYNC_DATABASE_URL": dsn, "EDGESYNC_JWT_SECRET": secret}), logs, func(a net.Addr) { addrCh <- a })
	}()
	var addr net.Addr
	select {
	case addr = <-addrCh:
	case err := <-done:
		t.Fatalf("run exited early: %v\nlogs:\n%s", err, logs.String())
	case <-time.After(15 * time.Second):
		t.Fatal("relay never started listening")
	}
	base := "http://" + addr.String()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	var owner, stranger string
	if err := pool.QueryRow(ctx, `select gen_random_uuid()::text`).Scan(&owner); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `select gen_random_uuid()::text`).Scan(&stranger); err != nil {
		t.Fatal(err)
	}
	mint := func(sub string, mut func(jwt.MapClaims)) string {
		m := jwt.MapClaims{"sub": sub, "aud": "authenticated", "iss": "https://proj.test/auth/v1", "exp": time.Now().Add(time.Hour).Unix()}
		if mut != nil {
			mut(m)
		}
		s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, m).SignedString([]byte(secret))
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	ownerTok := mint(owner, nil)

	// Create a workspace through the real REST API, backed by the real database.
	req, _ := http.NewRequest(http.MethodPost, base+"/api/workspaces", strings.NewReader(`{"title":"auth e2e"}`))
	req.Header.Set("Authorization", "Bearer "+ownerTok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var created struct{ ID, Role string }
	_ = json.NewDecoder(resp.Body).Decode(&created)
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated || created.ID == "" || created.Role != "owner" {
		t.Fatalf("create: status %d, %+v", resp.StatusCode, created)
	}

	statusOf := func(token string) int {
		r, err := http.Get(base + "/ws/" + created.ID + "?token=" + token)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		return r.StatusCode
	}
	// A plain GET is not a WebSocket upgrade, so a member is let through to the upgrade check (426), while
	// every refusal is decided before it (the library answers a non-upgrade GET with 426).
	if got := statusOf(""); got != http.StatusUnauthorized {
		t.Errorf("no token: %d, want 401", got)
	}
	if got := statusOf(mint(owner, func(m jwt.MapClaims) { m["iss"] = "https://evil.example" })); got != http.StatusUnauthorized {
		t.Errorf("wrong issuer: %d, want 401", got)
	}
	if got := statusOf(mint(stranger, nil)); got != http.StatusForbidden {
		t.Errorf("stranger: %d, want 403", got)
	}
	if got := statusOf(ownerTok); got != http.StatusUpgradeRequired {
		t.Errorf("owner (plain GET reaches the upgrade): %d, want 426", got)
	}

	dctx, dcancel := context.WithTimeout(ctx, 5*time.Second)
	defer dcancel()
	c, _, err := websocket.Dial(dctx, "ws://"+addr.String()+"/ws/"+created.ID+"?token="+ownerTok, nil)
	if err != nil {
		t.Fatalf("owner dial: %v", err)
	}
	if _, _, err := c.Read(dctx); err != nil {
		t.Fatalf("no preamble for the owner: %v", err)
	}
	_ = c.Close(websocket.StatusNormalClosure, "")

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	out := logs.String()
	for name, secretText := range map[string]string{"jwt secret": secret, "owner token": ownerTok, "database url": dsn} {
		if strings.Contains(out, secretText) {
			t.Errorf("the %s appears in the logs", name)
		}
	}
	if !strings.Contains(out, "authentication enabled") {
		t.Errorf("startup does not say authentication is on:\n%s", out)
	}
}

func TestPprofAddrMustBeLoopback(t *testing.T) {
	for _, bad := range []string{"0.0.0.0:6060", ":6060", "192.168.1.5:6060", "[::]:6060", "example.com:6060", "6060", "127.0.0.1"} {
		if _, err := parseConfig([]string{"--pprof-addr", bad}, noEnv, io.Discard); err == nil {
			t.Errorf("--pprof-addr %q was accepted", bad)
		}
	}
	for _, ok := range []string{"127.0.0.1:6060", "127.0.0.1:0", "localhost:6060", "[::1]:6060"} {
		if _, err := parseConfig([]string{"--pprof-addr", ok}, noEnv, io.Discard); err != nil {
			t.Errorf("--pprof-addr %q refused: %v", ok, err)
		}
	}
	// Off by default, and the environment variable works like the flag (including the loopback rule).
	o, err := parseConfig(nil, noEnv, io.Discard)
	if err != nil || o.PprofAddr != "" {
		t.Fatalf("default: %q, %v", o.PprofAddr, err)
	}
	if _, err := parseConfig(nil, envOf(map[string]string{"EDGESYNC_PPROF_ADDR": "0.0.0.0:1"}), io.Discard); err == nil {
		t.Error("EDGESYNC_PPROF_ADDR=0.0.0.0:1 was accepted")
	}
}

func TestTheProfilerIsOnItsOwnLoopbackPortAndNeverOnTheRelaysPort(t *testing.T) {
	logs := &syncBuffer{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	addrCh := make(chan net.Addr, 1)
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"--addr", "127.0.0.1:0", "--pprof-addr", "127.0.0.1:0"}, noEnv, logs, func(a net.Addr) { addrCh <- a })
	}()
	var relayAddr net.Addr
	select {
	case relayAddr = <-addrCh:
	case err := <-done:
		t.Fatalf("run exited early: %v\n%s", err, logs.String())
	case <-time.After(5 * time.Second):
		t.Fatal("relay never started")
	}
	m := regexp.MustCompile(`profiler listening.*addr=(127\.0\.0\.1:\d+)`).FindStringSubmatch(logs.String())
	if m == nil {
		t.Fatalf("the profiler address was not logged:\n%s", logs.String())
	}
	get := func(base, path string) (int, string) {
		resp, err := http.Get("http://" + base + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return resp.StatusCode, string(b)
	}
	if st, body := get(m[1], "/debug/vars"); st != 200 || !strings.Contains(body, `"memstats"`) {
		t.Fatalf("/debug/vars on the profiler port: %d (memstats present: %v)", st, strings.Contains(body, `"memstats"`))
	}
	if st, _ := get(m[1], "/debug/pprof/heap?gc=1"); st != 200 {
		t.Fatalf("heap profile: %d", st)
	}
	if st, body := get(m[1], "/debug/pprof/goroutine?debug=1"); st != 200 || !strings.Contains(body, "goroutine profile: total") {
		t.Fatalf("goroutine profile: %d", st)
	}
	// The relay's own port serves none of it.
	for _, p := range []string{"/debug/pprof/", "/debug/vars", "/debug/pprof/heap"} {
		if st, _ := get(relayAddr.String(), p); st == 200 {
			t.Errorf("%s is reachable on the relay's public port", p)
		}
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run returned %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("run did not stop")
	}
	if _, err := http.Get("http://" + m[1] + "/debug/vars"); err == nil {
		t.Error("the profiler kept listening after shutdown")
	}
}

func TestAnUnusableProfilerAddressStopsTheRelayWithAClearError(t *testing.T) {
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err = run(ctx, []string{"--addr", "127.0.0.1:0", "--pprof-addr", taken.Addr().String()}, noEnv, io.Discard, nil)
	if err == nil || !strings.Contains(err.Error(), "profiler") {
		t.Fatalf("err = %v, want a profiler error", err)
	}
}
