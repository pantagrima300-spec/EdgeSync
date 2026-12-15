package hub

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"strings"
	"time"

	"edgesync/server/internal/protocol"
)

type eventKind int

const (
	evJoin eventKind = iota
	evLeave
	evFrame
	evShutdown
	evPersisted // the persister drained its queue: a dirty room may now be clean
	evCompact   // a client uploaded a snapshot (see compact.go)
	evCompacted // the store finished that upload
	evRevoke    // a user's access changed (see Hub.Revoke)
	evOccupants // who is connected (see Hub.Occupants)
)

type event struct {
	kind  eventKind
	p     *peer
	frame protocol.Frame
	reply chan error    // evJoin: nil error means accepted
	ack   chan struct{} // evLeave: closed once the peer is removed
	req   *compactReq   // evCompact
	done  *compactDone  // evCompacted

	revoke    *revokeReq    // evRevoke
	occupants chan []string // evOccupants
}

type revokeReq struct {
	user  string
	role  string // the role now; "" = removed
	reply chan int
}

// room owns one workspace's live state. All fields below the marker are touched ONLY by
// the run() goroutine.
type room struct {
	id    string
	hub   *Hub
	cfg   *Config
	stats *stats

	store Store // nil: in-memory only
	log   *slog.Logger
	pers  *persister // nil when store is nil

	events chan event
	done   chan struct{} // closed when run() returns

	// ---- owned by run() ----
	peers     map[*peer]struct{}
	awareness map[*peer][]byte // each peer's most recent awareness frame (wire form)
	updates   [][]byte         // update payloads, append-only (snapshot first when loaded)
	logBytes  int
	seen      map[[sha256.Size]byte]struct{} // exact-duplicate suppression
	closing   bool

	// compaction state (see compact.go)
	snapVector  []byte // vector of the snapshot at updates[0]; nil when there is none
	snapEntries int    // 1 when updates[0] is a snapshot, else 0
	snapBytes   int
	watermark   int64 // last_update_id of the stored snapshot
	loadedLast  int64 // newest committed row id at load time
	barrier     *barrier
	lastAttempt time.Time
}

func newRoom(id string, h *Hub) *room {
	return &room{
		id:        id,
		hub:       h,
		cfg:       &h.cfg,
		stats:     &h.stats,
		store:     h.cfg.Store,
		log:       h.cfg.Logger,
		events:    make(chan event, 64),
		done:      make(chan struct{}),
		peers:     make(map[*peer]struct{}),
		awareness: make(map[*peer][]byte),
		seen:      make(map[[sha256.Size]byte]struct{}),
	}
}

// ---- called from other goroutines -------------------------------------------------

// join asks the room to admit p. retry == true means the room had already shut down and
// the caller should look the room up again.
func (r *room) join(p *peer) (retry bool, err error) {
	reply := make(chan error, 1)
	select {
	case r.events <- event{kind: evJoin, p: p, reply: reply}:
	case <-r.done:
		return true, nil
	case <-p.ctx.Done():
		return false, context.Cause(p.ctx)
	}
	select {
	case err := <-reply:
		return false, err
	case <-r.done:
		return true, nil
	}
}

// deliver hands a parsed frame to the room. It returns false when the peer should stop
// reading (peer cancelled or room gone). The select is what makes backpressure safe: a
// busy room slows readers down but can never deadlock them.
func (r *room) deliver(p *peer, f protocol.Frame) bool {
	select {
	case r.events <- event{kind: evFrame, p: p, frame: f}:
		return true
	case <-p.ctx.Done():
		return false
	case <-r.done:
		return false
	}
}

// leave removes p and waits until the room has processed it (after which the room never
// touches p again).
func (r *room) leave(p *peer) {
	ack := make(chan struct{})
	select {
	case r.events <- event{kind: evLeave, p: p, ack: ack}:
		select {
		case <-ack:
		case <-r.done:
		}
	case <-r.done:
	}
}

func (r *room) shutdown() {
	select {
	case r.events <- event{kind: evShutdown}:
	case <-r.done:
	}
}

// ---- the room goroutine ----------------------------------------------------------

func (r *room) run() {
	defer r.hub.roomsWG.Done()
	defer close(r.done)

	if r.store != nil {
		if !r.load() {
			return
		}
		r.pers = newPersister(r.id, r.store, r.cfg, r.stats, r.log, r.persisterIdle)
		r.pers.lastID.Store(r.loadedLast)
		go r.pers.run()
		defer r.pers.shutdown()
	}

	// A room that was created but never got a peer (the joiner gave up) must not live forever.
	idle := time.NewTimer(r.cfg.IdleRoomTimeout)
	defer idle.Stop()
	for {
		select {
		case ev := <-r.events:
			if r.handle(ev) {
				return
			}
		case <-idle.C:
			r.expireBarrier()
			r.maybeBarrier() // a request held back by the rate limit is retried even if the room goes quiet
			if len(r.peers) == 0 && r.clean() {
				r.hub.evict(r)
				return
			}
			idle.Reset(r.cfg.IdleRoomTimeout)
		}
	}
}

