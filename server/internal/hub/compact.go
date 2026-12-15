package hub

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"time"

	"edgesync/server/internal/protocol"
)

// Client-assisted compaction.
//
// The relay has no Yjs engine, so only a client can turn "snapshot + log" into a smaller snapshot.
// The protocol, all decisions made on the room goroutine:
//
//  1. Barrier. When the log has grown past a threshold AND every update in it is committed to the
//     store (persister idle), the room records through = the id of the newest committed row and
//     sends ONE peer a TypeBarrier frame holding a random token. The frame travels through that
//     peer's ordered send queue, so by the time the client handles it, it has applied every update
//     the room had broadcast before it. Its document therefore contains every row <= through.
//  2. Upload. The client POSTs Y.encodeStateAsUpdate and Y.encodeStateVector, taken in one
//     synchronous step, together with the token. The token is the capability: only the peer that
//     received the barrier knows it. through never comes from the client.
//  3. Commit. The store replaces the snapshot and retires rows <= through in one transaction. Rows
//     appended meanwhile have ids > through and survive. The client's document may contain MORE than
//     the rows (local edits not yet logged); that is harmless: a superset snapshot replays
//     idempotently, and the vector describes exactly the snapshot.
//  4. Swap. The room replaces its in-memory log prefix by the snapshot and remembers the vector, which
//     the join preamble sends as the relay's SyncStep1, so a reconnecting client pushes only what
//     the snapshot lacks instead of its whole document.
//
// What the relay cannot check: that the snapshot really contains the rows it retires. A buggy or
// malicious client could drop data. Mitigations: the token (only a connected peer can try), the
// feature flag, and soft retirement (rows stay in the table until PurgeRetired, 24 h by default).

type barrier struct {
	token   []byte
	through int64 // newest committed row id when the barrier was issued
	logLen  int   // len(room.updates) when the barrier was issued
	peer    *peer
	issued  time.Time
	running bool // the upload was accepted and the store call is in flight
}

// compactReq is an upload, delivered to the room by Hub.Compact.
type compactReq struct {
	token  []byte
	state  []byte
	vector []byte
	reply  chan error // buffered(1); answered exactly once, by the store goroutine or a refusal
}

// compactDone reports the store call's outcome back to the room goroutine.
type compactDone struct {
	b      *barrier
	state  []byte
	vector []byte
	err    error
}

// maybeBarrier asks a client for a snapshot when one is due. Cheap enough to call after every update.
func (r *room) maybeBarrier() {
	if !r.cfg.CompactEnabled || r.pers == nil || r.barrier != nil || len(r.peers) == 0 || r.closing {
		return
	}
	liveEntries := len(r.updates) - r.snapEntries
	liveBytes := r.logBytes - r.snapBytes
	if liveEntries < r.cfg.CompactMinUpdates && liveBytes < r.cfg.CompactMinBytes {
		return
	}
	if !r.lastAttempt.IsZero() && time.Since(r.lastAttempt) < r.cfg.CompactMinInterval {
		return
	}
	// Every update in r.updates must be committed, or `through` would not cover them.
	if r.pers.pending() != 0 {
		return
	}
	through := r.pers.lastID.Load()
	if through <= r.watermark {
		return // nothing new to compact (for example every update since the snapshot was dropped)
	}
	var target *peer
	for p := range r.peers {
		if !p.dead.Load() && !p.viewer { // a viewer's snapshot would be refused anyway
			target = p
			break
		}
	}
	if target == nil {
		return
	}
	token := make([]byte, 16)
	if _, err := rand.Read(token); err != nil {
		r.log.Error("cannot generate compaction token", "err", err)
		return
	}
	r.barrier = &barrier{token: token, through: through, logLen: len(r.updates), peer: target, issued: time.Now()}
	r.lastAttempt = r.barrier.issued
	r.stats.barriers.Add(1)
	r.enqueue(target, protocol.NewBarrier(token).Encode())
}

