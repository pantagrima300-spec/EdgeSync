package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"edgesync/server/internal/auth"
	"edgesync/server/internal/hub"
)

// Directory answers "who may do what" and owns workspace creation. cmd/relay adapts storage.Store
// to it; tests use a map. It is only consulted when Config.Auth is set.
type Directory interface {
	// Role is the user's role in the workspace ("owner", "editor", "viewer") or "" for a non-member.
	Role(ctx context.Context, workspaceID, userID string) (string, error)
	// CreateWorkspace creates a workspace the user owns and returns its id.
	CreateWorkspace(ctx context.Context, ownerID, title string) (string, error)
	// ListWorkspaces returns the workspaces the user belongs to.
	ListWorkspaces(ctx context.Context, userID string) ([]WorkspaceInfo, error)
}

// RoleLister is an optional extra for a Directory: the roles of several users in one workspace with one query.
// With it the relay can periodically re-check who is connected (see sweep.go).
type RoleLister interface {
	Roles(ctx context.Context, workspaceID string, userIDs []string) (map[string]string, error)
}

// WorkspaceInfo is one entry of GET /api/workspaces.
type WorkspaceInfo struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	Role      string    `json:"role"`
	CreatedAt time.Time `json:"created_at"`
}

// ErrInvalidTitle is what a Directory returns for a title it rejects (answered with HTTP 400).
var ErrInvalidTitle = errors.New("server: invalid workspace title")

const (
	roleOwner  = "owner"
	roleEditor = "editor"
)

// bearerToken extracts the token from an Authorization header.
func bearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if len(h) > 7 && strings.EqualFold(h[:7], "Bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}

// authenticate verifies the request's token and writes the refusal itself. It returns the claims and
// true on success. The token is NEVER logged: only that authentication failed.
func (s *Server) authenticate(w http.ResponseWriter, token string) (auth.Claims, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	claims, err := s.cfg.Auth.Verify(ctx, token)
	switch {
	case err == nil:
		return claims, true
	case errors.Is(err, auth.ErrKeysUnavailable):
		s.log.Warn("cannot verify tokens: signing keys unavailable")
		http.Error(w, "authentication temporarily unavailable", http.StatusServiceUnavailable)
	default:
		w.Header().Set("WWW-Authenticate", `Bearer realm="edgesync"`)
		http.Error(w, "authentication required", http.StatusUnauthorized)
	}
	return auth.Claims{}, false
}

// roleOf asks the directory and writes a 503 itself on failure. ok is false when a response was written.
func (s *Server) roleOf(w http.ResponseWriter, r *http.Request, workspaceID, userID string) (role string, ok bool) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	role, err := s.cfg.Directory.Role(ctx, workspaceID, userID)
	if err != nil {
		s.log.Warn("membership lookup failed", "err", err.Error())
		http.Error(w, "membership check unavailable", http.StatusServiceUnavailable)
		return "", false
	}
	return role, true
}

// cors applies the origin policy to an /api request and answers a preflight. It returns false when the
// request is finished (refused or preflight answered).
func (s *Server) cors(w http.ResponseWriter, r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin != "" {
		if !s.originAllowed(r) {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return false
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Add("Vary", "Origin")
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		w.Header().Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
		return false
	}
	return true
}

func (s *Server) handlePreflight(w http.ResponseWriter, r *http.Request) { s.cors(w, r) }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// handleListWorkspaces: GET /api/workspaces
func (s *Server) handleListWorkspaces(w http.ResponseWriter, r *http.Request) {
	if !s.cors(w, r) {
		return
	}
	claims, ok := s.authenticate(w, bearerToken(r))
	if !ok {
		return
	}
	s.claimFor(r.Context(), claims) // an invite for this verified email becomes access now
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	list, err := s.cfg.Directory.ListWorkspaces(ctx, claims.Subject)
	if err != nil {
		s.log.Warn("listing workspaces failed", "err", err.Error())
		http.Error(w, "storage unavailable", http.StatusServiceUnavailable)
		return
	}
	if list == nil {
		list = []WorkspaceInfo{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"workspaces": list})
}

// handleCreateWorkspace: POST /api/workspaces  {"title": "..."}  -> 201 {id, title, role}
func (s *Server) handleCreateWorkspace(w http.ResponseWriter, r *http.Request) {
	if !s.cors(w, r) {
		return
	}
	claims, ok := s.authenticate(w, bearerToken(r))
	if !ok {
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<10))
	var req struct {
		Title string `json:"title"`
	}
	if err != nil || json.Unmarshal(body, &req) != nil {
		http.Error(w, "expected JSON like {\"title\":\"...\"}", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	id, err := s.cfg.Directory.CreateWorkspace(ctx, claims.Subject, req.Title)
	switch {
	case err == nil:
		writeJSON(w, http.StatusCreated, WorkspaceInfo{ID: id, Title: req.Title, Role: roleOwner, CreatedAt: time.Now().UTC()})
	case errors.Is(err, ErrInvalidTitle):
		http.Error(w, "title must be 1 to 200 characters", http.StatusBadRequest)
	default:
		s.log.Warn("creating a workspace failed", "err", err.Error())
		http.Error(w, "storage unavailable", http.StatusServiceUnavailable)
	}
}

// admit decides whether a WebSocket upgrade may proceed when authentication is on. It writes the refusal
// itself and returns the hub access on success.
func (s *Server) admit(w http.ResponseWriter, r *http.Request, workspaceID string) (hub.Access, bool) {
	token := r.URL.Query().Get("token")
	if token == "" {
		token = bearerToken(r)
	}
	claims, ok := s.authenticate(w, token)
	if !ok {
		s.log.Info("connection refused", "workspace", workspaceID, "remote", r.RemoteAddr, "reason", "authentication")
		return hub.Access{}, false
	}
	role, ok := s.roleOf(w, r, workspaceID, claims.Subject)
	if !ok {
		return hub.Access{}, false
	}
	if role == "" && s.cfg.Sharing != nil && claims.Email != "" {
		// Opening a shared link before the picker was loaded: claim, then look again.
		s.claimFor(r.Context(), claims)
		if role, ok = s.roleOf(w, r, workspaceID, claims.Subject); !ok {
			return hub.Access{}, false
		}
	}
	if role == "" {
		// Distinguish "no such workspace" from "not yours", as the plan says: an ordinary 404 / 403.
		pre, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		err := s.hub.Preflight(pre, workspaceID)
		cancel()
		if errors.Is(err, hub.ErrWorkspaceNotFound) {
			http.Error(w, "workspace not found", http.StatusNotFound)
		} else {
			s.log.Info("connection refused", "workspace", workspaceID, "remote", r.RemoteAddr, "reason", "not a member")
			http.Error(w, "not a member of this workspace", http.StatusForbidden)
		}
		return hub.Access{}, false
	}
	return hub.Access{Role: role, Expires: claims.Expires, UserID: claims.Subject}, true
}

// canWrite reports whether a role may upload snapshots.
func canWrite(role string) bool { return role == roleOwner || role == roleEditor }
