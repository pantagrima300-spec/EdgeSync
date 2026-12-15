package server

import (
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

	"edgesync/server/internal/hub"
)

// stubStore is the smallest hub.Store: known workspaces are empty, writes are kept in memory.
type stubStore struct {
	mu        sync.Mutex
	known     map[string]bool
	existsErr error
	loadErr   error
	pingErr   error
}

func (s *stubStore) Exists(_ context.Context, id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.known[id], s.existsErr
}
func (s *stubStore) Ping(context.Context) error { s.mu.Lock(); defer s.mu.Unlock(); return s.pingErr }
func (s *stubStore) Load(_ context.Context, id string) (hub.Loaded, error) {
	if !s.known[id] {
		return hub.Loaded{}, hub.ErrWorkspaceNotFound
	}
	return hub.Loaded{}, s.loadErr
}
func (s *stubStore) AppendBatch(context.Context, string, [][]byte) (int64, error) { return 1, nil }
func (s *stubStore) Compact(context.Context, string, hub.Snapshot) error          { return nil }

const knownWS = "0b9c4a52-6d9e-4d3f-8d52-0a1b2c3d4e5f"

func TestWithPersistenceTheWorkspaceIDMustBeACanonicalUUID(t *testing.T) {
	st := &stubStore{known: map[string]bool{knownWS: true}}
	_, ts := newTestServer(t, func(c *Config) { c.Hub.Store = st })
	for _, id := range []string{"local-workspace", "0B9C4A52-6D9E-4D3F-8D52-0A1B2C3D4E5F", "0b9c4a52-6d9e-4d3f-8d52-0a1b2c3d4e5", knownWS + "x"} {
		_, resp, err := dial(t, ts, "/ws/"+id, "")
		if err == nil || resp == nil || resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("id %q: err=%v resp=%v, want HTTP 400", id, err, resp)
		}
	}
}

func TestUnknownWorkspaceIs404AndCreatesNoRoom(t *testing.T) {
	st := &stubStore{known: map[string]bool{}}
	s, ts := newTestServer(t, func(c *Config) { c.Hub.Store = st })
	_, resp, err := dial(t, ts, "/ws/"+knownWS, "")
	if err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("err=%v resp=%v, want HTTP 404", err, resp)
	}
	if got := s.Hub().Stats(); got.Rooms != 0 || got.Peers != 0 {
		t.Fatalf("a refused workspace must not create a room: %+v", got)
	}
}

func TestStoreOutageDuringPreflightIs503(t *testing.T) {
	st := &stubStore{known: map[string]bool{knownWS: true}, existsErr: errors.New("connection refused")}
	_, ts := newTestServer(t, func(c *Config) { c.Hub.Store = st })
	_, resp, err := dial(t, ts, "/ws/"+knownWS, "")
	if err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("err=%v resp=%v, want HTTP 503", err, resp)
	}
}

func TestKnownWorkspaceConnectsAndReceivesThePreamble(t *testing.T) {
	st := &stubStore{known: map[string]bool{knownWS: true}}
	_, ts := newTestServer(t, func(c *Config) { c.Hub.Store = st })
	c := mustDial(t, ts, "/ws/"+knownWS)
	preamble(t, c)
}

func TestHealthReportsPersistenceState(t *testing.T) {
	st := &stubStore{known: map[string]bool{knownWS: true}}
	_, ts := newTestServer(t, func(c *Config) { c.Hub.Store = st })
	get := func() healthResponse {
		resp, err := http.Get(ts.URL + "/healthz")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var h healthResponse
		if err := json.NewDecoder(resp.Body).Decode(&h); err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("a database outage must not fail liveness (status %d)", resp.StatusCode)
		}
		return h
	}
	if h := get(); h.Persistence != "ok" {
		t.Fatalf("persistence = %q, want ok", h.Persistence)
	}
	st.mu.Lock()
	st.pingErr = errors.New("down")
	st.mu.Unlock()
	if h := get(); h.Persistence != "unavailable" {
		t.Fatalf("persistence = %q, want unavailable", h.Persistence)
	}

	_, plain := newTestServer(t, nil)
	resp, err := http.Get(plain.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var h healthResponse
	_ = json.NewDecoder(resp.Body).Decode(&h)
	if h.Persistence != "off" {
		t.Fatalf("an in-memory relay must report persistence=off, got %q", h.Persistence)
	}
}

// Config.Validate fills zero hub fields, which once left the hub with a discard logger: every
// room-level log line (failed loads, retry streaks, dropped updates) vanished in the real binary.
func TestRoomLevelLogLinesReachTheServerLogger(t *testing.T) {
	var sink strings.Builder
	var mu sync.Mutex
	log := slog.New(slog.NewTextHandler(writerFunc(func(p []byte) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return sink.Write(p)
	}), nil))
	st := &stubStore{known: map[string]bool{knownWS: true}, loadErr: errors.New("database exploded")}
	cfg := testConfig(func(c *Config) { c.Hub.Store = st })
	if err := cfg.Validate(); err != nil { // cmd/relay validates while parsing flags, before New
		t.Fatal(err)
	}
	s, err := New(cfg, log)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	_, _, _ = dial(t, ts, "/ws/"+knownWS, "") // the room's load fails and the room logs it
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		got := sink.String()
		mu.Unlock()
		if strings.Contains(got, "room load failed") {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the room's 'room load failed' warning never reached the server logger")
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }
