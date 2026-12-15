package hub

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"
)

// Hub routes connections to per-workspace rooms.
type Hub struct {
	cfg   Config
	stats stats

	mu      sync.Mutex // guards rooms and closing; never held while waiting on a room
	rooms   map[string]*room
	closing bool

	serving sync.WaitGroup // one count per active Serve call
	roomsWG sync.WaitGroup // one count per running room goroutine
}

// New creates a hub. Zero Config fields take their defaults.
func New(cfg Config) *Hub {
	c := cfg.WithDefaults()
	if c.Logger == nil {
		c.Logger = slog.New(slog.DiscardHandler)
	}
	return &Hub{cfg: c, rooms: make(map[string]*room)}
}

// PersistenceEnabled reports whether rooms are backed by a Store.
func (h *Hub) PersistenceEnabled() bool { return h.cfg.Store != nil }

// Preflight is the cheap check a server makes BEFORE upgrading a connection: does the workspace
// exist? It returns nil when persistence is off. Errors are ErrWorkspaceNotFound or
// ErrStoreUnavailable.
func (h *Hub) Preflight(ctx context.Context, workspaceID string) error {
	if h.cfg.Store == nil {
		return nil
	}
	ok, err := h.cfg.Store.Exists(ctx, workspaceID)
	if err != nil {
		h.cfg.Logger.Warn("workspace lookup failed", "workspace", workspaceID, "err", err)
		return ErrStoreUnavailable
	}
	if !ok {
		return ErrWorkspaceNotFound
	}
	return nil
}

// StoreHealth pings the store (nil when persistence is off).
func (h *Hub) StoreHealth(ctx context.Context) error {
	if h.cfg.Store == nil {
		return nil
	}
	return h.cfg.Store.Ping(ctx)
}

// Revoke applies a change of access to the live connections of one user in one workspace. role is the
// user's role NOW: "" means removed, which kicks every connection of theirs with CloseAccessRemoved; a
// role that changes what the connection may do (viewer vs writer) closes it with CloseRoleChanged so the
// client reconnects under the right rights; an unchanged role does nothing. It returns how many
// connections it closed. Call it AFTER the database change is committed. It never blocks on a stuck room:
// it gives up when ctx ends.
func (h *Hub) Revoke(ctx context.Context, workspaceID, userID, role string) int {
	if userID == "" {
		return 0
	}
	h.mu.Lock()
	r := h.rooms[workspaceID]
	h.mu.Unlock()
	if r == nil {
		return 0
	}
	req := &revokeReq{user: userID, role: role, reply: make(chan int, 1)}
	select {
	case r.events <- event{kind: evRevoke, revoke: req}:
	case <-r.done:
		return 0
	case <-ctx.Done():
		return 0
	}
	select {
	case n := <-req.reply:
		return n
	case <-r.done:
		return 0
	case <-ctx.Done():
		return 0
	}
}

// LiveRooms lists the workspaces that currently have a room.
func (h *Hub) LiveRooms() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	ids := make([]string, 0, len(h.rooms))
	for id := range h.rooms {
		ids = append(ids, id)
	}
	return ids
}

// Occupants returns the distinct authenticated users connected to a workspace right now. A room that is gone
// or does not answer in time yields nil.
func (h *Hub) Occupants(ctx context.Context, workspaceID string) []string {
	h.mu.Lock()
	r := h.rooms[workspaceID]
	h.mu.Unlock()
	if r == nil {
		return nil
	}
	reply := make(chan []string, 1)
	select {
	case r.events <- event{kind: evOccupants, occupants: reply}:
	case <-r.done:
		return nil
	case <-ctx.Done():
		return nil
	}
	select {
	case u := <-reply:
		return u
	case <-r.done:
		return nil
	case <-ctx.Done():
		return nil
	}
}

// Stats returns a snapshot of the hub's counters.
func (h *Hub) Stats() StatsSnapshot { return h.stats.snapshot() }

// Serve runs one connection to completion and then closes it. It blocks until the peer
// has disconnected (or been disconnected) and BOTH of its goroutines have exited, so
// callers can rely on "Serve returned => nothing of this connection is still running".
//
// The returned error is non-nil only when the hub ended the connection (join refused, or
// a policy kick such as a slow consumer); an ordinary client disconnect returns nil.
func (h *Hub) Serve(ctx context.Context, workspaceID string, conn Conn) error {
	return h.ServeAs(ctx, workspaceID, conn, Access{})
}

// Role names the hub understands. Anything else (including "") means "may write".
const RoleViewer = "viewer"

