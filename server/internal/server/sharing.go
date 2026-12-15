package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"edgesync/server/internal/auth"
)

// Sharing manages who has access to a workspace. cmd/relay adapts storage.Store to it; tests use a map.
// Optional: without it the sharing routes do not exist and invites are never claimed.
type Sharing interface {
	ListMembers(ctx context.Context, workspaceID string) ([]MemberInfo, error)
	ListInvites(ctx context.Context, workspaceID string) ([]InviteInfo, error)
	CreateInvite(ctx context.Context, workspaceID, email, role, invitedBy string) (InviteInfo, error)
	DeleteInvite(ctx context.Context, workspaceID, email string) error
	SetMemberRole(ctx context.Context, workspaceID, userID, role string) error
	RemoveMember(ctx context.Context, workspaceID, userID string) error
	// ClaimInvites grants the user every pending invite for email. Only called with a VERIFIED email.
	ClaimInvites(ctx context.Context, userID, email string) error
}

// MemberInfo is one entry of GET /api/workspaces/{id}/members.
type MemberInfo struct {
	UserID string `json:"user_id"`
	Email  string `json:"email,omitempty"`
	Role   string `json:"role"`
}

// InviteInfo is a pending invite.
type InviteInfo struct {
	Email     string    `json:"email"`
	Role      string    `json:"role"`
	CreatedAt time.Time `json:"created_at"`
}

// What a Sharing implementation returns for the cases the API answers with a specific status.
var (
	ErrInvalidInvite = errors.New("server: invalid email or role")       // 400
	ErrInviteLimit   = errors.New("server: too many pending invites")    // 409
	ErrAlreadyMember = errors.New("server: already a member")            // 409
	ErrNotFound      = errors.New("server: no such member or invite")    // 404
	ErrOwnerFixed    = errors.New("server: the owner cannot be changed") // 409
)

// claimFor converts pending invites into access for a signed-in user whose email is verified. A failure
// is logged and otherwise ignored: the caller's own request must not fail because of it.
func (s *Server) claimFor(ctx context.Context, c auth.Claims) {
	if s.cfg.Sharing == nil || c.Email == "" {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := s.cfg.Sharing.ClaimInvites(ctx, c.Subject, c.Email); err != nil {
		s.log.Warn("claiming invites failed", "err", err.Error()) // never the email: it is personal data
	}
}

// sharingRequest does the checks every sharing route needs: CORS, token, a UUID workspace id and the
// caller's role. A non-member gets 404 (the API does not confirm that a workspace exists), a member who
// is not an owner gets 403 when ownerOnly. ok is false when a response was written.
func (s *Server) sharingRequest(w http.ResponseWriter, r *http.Request, ownerOnly bool) (c auth.Claims, ws, role string, ok bool) {
	if !s.cors(w, r) {
		return
	}
	c, ok = s.authenticate(w, bearerToken(r))
	if !ok {
		return
	}
	ok = false
	ws = r.PathValue("workspaceId")
	if !uuidPattern.MatchString(ws) {
		http.Error(w, "workspace not found", http.StatusNotFound)
		return
	}
	role, good := s.roleOf(w, r, ws, c.Subject)
	if !good {
		return
	}
	if role == "" {
		http.Error(w, "workspace not found", http.StatusNotFound)
		return
	}
	if ownerOnly && role != roleOwner {
		http.Error(w, "only the owner can do that", http.StatusForbidden)
		return
	}
	return c, ws, role, true
}

func (s *Server) sharingError(w http.ResponseWriter, err error, what string) {
	switch {
	case errors.Is(err, ErrInvalidInvite):
		http.Error(w, "enter a valid email address and a role of editor or viewer", http.StatusBadRequest)
	case errors.Is(err, ErrNotFound):
		http.Error(w, "not found", http.StatusNotFound)
	case errors.Is(err, ErrAlreadyMember):
		http.Error(w, "that person already has access", http.StatusConflict)
	case errors.Is(err, ErrInviteLimit):
		http.Error(w, "too many pending invites", http.StatusConflict)
	case errors.Is(err, ErrOwnerFixed):
		http.Error(w, "the owner's access cannot be changed", http.StatusConflict)
	default:
		s.log.Warn(what+" failed", "err", err.Error())
		http.Error(w, "storage unavailable", http.StatusServiceUnavailable)
	}
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<10))
	if err != nil || json.Unmarshal(body, v) != nil {
		http.Error(w, "expected a small JSON object", http.StatusBadRequest)
		return false
	}
	return true
}

