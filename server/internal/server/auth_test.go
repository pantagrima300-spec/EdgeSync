package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/golang-jwt/jwt/v5"

	"edgesync/server/internal/auth"
	"edgesync/server/internal/protocol"
)

var jwtSecret = []byte("server-test-secret-0123456789abcdef")

const (
	uEditor   = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	uViewer   = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	uOwner    = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
	uStranger = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
)

// memDir is a Directory over maps.
type memDir struct {
	mu    sync.Mutex
	roles map[string]string // workspace + "/" + user -> role
	works []WorkspaceInfo
	err   error
}

func (d *memDir) Role(_ context.Context, ws, user string) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.roles[ws+"/"+user], d.err
}

// Roles makes memDir a RoleLister, like the real directory.
func (d *memDir) Roles(_ context.Context, ws string, users []string) (map[string]string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.err != nil {
		return nil, d.err
	}
	out := map[string]string{}
	for _, u := range users {
		out[u] = d.roles[ws+"/"+u]
	}
	return out, nil
}
func (d *memDir) CreateWorkspace(_ context.Context, owner, title string) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.err != nil {
		return "", d.err
	}
	if n := len(title); n < 1 || n > 200 {
		return "", ErrInvalidTitle
	}
	id := "11111111-2222-4333-8444-555555555555"
	d.roles[id+"/"+owner] = "owner"
	d.works = append(d.works, WorkspaceInfo{ID: id, Title: title, Role: "owner"})
	return id, nil
}
func (d *memDir) ListWorkspaces(_ context.Context, user string) ([]WorkspaceInfo, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if user == uStranger {
		return nil, d.err
	}
	return append([]WorkspaceInfo(nil), d.works...), d.err
}

func token(t *testing.T, sub string, mut func(jwt.MapClaims)) string {
	t.Helper()
	m := jwt.MapClaims{"sub": sub, "aud": "authenticated", "exp": time.Now().Add(time.Hour).Unix()}
	if mut != nil {
		mut(m)
	}
	s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, m).SignedString(jwtSecret)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

type authEnv struct {
	s   *Server
	ts  *httptest.Server
	dir *memDir
	log *safeBuf
}

type safeBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *safeBuf) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *safeBuf) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func newAuthServer(t *testing.T, mut func(*Config)) *authEnv {
	t.Helper()
	v, err := auth.New(auth.Config{Secret: jwtSecret})
	if err != nil {
		t.Fatal(err)
	}
	dir := &memDir{roles: map[string]string{
		knownWS + "/" + uEditor: "editor",
		knownWS + "/" + uViewer: "viewer",
		knownWS + "/" + uOwner:  "owner",
	}}
	store := &stubStore{known: map[string]bool{knownWS: true}}
	cfg := testConfig(func(c *Config) {
		c.Hub.Store = store
		c.Auth = v
		c.Directory = dir
		c.AllowedOrigins = []string{"localhost:5173"}
		if mut != nil {
			mut(c)
		}
	})
	buf := &safeBuf{}
	s, err := New(cfg, slog.New(slog.NewTextHandler(buf, nil)))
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
	return &authEnv{s: s, ts: ts, dir: dir, log: buf}
}

func (e *authEnv) dialWith(t *testing.T, ws, query string, hdr http.Header) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, wsURL(e.ts, "/ws/"+ws+query), &websocket.DialOptions{HTTPHeader: hdr})
	if c != nil {
		c.SetReadLimit(8 << 20)
		t.Cleanup(func() { _ = c.CloseNow() })
	}
	return c, resp, err
}

func status(resp *http.Response) int {
	if resp == nil {
		return 0
	}
	return resp.StatusCode
}

