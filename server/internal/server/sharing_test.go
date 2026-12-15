package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// memSharing is a Sharing over maps. Granting on claim goes through the same memDir the server reads roles from.
type memSharing struct {
	mu      sync.Mutex
	dir     *memDir
	invites map[string]string // email -> role (pending)
	claims  []string          // "user|email" for each ClaimInvites call
	last    map[string]string // what the last mutating call received
	err     error             // returned by every call when set
}

func (m *memSharing) ListMembers(_ context.Context, ws string) ([]MemberInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []MemberInfo
	for k, role := range m.dir.roles {
		if strings.HasPrefix(k, ws+"/") {
			out = append(out, MemberInfo{UserID: strings.TrimPrefix(k, ws+"/"), Role: role})
		}
	}
	return out, m.err
}
func (m *memSharing) ListInvites(_ context.Context, _ string) ([]InviteInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []InviteInfo
	for e, r := range m.invites {
		out = append(out, InviteInfo{Email: e, Role: r})
	}
	return out, m.err
}
func (m *memSharing) CreateInvite(_ context.Context, ws, email, role, by string) (InviteInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.last = map[string]string{"ws": ws, "email": email, "role": role, "by": by}
	if m.err != nil {
		return InviteInfo{}, m.err
	}
	m.invites[email] = role
	return InviteInfo{Email: email, Role: role}, nil
}
func (m *memSharing) DeleteInvite(_ context.Context, ws, email string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.last = map[string]string{"ws": ws, "email": email}
	return m.err
}
func (m *memSharing) SetMemberRole(_ context.Context, ws, user, role string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.last = map[string]string{"ws": ws, "user": user, "role": role}
	if m.err == nil {
		m.dir.mu.Lock()
		m.dir.roles[ws+"/"+user] = role
		m.dir.mu.Unlock()
	}
	return m.err
}
func (m *memSharing) RemoveMember(_ context.Context, ws, user string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.last = map[string]string{"ws": ws, "user": user}
	if m.err == nil {
		m.dir.mu.Lock()
		delete(m.dir.roles, ws+"/"+user)
		m.dir.mu.Unlock()
	}
	return m.err
}
func (m *memSharing) ClaimInvites(_ context.Context, user, email string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.claims = append(m.claims, user+"|"+email)
	if role, ok := m.invites[email]; ok {
		delete(m.invites, email)
		m.dir.mu.Lock()
		m.dir.roles[knownWS+"/"+user] = role
		m.dir.mu.Unlock()
	}
	return m.err
}
func (m *memSharing) claimCount() int { m.mu.Lock(); defer m.mu.Unlock(); return len(m.claims) }

func newSharingServer(t *testing.T) (*authEnv, *memSharing) {
	t.Helper()
	var ms *memSharing
	e := newAuthServer(t, func(c *Config) {
		ms = &memSharing{invites: map[string]string{}}
		c.Sharing = ms
	})
	ms.dir = e.dir
	return e, ms
}

func withEmail(addr string, verified any) func(jwt.MapClaims) {
	return func(m jwt.MapClaims) {
		m["email"] = addr
		if verified != nil {
			m["email_verified"] = verified
		}
	}
}

const origin = "http://localhost:5173"

func members(ws string) string { return "/api/workspaces/" + ws + "/members" }