// Access is what the transport layer decided about a connection before handing it over.
type Access struct {
	// Role is "viewer" for read-only access; any other value (or "") may write.
	Role string
	// Expires, when set, closes the connection with CloseTokenExpired at that instant: a socket must
	// not outlive the token that authorized it.
	Expires time.Time
	// UserID identifies the person, so Revoke can find their connections. "" (unauthenticated mode)
	// is never matched by Revoke.
	UserID string
}

// ServeAs is Serve for an authenticated connection.
func (h *Hub) ServeAs(ctx context.Context, workspaceID string, conn Conn, acc Access) error {
	h.mu.Lock()
	if h.closing {
		h.mu.Unlock()
		_ = conn.Close(CloseGoingAway, "server shutting down")
		return ErrShuttingDown
	}
	h.serving.Add(1) // under mu, so Shutdown cannot Wait between the check and the Add
	h.mu.Unlock()
	defer h.serving.Done()

	p := newPeer(ctx, conn, &h.cfg, &h.stats)
	defer p.cancel(nil)
	p.viewer = acc.Role == RoleViewer
	p.user = acc.UserID
	if !acc.Expires.IsZero() {
		expiry := time.AfterFunc(time.Until(acc.Expires), func() { p.kick(CloseTokenExpired, "token expired") })
		defer expiry.Stop()
	}

	r, err := h.join(workspaceID, p)
	if err != nil {
		code, reason := CloseTryAgainLater, err.Error()
		var policy *CloseError
		switch {
		case errors.As(context.Cause(p.ctx), &policy):
			// The peer was kicked while it was still joining (for example its token had just expired):
			// say so, instead of a generic "try again" that would make the client retry with the same token.
			code, reason = policy.Code, policy.Reason
		case errors.Is(err, ErrShuttingDown):
			code = CloseGoingAway
		case errors.Is(err, ErrWorkspaceNotFound):
			code, reason = ClosePolicyViolation, "workspace not found"
		case errors.Is(err, ErrStoreUnavailable):
			reason = "workspace storage unavailable"
		}
		_ = conn.Close(code, reason)
		return err
	}

	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		p.writeLoop()
	}()

	p.readLoop(r) // returns on disconnect, kick or protocol violation
	r.leave(p)    // after this the room never touches p again
	p.cancel(nil) // unblocks a writer stuck in a socket write; the first cause wins
	<-writerDone  // no goroutine of this connection outlives Serve
	code, reason := p.closeInfo()
	_ = conn.Close(code, reason)

	var ce *CloseError
	if errors.As(context.Cause(p.ctx), &ce) {
		return ce
	}
	return nil
}

// join finds or creates the room and asks it to admit p, retrying if the room closed
// between lookup and admission (last peer left at the same moment).
func (h *Hub) join(id string, p *peer) (*room, error) {
	for {
		r, err := h.getOrCreate(id)
		if err != nil {
			return nil, err
		}
		retry, err := r.join(p)
		if retry {
			continue
		}
		if err != nil {
			return nil, err
		}
		return r, nil
	}
}

func (h *Hub) getOrCreate(id string) (*room, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closing {
		return nil, ErrShuttingDown
	}
	if r, ok := h.rooms[id]; ok {
		return r, nil
	}
	if len(h.rooms) >= h.cfg.MaxRooms {
		h.stats.rejected.Add(1)
		return nil, ErrTooManyRooms
	}
	r := newRoom(id, h)
	h.rooms[id] = r
	h.stats.rooms.Add(1)
	h.roomsWG.Add(1) // under mu, same reasoning as serving.Add
	go r.run()
	return r, nil
}

// evict is called by a room goroutine as it exits.
func (h *Hub) evict(r *room) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.rooms[r.id] == r {
		delete(h.rooms, r.id)
		h.stats.rooms.Add(-1)
	}
}

// Shutdown stops accepting connections, closes every peer with 1001 (going away) and waits
// for all connections and rooms to finish, or for ctx to expire. On expiry it returns
// ctx.Err(); goroutines of peers that never respond are left to finish on their own.
func (h *Hub) Shutdown(ctx context.Context) error {
	h.mu.Lock()
	h.closing = true
	rooms := make([]*room, 0, len(h.rooms))
	for _, r := range h.rooms {
		rooms = append(rooms, r)
	}
	h.mu.Unlock()

	for _, r := range rooms {
		r.shutdown()
	}

	done := make(chan struct{})
	go func() {
		h.serving.Wait()
		h.roomsWG.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