// clean reports that nothing is waiting for the store. A room with peers is never evicted;
// a room without peers is evicted only when it is clean, otherwise a newcomer could load
// from the store before the old writes landed and see a stale document.
func (r *room) clean() bool { return r.pers == nil || r.pers.pending() == 0 }

// persisterIdle runs on the persister goroutine: tell the room its queue drained.
func (r *room) persisterIdle(ctx context.Context) {
	select {
	case r.events <- event{kind: evPersisted}:
	case <-ctx.Done():
	}
}

// handle processes one event and reports whether the room goroutine should exit.
func (r *room) handle(ev event) (exit bool) {
	switch ev.kind {
	case evJoin:
		r.handleJoin(ev)
	case evFrame:
		r.handleFrame(ev.p, ev.frame)
	case evShutdown:
		r.closing = true
		for p := range r.peers {
			p.kick(CloseGoingAway, "server shutting down")
		}
		if len(r.peers) == 0 && r.clean() {
			r.hub.evict(r)
			return true
		}
	case evRevoke:
		ev.revoke.reply <- r.handleRevoke(ev.revoke)
	case evOccupants:
		ev.occupants <- r.occupantIDs()
	case evCompact:
		r.handleCompact(ev.req)
	case evCompacted:
		r.handleCompacted(ev.done)
	case evPersisted:
		r.maybeBarrier()
		if len(r.peers) == 0 && r.clean() {
			r.hub.evict(r)
			return true
		}
	case evLeave:
		if _, ok := r.peers[ev.p]; ok {
			delete(r.peers, ev.p)
			delete(r.awareness, ev.p)
			if r.barrier != nil && r.barrier.peer == ev.p && !r.barrier.running {
				r.barrier = nil // the client that was asked is gone; another peer may be asked later
			}
			r.stats.peers.Add(-1)
			close(ev.p.send) // we are the only sender, so this cannot race a send
		}
		close(ev.ack)
		if len(r.peers) == 0 && r.clean() {
			// Unregister, then exit. Anyone who already holds a pointer to this room
			// notices via r.done and looks the room up again.
			r.hub.evict(r)
			return true
		}
	}
	return false
}

// handleRevoke closes the connections of one user that no longer match their role. Runs in the room goroutine,
// the only place that reads r.peers, so it cannot race a join or a leave. user ids are compared without
// regard to case because the database accepts either spelling of a UUID.
func (r *room) handleRevoke(q *revokeReq) int {
	n := 0
	for p := range r.peers {
		if p.user == "" || !strings.EqualFold(p.user, q.user) || p.dead.Load() {
			continue
		}
		switch {
		case q.role == "":
			p.kick(CloseAccessRemoved, "access to this workspace was removed")
		case (q.role == RoleViewer) != p.viewer:
			p.kick(CloseRoleChanged, "your role in this workspace changed")
		default:
			continue
		}
		r.stats.revoked.Add(1)
		n++
	}
	return n
}

func (r *room) occupantIDs() []string {
	seen := make(map[string]struct{}, len(r.peers))
	var out []string
	for p := range r.peers {
		if p.user == "" || p.dead.Load() {
			continue
		}
		k := strings.ToLower(p.user)
		if _, dup := seen[k]; !dup {
			seen[k] = struct{}{}
			out = append(out, p.user)
		}
	}
	return out
}

// load fills the room from the store. On failure the room unregisters itself (so the next join
// builds a fresh room and retries the load) and answers the joins already queued with an error.
func (r *room) load() bool {
	ctx, cancel := context.WithTimeout(context.Background(), r.cfg.LoadTimeout)
	defer cancel()
	loaded, err := r.store.Load(ctx, r.id)
	if err != nil {
		r.stats.loadFailures.Add(1)
		r.log.Warn("room load failed", "workspace", r.id, "err", err)
		r.hub.evict(r)
		if !errors.Is(err, ErrWorkspaceNotFound) {
			err = ErrStoreUnavailable // do not leak internals to clients
		}
		for {
			select {
			case ev := <-r.events:
				switch ev.kind {
				case evJoin:
					ev.reply <- err
				case evLeave:
					close(ev.ack)
				}
			default:
				return false
			}
		}
	}
	for _, u := range loaded.Updates {
		r.updates = append(r.updates, u)
		r.logBytes += len(u)
		r.seen[sha256.Sum256(u)] = struct{}{}
	}
	r.snapVector = loaded.Vector
	if loaded.SnapshotBytes > 0 {
		r.snapEntries, r.snapBytes = 1, loaded.SnapshotBytes
	}
	r.watermark, r.loadedLast = loaded.Watermark, loaded.LastID
	r.stats.loads.Add(1)
	return true
}