func TestSharingRoutesAreOwnerOnlyAndDoNotConfirmForeignWorkspaces(t *testing.T) {
	e, _ := newSharingServer(t)
	inv := `{"email":"x@example.test","role":"viewer"}`
	other := "00000000-0000-4000-8000-000000000000"
	cases := []struct {
		name         string
		method, path string
		tok, body    string
		want         int
	}{
		{"no token", "POST", "/api/workspaces/" + knownWS + "/invites", "", inv, 401},
		{"owner invites", "POST", "/api/workspaces/" + knownWS + "/invites", token(t, uOwner, nil), inv, 201},
		{"editor cannot invite", "POST", "/api/workspaces/" + knownWS + "/invites", token(t, uEditor, nil), inv, 403},
		{"viewer cannot invite", "POST", "/api/workspaces/" + knownWS + "/invites", token(t, uViewer, nil), inv, 403},
		{"stranger gets 404, not 403", "POST", "/api/workspaces/" + knownWS + "/invites", token(t, uStranger, nil), inv, 404},
		{"unknown workspace 404", "POST", "/api/workspaces/" + other + "/invites", token(t, uOwner, nil), inv, 404},
		{"not a uuid 404", "POST", "/api/workspaces/nope/invites", token(t, uOwner, nil), inv, 404},
		{"editor cannot change a role", "PATCH", members(knownWS) + "/" + uViewer, token(t, uEditor, nil), `{"role":"editor"}`, 403},
		{"editor cannot remove", "DELETE", members(knownWS) + "/" + uViewer, token(t, uEditor, nil), "", 403},
		{"editor cannot withdraw an invite", "DELETE", "/api/workspaces/" + knownWS + "/invites/x@example.test", token(t, uEditor, nil), "", 403},
		{"owner changes a role", "PATCH", members(knownWS) + "/" + uViewer, token(t, uOwner, nil), `{"role":"editor"}`, 204},
		{"owner removes", "DELETE", members(knownWS) + "/" + uViewer, token(t, uOwner, nil), "", 204},
		{"owner withdraws", "DELETE", "/api/workspaces/" + knownWS + "/invites/x@example.test", token(t, uOwner, nil), "", 204},
		{"garbage body", "POST", "/api/workspaces/" + knownWS + "/invites", token(t, uOwner, nil), "not json", 400},
	}
	for _, tc := range cases {
		resp, body := api(t, e, tc.method, tc.path, tc.tok, "", tc.body)
		if resp.StatusCode != tc.want {
			t.Errorf("%s: status %d (%s), want %d", tc.name, resp.StatusCode, strings.TrimSpace(body), tc.want)
		}
	}
}

func TestTheInviterAndTheRoleReachTheDirectoryExactlyAsSent(t *testing.T) {
	e, ms := newSharingServer(t)
	resp, _ := api(t, e, "POST", "/api/workspaces/"+knownWS+"/invites", token(t, uOwner, nil), "", `{"email":"New@Example.test","role":"editor"}`)
	if resp.StatusCode != 201 {
		t.Fatal(resp.StatusCode)
	}
	if ms.last["by"] != uOwner || ms.last["ws"] != knownWS || ms.last["role"] != "editor" {
		t.Fatalf("directory received %+v", ms.last)
	}
}

func TestMembersListHidesPendingInvitesFromNonOwners(t *testing.T) {
	e, ms := newSharingServer(t)
	ms.invites["secret@example.test"] = "viewer"
	read := func(tok string) (int, []MemberInfo, []InviteInfo) {
		resp, body := api(t, e, "GET", members(knownWS), tok, "", "")
		var out struct {
			Members []MemberInfo
			Invites []InviteInfo
		}
		_ = json.Unmarshal([]byte(body), &out)
		return resp.StatusCode, out.Members, out.Invites
	}
	if st, m, i := read(token(t, uOwner, nil)); st != 200 || len(m) != 3 || len(i) != 1 {
		t.Errorf("owner: %d members=%d invites=%d", st, len(m), len(i))
	}
	for _, u := range []string{uEditor, uViewer} {
		st, m, i := read(token(t, u, nil))
		if st != 200 || len(m) != 3 || len(i) != 0 {
			t.Errorf("%s: %d members=%d invites=%d (invites must be hidden)", u, st, len(m), len(i))
		}
	}
	if st, _, _ := read(token(t, uStranger, nil)); st != 404 {
		t.Errorf("stranger: %d, want 404", st)
	}
}

func TestOnlyAVerifiedEmailClaimsInvites(t *testing.T) {
	cases := []struct {
		name      string
		mut       func(jwt.MapClaims)
		wantClaim bool
	}{
		{"verified top-level", withEmail("g@example.test", true), true},
		{"verified in user_metadata", func(m jwt.MapClaims) {
			m["email"] = "g@example.test"
			m["user_metadata"] = map[string]any{"email_verified": true}
		}, true},
		{"email case is folded", withEmail("  G@Example.TEST ", true), true},
		{"no verification claim", withEmail("g@example.test", nil), false},
		{"explicitly unverified", withEmail("g@example.test", false), false},
		{"verified as a string is not trusted", withEmail("g@example.test", "true"), false},
		{"no email at all", nil, false},
	}
	for _, tc := range cases {
		e, ms := newSharingServer(t)
		ms.invites["g@example.test"] = "viewer"
		resp, body := api(t, e, "GET", "/api/workspaces", token(t, uStranger, tc.mut), "", "")
		if resp.StatusCode != 200 {
			t.Errorf("%s: the token itself was refused: %d %s", tc.name, resp.StatusCode, body)
			continue
		}
		granted := e.dir.roles[knownWS+"/"+uStranger] == "viewer"
		if granted != tc.wantClaim || (ms.claimCount() > 0) != tc.wantClaim {
			t.Errorf("%s: granted=%v claims=%d, want claim=%v", tc.name, granted, ms.claimCount(), tc.wantClaim)
		}
	}
}