func TestWebSocketRefusalsAreOrdinaryHTTPStatusesAndCreateNoRoom(t *testing.T) {
	e := newAuthServer(t, nil)
	expired := token(t, uEditor, func(m jwt.MapClaims) { m["exp"] = time.Now().Add(-time.Hour).Unix() })
	wrongAud := token(t, uEditor, func(m jwt.MapClaims) { m["aud"] = "anon" })
	missing := "00000000-0000-4000-8000-000000000000"

	cases := []struct {
		name  string
		ws    string
		query string
		want  int
	}{
		{"no token", knownWS, "", http.StatusUnauthorized},
		{"garbage token", knownWS, "?token=abc.def.ghi", http.StatusUnauthorized},
		{"expired token", knownWS, "?token=" + expired, http.StatusUnauthorized},
		{"wrong audience", knownWS, "?token=" + wrongAud, http.StatusUnauthorized},
		{"valid token, not a member", knownWS, "?token=" + token(t, uStranger, nil), http.StatusForbidden},
		{"valid token, unknown workspace", missing, "?token=" + token(t, uEditor, nil), http.StatusNotFound},
		{"not a uuid", "local-workspace", "?token=" + token(t, uEditor, nil), http.StatusBadRequest},
	}
	for _, tc := range cases {
		_, resp, err := e.dialWith(t, tc.ws, tc.query, nil)
		if err == nil || status(resp) != tc.want {
			t.Errorf("%s: err=%v status=%d, want %d", tc.name, err, status(resp), tc.want)
		}
	}
	if s := e.s.Hub().Stats(); s.Rooms != 0 || s.Peers != 0 {
		t.Fatalf("a refused connection created hub state: %+v", s)
	}
}

