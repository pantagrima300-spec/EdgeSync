package server

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"edgesync/server/internal/hub"
	"edgesync/server/internal/protocol"
)

// snapshotTokenLen is the size of a compaction request token (see hub/compact.go).
const snapshotTokenLen = 16

// handleSnapshot accepts a client's compaction upload.
//
//	POST /api/workspaces/{id}/snapshot      Content-Type: text/plain (so browsers send it without a preflight)
//	body = token (16 bytes) | varuint(len(vector)) | vector | state
//
// The token, not the URL, authorizes the upload: only the peer that received the relay's barrier
// frame has it. Answers: 200 stored, 400 malformed, 403 origin, 409 no matching request (unknown,
// expired or already used token), 413 too large, 422 snapshot refused, 503 store trouble.
func (s *Server) handleSnapshot(w http.ResponseWriter, r *http.Request) {
	if !s.originAllowed(r) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	if o := r.Header.Get("Origin"); o != "" {
		w.Header().Set("Access-Control-Allow-Origin", o)
		w.Header().Add("Vary", "Origin")
	}
	w.Header().Set("Cache-Control", "no-store")

	id := r.PathValue("workspaceId")
	if !uuidPattern.MatchString(id) {
		http.Error(w, "workspace id must be a UUID", http.StatusBadRequest)
		return
	}
	limit := int64(s.cfg.Hub.MaxSnapshotBytes) + 1<<10
	// A slow uploader must not hold a connection forever (the server has no global read timeout).
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(60 * time.Second))
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			http.Error(w, "snapshot too large", http.StatusRequestEntityTooLarge)
		} else {
			http.Error(w, "could not read body", http.StatusBadRequest)
		}
		return
	}
	token, vector, state, ok := splitSnapshotBody(body)
	if !ok {
		http.Error(w, "malformed snapshot body", http.StatusBadRequest)
		return
	}

	err = s.hub.Compact(r.Context(), id, token, state, vector)
	switch {
	case err == nil:
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	case errors.Is(err, hub.ErrNoBarrier):
		http.Error(w, "no matching compaction request", http.StatusConflict)
	case errors.Is(err, hub.ErrSnapshotRejected):
		http.Error(w, "snapshot refused", http.StatusUnprocessableEntity)
	default:
		s.log.Warn("snapshot upload failed", "workspace", id, "err", err.Error())
		http.Error(w, "storage unavailable", http.StatusServiceUnavailable)
	}
}

func splitSnapshotBody(b []byte) (token, vector, state []byte, ok bool) {
	if len(b) < snapshotTokenLen+1 {
		return nil, nil, nil, false
	}
	token, rest := b[:snapshotTokenLen], b[snapshotTokenLen:]
	n, used, err := protocol.ReadVarUint(rest)
	if err != nil || n == 0 || n > uint64(len(rest)-used) {
		return nil, nil, nil, false
	}
	vector = rest[used : used+int(n)]
	state = rest[used+int(n):]
	return token, vector, state, len(state) > 0
}

// originAllowed applies the WebSocket origin policy to the upload: no Origin header (not a
// browser), the request's own host, or a configured pattern.
func (s *Server) originAllowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	for _, p := range s.cfg.AllowedOrigins {
		if ok, _ := path.Match(strings.ToLower(p), strings.ToLower(u.Host)); ok {
			return true
		}
	}
	return false
}