// revoke tells the hub that a user's access changed, AFTER the database change committed, so a connection
// that reconnects at once is judged by the new state. It is best effort: the periodic sweep is the backstop.
func (s *Server) revoke(ctx context.Context, workspaceID, userID, role string) {
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if n := s.hub.Revoke(rctx, workspaceID, userID, role); n > 0 {
		s.log.Info("closed connections after an access change", "workspace", workspaceID, "closed", n)
	}
}

// handleListMembers: GET /api/workspaces/{id}/members -> {members, invites}. Any member may list the
// members; only the owner sees the pending invites (they hold other people's email addresses).
func (s *Server) handleListMembers(w http.ResponseWriter, r *http.Request) {
	_, ws, role, ok := s.sharingRequest(w, r, false)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	members, err := s.cfg.Sharing.ListMembers(ctx, ws)
	var invites []InviteInfo
	if err == nil && role == roleOwner {
		invites, err = s.cfg.Sharing.ListInvites(ctx, ws)
	}
	if err != nil {
		s.sharingError(w, err, "listing members")
		return
	}
	if members == nil {
		members = []MemberInfo{}
	}
	if invites == nil {
		invites = []InviteInfo{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": members, "invites": invites})
}

// handleCreateInvite: POST /api/workspaces/{id}/invites {"email","role"} -> 201 (owner only)
func (s *Server) handleCreateInvite(w http.ResponseWriter, r *http.Request) {
	c, ws, _, ok := s.sharingRequest(w, r, true)
	if !ok {
		return
	}
	var req struct{ Email, Role string }
	if !readJSON(w, r, &req) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	inv, err := s.cfg.Sharing.CreateInvite(ctx, ws, req.Email, req.Role, c.Subject)
	if err != nil {
		s.sharingError(w, err, "creating an invite")
		return
	}
	writeJSON(w, http.StatusCreated, inv)
}

// handleDeleteInvite: DELETE /api/workspaces/{id}/invites/{email} (owner only)
func (s *Server) handleDeleteInvite(w http.ResponseWriter, r *http.Request) {
	_, ws, _, ok := s.sharingRequest(w, r, true)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if err := s.cfg.Sharing.DeleteInvite(ctx, ws, r.PathValue("email")); err != nil {
		s.sharingError(w, err, "deleting an invite")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleSetRole: PATCH /api/workspaces/{id}/members/{userId} {"role"} (owner only)
func (s *Server) handleSetRole(w http.ResponseWriter, r *http.Request) {
	_, ws, _, ok := s.sharingRequest(w, r, true)
	if !ok {
		return
	}
	var req struct{ Role string }
	if !readJSON(w, r, &req) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if err := s.cfg.Sharing.SetMemberRole(ctx, ws, r.PathValue("userId"), req.Role); err != nil {
		s.sharingError(w, err, "changing a role")
		return
	}
	s.revoke(r.Context(), ws, r.PathValue("userId"), req.Role)
	w.WriteHeader(http.StatusNoContent)
}

// handleRemoveMember: DELETE /api/workspaces/{id}/members/{userId} (owner only). The member keeps any
// open connection until it next reconnects or its token expires: there is no live revocation yet.
func (s *Server) handleRemoveMember(w http.ResponseWriter, r *http.Request) {
	_, ws, _, ok := s.sharingRequest(w, r, true)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if err := s.cfg.Sharing.RemoveMember(ctx, ws, r.PathValue("userId")); err != nil {
		s.sharingError(w, err, "removing a member")
		return
	}
	s.revoke(r.Context(), ws, r.PathValue("userId"), "")
	w.WriteHeader(http.StatusNoContent)
}