func TestAMemberConnectsWithTheTokenInTheQueryOrInTheHeader(t *testing.T) {
	e := newAuthServer(t, nil)
	c, _, err := e.dialWith(t, knownWS, "?token="+token(t, uEditor, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	preamble(t, c)

	h := http.Header{"Authorization": {"Bearer " + token(t, uOwner, nil)}}
	c2, _, err := e.dialWith(t, knownWS, "", h)
	if err != nil {
		t.Fatalf("Authorization header: %v", err)
	}
	preamble(t, c2)
}

func TestAViewerReadsButItsWritesNeverReachAnyone(t *testing.T) {
	e := newAuthServer(t, nil)
	editor, _, err := e.dialWith(t, knownWS, "?token="+token(t, uEditor, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	preamble(t, editor)
	viewer, _, err := e.dialWith(t, knownWS, "?token="+token(t, uViewer, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	if f := readFrame(t, viewer); f.Sync != protocol.SyncStep2 {
		t.Fatalf("viewer's first frame = %+v", f)
	}

	writeBinary(t, viewer, protocol.NewSync(protocol.SyncUpdate, []byte{9, 9}).Encode())
	deadline := time.Now().Add(3 * time.Second)
	for e.s.Hub().Stats().ViewerWrites != 1 {
		if time.Now().After(deadline) {
			t.Fatal("the viewer's write was not counted as dropped")
		}
		time.Sleep(5 * time.Millisecond)
	}
	// The editor must not have received it: its next frame is the editor's own echo-free silence, so
	// have the editor write and the viewer read, proving the connection still works one way.
	writeBinary(t, editor, protocol.NewSync(protocol.SyncUpdate, []byte{1}).Encode())
	if f := readFrame(t, viewer); f.Sync != protocol.SyncUpdate || !bytes.Equal(f.Payload, []byte{1}) {
		t.Fatalf("viewer received %+v, want the editor's update", f)
	}
}

func TestASocketIsClosedWhenItsTokenExpires(t *testing.T) {
	e := newAuthServer(t, nil)
	soon := token(t, uEditor, func(m jwt.MapClaims) { m["exp"] = time.Now().Add(1500 * time.Millisecond).Unix() })
	c, _, err := e.dialWith(t, knownWS, "?token="+soon, nil)
	if err != nil {
		t.Fatal(err)
	}
	preamble(t, c)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		if _, _, err := c.Read(ctx); err != nil {
			if got := websocket.CloseStatus(err); got != 4401 {
				t.Fatalf("closed with %d (%v), want 4401", got, err)
			}
			return
		}
	}
}

func TestMembershipLookupFailureIs503NotAnAdmission(t *testing.T) {
	e := newAuthServer(t, nil)
	e.dir.err = errors.New("database down")
	_, resp, err := e.dialWith(t, knownWS, "?token="+token(t, uEditor, nil), nil)
	if err == nil || status(resp) != http.StatusServiceUnavailable {
		t.Fatalf("err=%v status=%d, want 503", err, status(resp))
	}
}

func TestTokensAreNeverLogged(t *testing.T) {
	e := newAuthServer(t, nil)
	good := token(t, uEditor, nil)
	bad := token(t, uStranger, nil)
	expired := token(t, uEditor, func(m jwt.MapClaims) { m["exp"] = time.Now().Add(-time.Hour).Unix() })
	for _, tok := range []string{good, bad, expired} {
		if c, _, err := e.dialWith(t, knownWS, "?token="+tok, nil); err == nil && c != nil {
			_ = c.Close(websocket.StatusNormalClosure, "")
		}
	}
	// And through the REST API with a header.
	req, _ := http.NewRequest(http.MethodGet, e.ts.URL+"/api/workspaces", nil)
	req.Header.Set("Authorization", "Bearer "+good)
	if resp, err := http.DefaultClient.Do(req); err == nil {
		_ = resp.Body.Close()
	}
	time.Sleep(100 * time.Millisecond)
	logs := e.log.String()
	for name, tok := range map[string]string{"good": good, "non-member": bad, "expired": expired} {
		if strings.Contains(logs, tok) || strings.Contains(logs, strings.Split(tok, ".")[1]) {
			t.Errorf("the %s token (or its payload) appears in the logs:\n%s", name, logs)
		}
	}
	if strings.Contains(logs, string(jwtSecret)) {
		t.Error("the secret appears in the logs")
	}
}

func api(t *testing.T, e *authEnv, method, path, tok, origin, body string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(method, e.ts.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var b bytes.Buffer
	_, _ = b.ReadFrom(resp.Body)
	return resp, b.String()
}

func TestWorkspaceAPIRequiresATokenAndValidatesInput(t *testing.T) {
	e := newAuthServer(t, nil)
	if r, _ := api(t, e, "GET", "/api/workspaces", "", "", ""); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("list without token: %d", r.StatusCode)
	}
	if r, _ := api(t, e, "POST", "/api/workspaces", "nope", "", `{"title":"x"}`); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("create with a bad token: %d", r.StatusCode)
	}
	tok := token(t, uOwner, nil)
	for name, body := range map[string]string{"empty title": `{"title":""}`, "not json": `title=x`, "missing title": `{}`, "huge": `{"title":"` + strings.Repeat("a", 300) + `"}`} {
		if r, _ := api(t, e, "POST", "/api/workspaces", tok, "", body); r.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: %d, want 400", name, r.StatusCode)
		}
	}
	r, body := api(t, e, "POST", "/api/workspaces", tok, "", `{"title":"Thesis"}`)
	if r.StatusCode != http.StatusCreated {
		t.Fatalf("create: %d %s", r.StatusCode, body)
	}
	var created WorkspaceInfo
	if err := json.Unmarshal([]byte(body), &created); err != nil || created.Title != "Thesis" || created.Role != "owner" || created.ID == "" {
		t.Fatalf("created = %+v (%v)", created, err)
	}
	r, body = api(t, e, "GET", "/api/workspaces", tok, "", "")
	if r.StatusCode != http.StatusOK || !strings.Contains(body, `"Thesis"`) {
		t.Fatalf("list: %d %s", r.StatusCode, body)
	}
	// A user with no workspaces gets an empty list, not null.
	r, body = api(t, e, "GET", "/api/workspaces", token(t, uStranger, nil), "", "")
	if r.StatusCode != http.StatusOK || !strings.Contains(body, `"workspaces":[]`) {
		t.Fatalf("empty list: %d %s", r.StatusCode, body)
	}
	e.dir.err = errors.New("db down")
	if r, _ := api(t, e, "GET", "/api/workspaces", tok, "", ""); r.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("directory failure: %d, want 503", r.StatusCode)
	}
}

func TestCORSPreflightAndOriginPolicyOnTheAPI(t *testing.T) {
	e := newAuthServer(t, nil)
	r, _ := api(t, e, "OPTIONS", "/api/workspaces", "", "http://localhost:5173", "")
	if r.StatusCode != http.StatusNoContent ||
		r.Header.Get("Access-Control-Allow-Origin") != "http://localhost:5173" ||
		!strings.Contains(r.Header.Get("Access-Control-Allow-Headers"), "Authorization") {
		t.Fatalf("preflight: %d %v", r.StatusCode, r.Header)
	}
	if r, _ := api(t, e, "OPTIONS", "/api/workspaces", "", "http://evil.example", ""); r.StatusCode != http.StatusForbidden {
		t.Fatalf("preflight from a foreign origin: %d, want 403", r.StatusCode)
	}
	if r, _ := api(t, e, "GET", "/api/workspaces", token(t, uOwner, nil), "http://evil.example", ""); r.StatusCode != http.StatusForbidden {
		t.Fatalf("GET from a foreign origin: %d, want 403", r.StatusCode)
	}
}

func TestSnapshotUploadNeedsAnEditorOrOwnerEvenWithAValidBarrierToken(t *testing.T) {
	e := newAuthServer(t, func(c *Config) { c.Hub.CompactEnabled = true })
	path := "/api/workspaces/" + knownWS + "/snapshot"
	body := string(validBody())
	cases := []struct {
		name string
		tok  string
		want int
	}{
		{"no token", "", http.StatusUnauthorized},
		{"bad token", "x.y.z", http.StatusUnauthorized},
		{"non-member", token(t, uStranger, nil), http.StatusForbidden},
		{"viewer", token(t, uViewer, nil), http.StatusForbidden},
		// An authorized caller gets past the guard; with no outstanding barrier the relay answers 409.
		{"editor", token(t, uEditor, nil), http.StatusConflict},
		{"owner", token(t, uOwner, nil), http.StatusConflict},
	}
	for _, tc := range cases {
		if r, _ := api(t, e, "POST", path, tc.tok, "", body); r.StatusCode != tc.want {
			t.Errorf("%s: %d, want %d", tc.name, r.StatusCode, tc.want)
		}
	}
	// The browser sends a preflight because of the Authorization header; it must be answered.
	if r, _ := api(t, e, "OPTIONS", path, "", "http://localhost:5173", ""); r.StatusCode != http.StatusNoContent {
		t.Errorf("snapshot preflight: %d", r.StatusCode)
	}
}

func TestWithoutAuthNoAPIRoutesExistAndHealthSaysSo(t *testing.T) {
	st := &stubStore{known: map[string]bool{knownWS: true}}
	_, ts := newTestServer(t, func(c *Config) { c.Hub.Store = st })
	resp, err := http.Get(ts.URL + "/api/workspaces")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound && resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("status %d, want 404/405", resp.StatusCode)
	}
	e := newAuthServer(t, nil)
	_, body := api(t, e, "GET", "/healthz", "", "", "")
	if !strings.Contains(body, `"auth":"on"`) {
		t.Fatalf("healthz: %s", body)
	}
}

func TestAuthenticationRequiresADirectoryAndPersistence(t *testing.T) {
	v, _ := auth.New(auth.Config{Secret: jwtSecret})
	if _, err := New(testConfig(func(c *Config) { c.Auth = v; c.Hub.Store = &stubStore{} }), nil); err == nil {
		t.Error("auth without a directory was accepted")
	}
	if _, err := New(testConfig(func(c *Config) { c.Auth = v; c.Directory = &memDir{} }), nil); err == nil {
		t.Error("auth without persistence was accepted")
	}
}