func TestOpeningASharedWorkspaceDirectlyClaimsTheInviteFirst(t *testing.T) {
	e, ms := newSharingServer(t)
	ms.invites["g@example.test"] = "editor" // an editor, because a viewer would not get the Step1 frame preamble() expects
	// Unverified: refused like any stranger.
	_, resp, err := e.dialWith(t, knownWS, "?token="+token(t, uStranger, withEmail("g@example.test", nil)), nil)
	if err == nil || status(resp) != http.StatusForbidden {
		t.Fatalf("unverified email: err=%v status=%d, want 403", err, status(resp))
	}
	// Verified: the invite is claimed and the socket opens.
	c, _, err := e.dialWith(t, knownWS, "?token="+token(t, uStranger, withEmail("g@example.test", true)), nil)
	if err != nil {
		t.Fatalf("verified email with an invite: %v", err)
	}
	preamble(t, c)
}

func TestMembersAndEditorsDoNotTriggerAClaimOnAnUpgrade(t *testing.T) {
	e, ms := newSharingServer(t)
	c, _, err := e.dialWith(t, knownWS, "?token="+token(t, uEditor, withEmail("ed@example.test", true)), nil)
	if err != nil {
		t.Fatal(err)
	}
	preamble(t, c)
	if n := ms.claimCount(); n != 0 {
		t.Fatalf("%d claim queries for an existing member's connection (extra database work per connect)", n)
	}
}

func TestSharingErrorsMapToStatusesAndNeverLogTheEmail(t *testing.T) {
	cases := []struct {
		err  error
		want int
	}{
		{ErrInvalidInvite, 400}, {ErrNotFound, 404}, {ErrAlreadyMember, 409}, {ErrInviteLimit, 409},
		{ErrOwnerFixed, 409}, {errors.New("db down: secret@example.test"), 503},
	}
	for _, tc := range cases {
		e, ms := newSharingServer(t)
		ms.err = tc.err
		resp, _ := api(t, e, "POST", "/api/workspaces/"+knownWS+"/invites", token(t, uOwner, nil), "", `{"email":"secret@example.test","role":"viewer"}`)
		if resp.StatusCode != tc.want {
			t.Errorf("%v -> %d, want %d", tc.err, resp.StatusCode, tc.want)
		}
	}
	// A failing claim must not fail the request, and the address must not be logged.
	e, ms := newSharingServer(t)
	ms.err = errors.New("boom")
	resp, _ := api(t, e, "GET", "/api/workspaces", token(t, uStranger, withEmail("pii@example.test", true)), "", "")
	if resp.StatusCode != 200 {
		t.Errorf("list failed because the claim failed: %d", resp.StatusCode)
	}
	if strings.Contains(e.log.String(), "pii@example.test") {
		t.Errorf("an email address was logged: %s", e.log.String())
	}
}

func TestPreflightAllowsPatchAndDeleteForSharingRoutes(t *testing.T) {
	e, _ := newSharingServer(t)
	req, _ := http.NewRequest("OPTIONS", e.ts.URL+members(knownWS)+"/"+uViewer, nil)
	req.Header.Set("Origin", origin)
	req.Header.Set("Access-Control-Request-Method", "PATCH")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	allow := resp.Header.Get("Access-Control-Allow-Methods")
	if resp.StatusCode != 204 || !strings.Contains(allow, "PATCH") || !strings.Contains(allow, "DELETE") {
		t.Fatalf("preflight: %d %q", resp.StatusCode, allow)
	}
}

func TestWithoutSharingConfiguredThereAreNoSharingRoutesAndNothingIsClaimed(t *testing.T) {
	e := newAuthServer(t, nil)
	resp, _ := api(t, e, "GET", members(knownWS), token(t, uOwner, nil), "", "")
	if resp.StatusCode != 404 && resp.StatusCode != 405 {
		t.Fatalf("members route exists without Sharing: %d", resp.StatusCode)
	}
	if resp, _ := api(t, e, "GET", "/api/workspaces", token(t, uOwner, withEmail("a@example.test", true)), "", ""); resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode)
	}
}

func TestSharingNeedsAuthentication(t *testing.T) {
	cfg := testConfig(func(c *Config) { c.Sharing = &memSharing{} })
	if err := cfg.Validate(); err == nil {
		t.Fatal("Sharing without Auth was accepted")
	}
	_ = time.Second
}
