// Package server is the HTTP/WebSocket front door of the relay: it upgrades connections,
// enforces transport-level policy (origin, read limit, liveness pings) and hands each
// connection to the hub. It contains no sync logic.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"edgesync/server/internal/hub"
)

var workspaceIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// With persistence the id is a database key: a canonical lowercase UUID.
var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Server wires the hub to HTTP.
type Server struct {
	cfg      Config
	hub      *hub.Hub
	log      *slog.Logger
	draining atomic.Bool
}

// New validates cfg and builds a server. The returned Server is ready to serve through
// Handler (e.g. httptest) or Run.
func New(cfg Config, log *slog.Logger) (*Server, error) {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	// BEFORE Validate: it fills every zero hub field, including a discard logger, after which this
	// default would never apply and every room-level log line would be lost.
	if cfg.Hub.Logger == nil {
		cfg.Hub.Logger = log
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &Server{cfg: cfg, hub: hub.New(cfg.Hub), log: log}, nil
}

// Hub exposes the hub (stats, shutdown) to callers and tests.
func (s *Server) Hub() *hub.Hub { return s.hub }

// Drain makes /healthz report 503 and refuses new upgrades. Run calls it first on shutdown
// so load balancers stop routing here before connections are closed.
func (s *Server) Drain() { s.draining.Store(true) }

// Handler returns the HTTP routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ws/{workspaceId}", s.handleWS)
	mux.HandleFunc("GET /healthz", s.handleHealth)
	if s.hub.CompactionEnabled() {
		mux.HandleFunc("POST /api/workspaces/{workspaceId}/snapshot", s.handleSnapshot)
		mux.HandleFunc("OPTIONS /api/workspaces/{workspaceId}/snapshot", s.handlePreflight)
	}
	if s.cfg.Auth != nil {
		mux.HandleFunc("GET /api/workspaces", s.handleListWorkspaces)
		mux.HandleFunc("POST /api/workspaces", s.handleCreateWorkspace)
		mux.HandleFunc("OPTIONS /api/workspaces", s.handlePreflight)
		if s.cfg.Sharing != nil {
			mux.HandleFunc("GET /api/workspaces/{workspaceId}/members", s.handleListMembers)
			mux.HandleFunc("POST /api/workspaces/{workspaceId}/invites", s.handleCreateInvite)
			mux.HandleFunc("DELETE /api/workspaces/{workspaceId}/invites/{email}", s.handleDeleteInvite)
			mux.HandleFunc("PATCH /api/workspaces/{workspaceId}/members/{userId}", s.handleSetRole)
			mux.HandleFunc("DELETE /api/workspaces/{workspaceId}/members/{userId}", s.handleRemoveMember)
			mux.HandleFunc("OPTIONS /api/workspaces/{workspaceId}/members", s.handlePreflight)
			mux.HandleFunc("OPTIONS /api/workspaces/{workspaceId}/members/{userId}", s.handlePreflight)
			mux.HandleFunc("OPTIONS /api/workspaces/{workspaceId}/invites", s.handlePreflight)
			mux.HandleFunc("OPTIONS /api/workspaces/{workspaceId}/invites/{email}", s.handlePreflight)
		}
	}
	return mux
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("workspaceId")
	if !workspaceIDPattern.MatchString(id) {
		http.Error(w, "invalid workspace id", http.StatusBadRequest)
		return
	}
	if s.hub.PersistenceEnabled() && !uuidPattern.MatchString(id) {
		http.Error(w, "workspace id must be a UUID", http.StatusBadRequest)
		return
	}
	if s.draining.Load() {
		http.Error(w, "shutting down", http.StatusServiceUnavailable)
		return
	}
	// Who is this, and what may they do here? Decided BEFORE upgrading, so a refusal is an ordinary HTTP
	// status (401 / 403 / 404 / 503) and no room is created for a stranger.
	var access hub.Access
	if s.cfg.Auth != nil {
		var ok bool
		if access, ok = s.admit(w, r, id); !ok {
			return
		}
	} else {
		// Does the workspace exist? A wrong id is an ordinary HTTP 404 and no room is created for it.
		pre, cancelPre := context.WithTimeout(r.Context(), 3*time.Second)
		preErr := s.hub.Preflight(pre, id)
		cancelPre()
		switch {
		case errors.Is(preErr, hub.ErrWorkspaceNotFound):
			http.Error(w, "workspace not found", http.StatusNotFound)
			return
		case preErr != nil:
			http.Error(w, "workspace storage unavailable", http.StatusServiceUnavailable)
			return
		}
	}

	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: s.cfg.AllowedOrigins,
		// Compression stays off (the library default): it costs CPU and memory per
		// connection, and Yjs updates are already compact binary.
	})
	if err != nil {
		// Accept has already written the HTTP error (403 for a bad origin, 400 for a
		// malformed upgrade). The URL is deliberately not logged: M4 puts a JWT in it.
		s.log.Warn("websocket upgrade refused", "remote", r.RemoteAddr, "err", err.Error())
		return
	}
	// The library's default read limit is 32 KiB, far below a full-state upload.
	c.SetReadLimit(int64(s.cfg.Hub.MaxFrameBytes))

	// ctx lives as long as this handler. (After the connection is hijacked, net/http only
	// cancels the request context when the handler returns.)
	ctx, cancel := context.WithCancel(r.Context())
	var pinger sync.WaitGroup
	pinger.Add(1)
	go func() {
		defer pinger.Done()
		s.pingLoop(ctx, c)
	}()

	s.log.Info("peer connected", "workspace", id, "remote", r.RemoteAddr)
	conn := &wsConn{c: c, closeTimeout: s.cfg.CloseTimeout}
	err = s.hub.ServeAs(ctx, id, conn, access)

	cancel()
	pinger.Wait() // no goroutine of this connection outlives the handler
	s.logServeEnd(id, r.RemoteAddr, err)
}

