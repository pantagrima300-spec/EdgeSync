package server

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func connectedEditor(t *testing.T, e *authEnv, user string) *websocket.Conn {
	t.Helper()
	c, _, err := e.dialWith(t, knownWS, "?token="+token(t, user, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	preamble(t, c)
	return c
}

func TestRemovingAMemberOverTheApiClosesTheirOpenSocketAtOnceAndBlocksReconnecting(t *testing.T) {
	e, _ := newSharingServer(t)
	editor := connectedEditor(t, e, uEditor)
	viewerC, _, err := e.dialWith(t, knownWS, "?token="+token(t, uViewer, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	waitPeers(t, e.s, 2)

	start := time.Now()
	if resp, body := api(t, e, "DELETE", members(knownWS)+"/"+uEditor, token(t, uOwner, nil), "", ""); resp.StatusCode != 204 {
		t.Fatalf("remove: %d %s", resp.StatusCode, body)
	}
	if code := closeStatusAfter(t, editor); code != 4403 {
		t.Fatalf("removed member's socket closed with %d, want 4403", code)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("took %v: not 'at once'", d)
	}
	// The person next to them is unaffected, and the removed one cannot get back in.
	waitPeers(t, e.s, 1)
	_ = viewerC
	_, resp, err := e.dialWith(t, knownWS, "?token="+token(t, uEditor, nil), nil)
	if err == nil || status(resp) != http.StatusForbidden {
		t.Fatalf("reconnect after removal: err=%v status=%d, want 403", err, status(resp))
	}
	if e.s.Hub().Stats().Revoked != 1 {
		t.Fatalf("revoked = %d, want 1", e.s.Hub().Stats().Revoked)
	}
}

func TestDemotingAndPromotingOverTheApiClosesWithRoleChanged(t *testing.T) {
	e, _ := newSharingServer(t)
	editor := connectedEditor(t, e, uEditor)
	if resp, _ := api(t, e, "PATCH", members(knownWS)+"/"+uEditor, token(t, uOwner, nil), "", `{"role":"viewer"}`); resp.StatusCode != 204 {
		t.Fatal(resp.StatusCode)
	}
	if code := closeStatusAfter(t, editor); code != 4402 {
		t.Fatalf("demoted editor closed with %d, want 4402", code)
	}
	// Reconnecting works and is now read-only: the directory says viewer.
	c, _, err := e.dialWith(t, knownWS, "?token="+token(t, uEditor, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	waitPeers(t, e.s, 1)
	_ = c

	// A change that does not alter what they may do (viewer -> viewer) leaves the socket alone.
	if resp, _ := api(t, e, "PATCH", members(knownWS)+"/"+uEditor, token(t, uOwner, nil), "", `{"role":"viewer"}`); resp.StatusCode != 204 {
		t.Fatal(resp.StatusCode)
	}
	time.Sleep(150 * time.Millisecond)
	if e.s.Hub().Stats().Peers != 1 {
		t.Fatal("a no-op role change closed a connection")
	}
}

func TestAFailedDatabaseChangeClosesNothing(t *testing.T) {
	e, ms := newSharingServer(t)
	editor := connectedEditor(t, e, uEditor)
	ms.err = errors.New("database unavailable")
	if resp, _ := api(t, e, "DELETE", members(knownWS)+"/"+uEditor, token(t, uOwner, nil), "", ""); resp.StatusCode != 503 {
		t.Fatal(resp.StatusCode)
	}
	time.Sleep(200 * time.Millisecond)
	if st := e.s.Hub().Stats(); st.Peers != 1 || st.Revoked != 0 {
		t.Fatalf("stats after a failed removal: %+v", st)
	}
	_ = editor
}

func TestTheSweepClosesWhatTheApiNeverSawAndSparesEveryoneElse(t *testing.T) {
	e, _ := newSharingServer(t)
	editor := connectedEditor(t, e, uEditor)
	owner := connectedEditor(t, e, uOwner)
	waitPeers(t, e.s, 2)

	// Nothing changed: nothing closes.
	if n := e.s.sweepOnce(t.Context()); n != 0 {
		t.Fatalf("sweep closed %d with nothing changed", n)
	}
	// An operator edits the table directly: the editor is removed.
	e.dir.mu.Lock()
	delete(e.dir.roles, knownWS+"/"+uEditor)
	e.dir.mu.Unlock()
	if n := e.s.sweepOnce(t.Context()); n != 1 {
		t.Fatalf("sweep closed %d, want 1", n)
	}
	if code := closeStatusAfter(t, editor); code != 4403 {
		t.Fatalf("close = %d, want 4403", code)
	}
	waitPeers(t, e.s, 1)
	_ = owner
}

func TestTheSweepNoticesADemotion(t *testing.T) {
	e, _ := newSharingServer(t)
	editor := connectedEditor(t, e, uEditor)
	e.dir.mu.Lock()
	e.dir.roles[knownWS+"/"+uEditor] = "viewer"
	e.dir.mu.Unlock()
	if n := e.s.sweepOnce(t.Context()); n != 1 {
		t.Fatalf("sweep closed %d", n)
	}
	if code := closeStatusAfter(t, editor); code != 4402 {
		t.Fatalf("close = %d, want 4402", code)
	}
}

func TestAFailingRoleLookupNeverClosesAnyone(t *testing.T) {
	e, _ := newSharingServer(t)
	editor := connectedEditor(t, e, uEditor)
	e.dir.mu.Lock()
	e.dir.err = errors.New("database down")
	e.dir.mu.Unlock()
	if n := e.s.sweepOnce(t.Context()); n != 0 {
		t.Fatalf("sweep closed %d while the database was down", n)
	}
	time.Sleep(100 * time.Millisecond)
	if e.s.Hub().Stats().Peers != 1 {
		t.Fatal("a database outage closed a connection")
	}
	_ = editor
	if !strings.Contains(e.log.String(), "access sweep could not read roles") {
		t.Fatalf("the skipped room was not logged: %s", e.log.String())
	}
}

func TestRunStartsTheSweepWhenConfiguredAndStopsItOnShutdown(t *testing.T) {
	e := newAuthServer(t, func(c *Config) { c.SweepInterval = 60 * time.Millisecond })
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runErr := make(chan error, 1)
	go func() { runErr <- e.s.Run(ctx, ln) }()
	defer func() {
		cancel()
		select {
		case <-runErr:
		case <-time.After(6 * time.Second):
			t.Error("Run did not return")
		}
	}()

	dctx, dcancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer dcancel()
	editor, _, err := websocket.Dial(dctx, "ws://"+ln.Addr().String()+"/ws/"+knownWS+"?token="+token(t, uEditor, nil), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer editor.CloseNow()
	preamble(t, editor)
	e.dir.mu.Lock()
	delete(e.dir.roles, knownWS+"/"+uEditor)
	e.dir.mu.Unlock()
	if code := closeStatusAfter(t, editor); code != 4403 {
		t.Fatalf("close = %d, want 4403 from the background sweep", code)
	}
}

func TestSweepNeedsNothingFromADirectoryThatCannotListRoles(t *testing.T) {
	e := newAuthServer(t, func(c *Config) { c.Directory = onlyDirectory{c.Directory} })
	if n := e.s.sweepOnce(t.Context()); n != 0 {
		t.Fatalf("closed %d without a RoleLister", n)
	}
}

// onlyDirectory hides the optional Roles method.
type onlyDirectory struct{ Directory }

func TestANegativeSweepIntervalIsRefused(t *testing.T) {
	cfg := testConfig(func(c *Config) { c.SweepInterval = -time.Second })
	if err := cfg.Validate(); err == nil {
		t.Fatal("negative interval accepted")
	}
}