// expireBarrier forgets a request nobody answered (client gone, old client that ignores the frame).
func (r *room) expireBarrier() {
	if b := r.barrier; b != nil && !b.running && time.Since(b.issued) > r.cfg.BarrierTimeout {
		r.barrier = nil
	}
}

// handleCompact validates an upload and starts the store call. It never blocks the room on the database.
func (r *room) handleCompact(req *compactReq) {
	b := r.barrier
	if b == nil || b.running || r.store == nil ||
		subtle.ConstantTimeCompare(b.token, req.token) != 1 ||
		time.Since(b.issued) > r.cfg.BarrierTimeout {
		r.stats.compactionsFailed.Add(1)
		req.reply <- ErrNoBarrier
		return
	}
	if len(req.state) == 0 || len(req.vector) == 0 || len(req.state) > r.cfg.MaxSnapshotBytes {
		r.barrier = nil // the token holder sent junk: do not let it retry on this request
		r.stats.compactionsFailed.Add(1)
		req.reply <- ErrSnapshotRejected
		return
	}
	b.running = true
	snap := Snapshot{State: req.state, Vector: req.vector, Through: b.through}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), r.cfg.PersistTimeout)
		err := r.store.Compact(ctx, r.id, snap)
		cancel()
		req.reply <- err
		select {
		case r.events <- event{kind: evCompacted, done: &compactDone{b: b, state: req.state, vector: req.vector, err: err}}:
		case <-r.done:
		}
	}()
}

// handleCompacted applies a committed compaction to the in-memory log.
func (r *room) handleCompacted(d *compactDone) {
	if r.barrier == d.b {
		r.barrier = nil
	}
	r.lastAttempt = time.Now()
	if d.err != nil {
		r.stats.compactionsFailed.Add(1)
		r.log.Warn("compaction failed", "workspace", r.id, "err", d.err)
		return
	}
	// Entries [0, logLen) are exactly what the snapshot covers; later ones arrived since. A fresh
	// slice, because joiners hold capped views of the old one.
	tail := r.updates[d.b.logLen:]
	next := make([][]byte, 0, 1+len(tail))
	next = append(next, d.state)
	next = append(next, tail...)
	r.updates = next
	r.logBytes = len(d.state)
	r.seen = make(map[[sha256.Size]byte]struct{}, len(next))
	r.seen[sha256.Sum256(d.state)] = struct{}{}
	for _, u := range tail {
		r.logBytes += len(u)
		r.seen[sha256.Sum256(u)] = struct{}{}
	}
	r.snapEntries, r.snapBytes = 1, len(d.state)
	r.snapVector = d.vector
	r.watermark = d.b.through
	r.stats.compactions.Add(1)
	r.log.Info("workspace compacted", "workspace", r.id, "through", d.b.through,
		"snapshot_bytes", len(d.state), "tail_entries", len(tail))
}

// Compact hands an uploaded snapshot to the room that issued token. It returns once the store has
// answered. ErrNoBarrier means no room is waiting for this token.
func (h *Hub) Compact(ctx context.Context, workspaceID string, token, state, vector []byte) error {
	h.mu.Lock()
	r, ok := h.rooms[workspaceID]
	h.mu.Unlock()
	if !ok || h.cfg.Store == nil || !h.cfg.CompactEnabled {
		return ErrNoBarrier
	}
	req := &compactReq{token: token, state: state, vector: vector, reply: make(chan error, 1)}
	select {
	case r.events <- event{kind: evCompact, req: req}:
	case <-r.done:
		return ErrNoBarrier
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-req.reply:
		return err
	case <-r.done:
		// The room may have exited after starting the store call; its answer is still coming.
		select {
		case err := <-req.reply:
			return err
		case <-time.After(h.cfg.PersistTimeout):
			return ErrNoBarrier
		}
	case <-ctx.Done():
		return ctx.Err()
	}
}

// CompactionEnabled reports whether the relay accepts snapshot uploads.
func (h *Hub) CompactionEnabled() bool { return h.cfg.CompactEnabled && h.cfg.Store != nil }