func (r *room) handleJoin(ev event) {
	switch {
	case r.closing:
		ev.reply <- ErrShuttingDown
	case len(r.peers) >= r.cfg.MaxPeersPerRoom:
		r.stats.rejected.Add(1)
		ev.reply <- ErrRoomFull
	default:
		n := len(r.updates)
		snap := initialState{log: r.updates[:n:n], vector: r.snapVector} // capped: later appends cannot alias it
		for other, a := range r.awareness {
			if other != ev.p {
				snap.awareness = append(snap.awareness, a)
			}
		}
		ev.p.initial = snap
		// Registration and the log snapshot happen in the same step of this goroutine, so
		// no update can fall between "what the joiner was replayed" and "what it is sent live".
		r.peers[ev.p] = struct{}{}
		r.stats.peers.Add(1)
		ev.reply <- nil
	}
}

func (r *room) handleFrame(from *peer, f protocol.Frame) {
	if _, ok := r.peers[from]; !ok || from.dead.Load() {
		return // frame from a peer that already left or was kicked
	}
	switch f.Type {
	case protocol.TypeSync:
		switch f.Sync {
		case protocol.SyncStep1:
			// The join preamble already gave this client everything we hold, over an
			// ordered stream, and a relay cannot compute a diff anyway.
			r.stats.ignored.Add(1)
		case protocol.SyncStep2, protocol.SyncUpdate:
			if from.viewer {
				// Read-only member. Dropping (not kicking) keeps an honest client that merely has local
				// edits connected; the edits stay on its device and never reach anyone else.
				r.stats.viewerWrites.Add(1)
				return
			}
			r.handleUpdate(from, f.Payload)
		}
	case protocol.TypeAwareness:
		wire := protocol.NewAwareness(f.Payload).Encode()
		r.awareness[from] = wire
		r.broadcast(from, wire)
	case protocol.TypeQueryAwareness:
		for other, a := range r.awareness {
			if other != from {
				r.enqueue(from, a)
			}
		}
	default: // TypeAuth: clients do not send these
		r.stats.ignored.Add(1)
	}
}

func (r *room) handleUpdate(from *peer, payload []byte) {
	if len(payload) == 0 {
		// Not a valid Yjs update; forwarding it could make other clients throw.
		from.kick(CloseUnsupportedData, "empty update")
		return
	}
	if bytes.Equal(payload, protocol.EmptyUpdate) {
		return // legal but a no-op
	}
	sum := sha256.Sum256(payload)
	if _, dup := r.seen[sum]; dup {
		r.stats.duplicates.Add(1)
		return // Yjs updates are idempotent, so dropping an exact repeat is lossless
	}
	if r.logBytes+len(payload) > r.cfg.MaxLogBytes {
		// Broadcasting without logging would leave newcomers with a different document
		// than existing peers. Refuse instead; the sender keeps its edits in IndexedDB.
		r.stats.kicks.Add(1)
		from.kick(CloseTryAgainLater, "room update log is full")
		return
	}
	if r.pers != nil && !r.pers.enqueue(payload) {
		// The store is not keeping up. Refuse this sender's write instead of buffering without
		// limit; its edits stay in its own IndexedDB and are re-pushed on reconnect.
		r.stats.kicks.Add(1)
		from.kick(CloseTryAgainLater, "server is behind on saving; try again")
		return
	}
	r.seen[sum] = struct{}{}
	r.updates = append(r.updates, payload)
	r.logBytes += len(payload)
	// Always forwarded as Update, even if it arrived as SyncStep2: y-websocket flips
	// `synced` on any Step2, and another peer's Step2 must not do that to a newcomer.
	r.broadcast(from, protocol.NewSync(protocol.SyncUpdate, payload).Encode())
	r.maybeBarrier()
}

// broadcast queues wire for every peer except from. The slice is built once and shared
// read-only by all recipients.
func (r *room) broadcast(from *peer, wire []byte) {
	for p := range r.peers {
		if p != from {
			r.enqueue(p, wire)
		}
	}
}

// enqueue NEVER blocks: a full buffer means the peer is not keeping up, and one slow
// client must not stall the room (and through it, everyone else).
func (r *room) enqueue(p *peer, wire []byte) {
	if p.dead.Load() {
		return
	}
	select {
	case p.send <- wire:
	default:
		r.stats.kicks.Add(1)
		p.kick(CloseTryAgainLater, "client too slow")
	}
}