func (s *Server) logServeEnd(id, remote string, err error) {
	var ce *hub.CloseError
	switch {
	case err == nil:
		s.log.Info("peer disconnected", "workspace", id, "remote", remote)
	case errors.As(err, &ce):
		s.log.Info("peer closed by relay", "workspace", id, "remote", remote, "code", ce.Code, "reason", ce.Reason)
	default:
		s.log.Warn("peer refused", "workspace", id, "remote", remote, "err", err.Error())
	}
}

// pingLoop drops peers that stop answering. coder's Ping only completes while another
// goroutine is reading, which the hub's reader always is.
func (s *Server) pingLoop(ctx context.Context, c *websocket.Conn) {
	ticker := time.NewTicker(s.cfg.PingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pctx, cancel := context.WithTimeout(ctx, s.cfg.PongTimeout)
			err := c.Ping(pctx)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					s.log.Info("peer stopped answering pings; dropping")
					_ = c.CloseNow() // makes the hub's blocked Read return, unwinding the peer
				}
				return
			}
		}
	}
}

type healthResponse struct {
	Status     string `json:"status"`
	Rooms      int64  `json:"rooms"`
	Peers      int64  `json:"peers"`
	FramesIn   int64  `json:"frames_in"`
	FramesOut  int64  `json:"frames_out"`
	Kicks      int64  `json:"kicks"`
	Rejected   int64  `json:"rejected"`
	Duplicates int64  `json:"duplicates"`

	// Persistence: "off" (in-memory relay), "ok", "degraded" (some room is retrying writes) or
	// "unavailable" (the database does not answer a ping).
	Persistence    string `json:"persistence"`
	Persisted      int64  `json:"persisted_updates"`
	PersistErrors  int64  `json:"persist_errors"`
	PersistDropped int64  `json:"persist_dropped"`
	Pending        int64  `json:"pending_updates"`
	ViewerWrites   int64  `json:"viewer_writes_dropped"`
	Auth           string `json:"auth"`
	Revoked        int64  `json:"revoked_connections"`
	Barriers       int64  `json:"compaction_requests"`
	Compactions    int64  `json:"compactions"`
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	st := s.hub.Stats()
	resp := healthResponse{
		Status: "ok", Rooms: st.Rooms, Peers: st.Peers,
		FramesIn: st.FramesIn, FramesOut: st.FramesOut,
		Kicks: st.Kicks, Rejected: st.Rejected, Duplicates: st.Duplicates,
		Persistence: "off", Persisted: st.Persisted, PersistErrors: st.PersistErrors,
		PersistDropped: st.PersistDropped, Pending: st.Pending,
		Barriers: st.Barriers, Compactions: st.Compactions, ViewerWrites: st.ViewerWrites, Revoked: st.Revoked, Auth: "off",
	}
	if s.cfg.Auth != nil {
		resp.Auth = "on"
	}
	if s.hub.PersistenceEnabled() {
		ping, cancel := context.WithTimeout(r.Context(), time.Second)
		err := s.hub.StoreHealth(ping)
		cancel()
		switch {
		case err != nil:
			resp.Persistence = "unavailable"
		case st.Degraded > 0:
			resp.Persistence = "degraded"
		default:
			resp.Persistence = "ok"
		}
	}
	code := http.StatusOK
	if s.draining.Load() {
		resp.Status, code = "shutting_down", http.StatusServiceUnavailable
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(resp)
}

// Run serves on ln until ctx is cancelled, then shuts down gracefully:
//  1. /healthz flips to 503 and new upgrades are refused;
//  2. the listener closes (upgraded connections are hijacked, so net/http does not wait for them);
//  3. the hub closes every peer with 1001 and waits, bounded by ShutdownTimeout.
//
// It returns nil after a clean shutdown.
func (s *Server) Run(ctx context.Context, ln net.Listener) error {
	srv := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 5 * time.Second, // slowloris protection
		MaxHeaderBytes:    16 << 10,
		IdleTimeout:       60 * time.Second,
		ErrorLog:          slog.NewLogLogger(s.log.Handler(), slog.LevelWarn),
		// No WriteTimeout: upgraded connections are long-lived, and the hub applies its
		// own per-write deadline.
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()

	if _, ok := s.cfg.Directory.(RoleLister); ok && s.cfg.Auth != nil && s.cfg.SweepInterval > 0 {
		sweepCtx, stopSweep := context.WithCancel(ctx)
		swept := make(chan struct{})
		go func() { defer close(swept); s.sweepLoop(sweepCtx, s.cfg.SweepInterval) }()
		defer func() { stopSweep(); <-swept }()
	}

	select {
	case err := <-serveErr:
		return err // the listener failed before any shutdown was requested
	case <-ctx.Done():
	}

	s.log.Info("shutting down")
	s.Drain()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), s.cfg.ShutdownTimeout)
	defer cancel()
	httpErr := srv.Shutdown(shutdownCtx)
	hubErr := s.hub.Shutdown(shutdownCtx)
	if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
		httpErr = errors.Join(httpErr, err)
	}
	return errors.Join(httpErr, hubErr)
}
