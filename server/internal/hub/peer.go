package hub

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"edgesync/server/internal/protocol"
)

// initialState is what a peer is sent right after joining. The room builds it (cheaply,
// in its own goroutine) and the peer's writer goroutine does the expensive part, encoding
// and writing, so a join never stalls the room.
type initialState struct {
	log       [][]byte // update payloads, oldest first; immutable once appended
	awareness [][]byte // already-encoded awareness frames of the other peers
	vector    []byte   // the snapshot's state vector for our SyncStep1; empty = none
}

// peer is one connected client. Its lifetime is governed by ctx: cancelling it (kick,
// write failure, shutdown, parent cancellation) makes both goroutines unwind.
type peer struct {
	ctx    context.Context
	cancel context.CancelCauseFunc
	conn   Conn
	cfg    *Config
	stats  *stats

	// send carries live frames room -> writer. ONLY the room goroutine sends on it and
	// only the room goroutine closes it (when it processes this peer's leave), so a send
	// on a closed channel is impossible by construction.
	send chan []byte

	// initial is written by the room during join and read by the writer goroutine, which
	// is started after the join succeeded (the reply channel orders the two).
	initial initialState

	// viewer peers may read and show presence but never write: the room drops their updates.
	// Set once in ServeAs before the peer joins, read-only afterwards.
	viewer bool
	// user is the authenticated user id ("" when authentication is off). Set once before joining.
	user string

	dead          atomic.Bool // set by kick: the room stops sending to this peer
	unknownFrames int         // reader goroutine only
}

func newPeer(parent context.Context, conn Conn, cfg *Config, st *stats) *peer {
	ctx, cancel := context.WithCancelCause(parent)
	return &peer{
		ctx:    ctx,
		cancel: cancel,
		conn:   conn,
		cfg:    cfg,
		stats:  st,
		send:   make(chan []byte, cfg.SendBuffer),
	}
}

// kick disconnects the peer by policy. Safe to call from any goroutine, any number of
// times; the first cause wins.
func (p *peer) kick(code int, reason string) {
	p.dead.Store(true)
	p.cancel(&CloseError{Code: code, Reason: reason})
}

// closeInfo returns the close code/reason the connection should be closed with.
func (p *peer) closeInfo() (int, string) {
	var ce *CloseError
	if errors.As(context.Cause(p.ctx), &ce) {
		return ce.Code, ce.Reason
	}
	return CloseNormal, ""
}

// readLoop parses frames from the connection and hands them to the room. It returns when
// the connection fails, the peer is cancelled, or the peer violates the protocol.
func (p *peer) readLoop(r *room) {
	for {
		msg, err := p.conn.Read(p.ctx)
		if err != nil {
			if errors.Is(err, ErrUnsupportedData) {
				p.kick(CloseUnsupportedData, "binary frames only")
			}
			return // otherwise: disconnect or cancellation, both normal ends of a connection
		}
		if len(msg) > p.cfg.MaxFrameBytes {
			p.kick(CloseMessageTooBig, "frame too large")
			return
		}
		frame, err := protocol.Parse(msg)
		if err != nil {
			// Unknown types are tolerated a few times so future protocol additions do not
			// break old servers; anything else malformed is a protocol violation.
			if errors.Is(err, protocol.ErrUnknownType) {
				p.unknownFrames++
				if p.unknownFrames <= p.cfg.MaxUnknownFrames {
					continue
				}
			}
			p.kick(CloseUnsupportedData, "malformed frame")
			return
		}
		p.stats.framesIn.Add(1)
		if !r.deliver(p, frame) {
			return
		}
	}
}

// writeLoop sends the join preamble, then live frames, until the room closes p.send (the
// peer left) or the peer is cancelled.
func (p *peer) writeLoop() {
	if !p.writePreamble() {
		return
	}
	// Keepalive: after Keepalive without any write, send an empty awareness frame. This goroutine is the only
	// writer on the connection, so it needs no lock and never touches the send queue (no slow-consumer effect).
	var idle <-chan time.Time
	var timer *time.Timer
	rearm := func() {}
	if k := p.cfg.Keepalive; k > 0 {
		timer = time.NewTimer(k)
		defer timer.Stop()
		idle = timer.C
		rearm = func() {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(k)
		}
	}
	for {
		select {
		case msg, ok := <-p.send:
			if !ok {
				return
			}
			if !p.write(msg) {
				return
			}
			rearm()
		case <-idle:
			if !p.writeUncounted(keepaliveFrame) {
				return
			}
			timer.Reset(p.cfg.Keepalive)
		case <-p.ctx.Done():
			return
		}
	}
}

// writePreamble sends, in this order (see docs/protocol.md "Server behaviour"):
//  1. every logged update except the last, as Update frames;
//  2. the last logged update as SyncStep2 (or an empty update when the log is empty),
//     which is what flips y-websocket's `synced` flag;
//  3. our own SyncStep1. Without a snapshot its vector is EMPTY, so the client replies with its
//     whole state, including edits made offline (the relay cannot compute a diff itself). With a
//     snapshot it carries the snapshot's vector, so the client replies only with what the snapshot
//     lacks (M4c);
//  4. the other peers' latest awareness frames.
func (p *peer) writePreamble() bool {
	log := p.initial.log
	for i := 0; i+1 < len(log); i++ {
		if !p.write(protocol.NewSync(protocol.SyncUpdate, log[i]).Encode()) {
			return false
		}
	}
	step2 := protocol.EmptyUpdate
	if len(log) > 0 {
		step2 = log[len(log)-1]
	}
	if !p.write(protocol.NewSync(protocol.SyncStep2, step2).Encode()) {
		return false
	}
	vector := p.initial.vector
	if len(vector) == 0 {
		vector = protocol.EmptyStateVector
	}
	// A viewer is never asked for its state: whatever it holds could only be rejected.
	if !p.viewer && !p.write(protocol.NewSync(protocol.SyncStep1, vector).Encode()) {
		return false
	}
	for _, a := range p.initial.awareness {
		if !p.write(a) {
			return false
		}
	}
	return true
}

// keepaliveFrame is what an idle peer receives: 01 01 00 (awareness, 1 byte long, zero clients).
var keepaliveFrame = protocol.Frame{Type: protocol.TypeAwareness, Payload: protocol.EmptyAwarenessUpdate}.Encode()

func (p *peer) write(msg []byte) bool {
	if !p.writeUncounted(msg) {
		return false
	}
	p.stats.framesOut.Add(1)
	return true
}

// writeUncounted writes without adding to frames_out (keepalives are not room traffic).
func (p *peer) writeUncounted(msg []byte) bool {
	ctx, cancel := context.WithTimeout(p.ctx, p.cfg.WriteTimeout)
	err := p.conn.Write(ctx, msg)
	cancel()
	if err != nil {
		// Covers a dead socket and a client that stopped reading (write timeout).
		p.kick(CloseTryAgainLater, "write failed or timed out")
		return false
	}
	return true
}
