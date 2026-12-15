package hub

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

const (
	persistBatchItems = 256
	persistBatchBytes = 4 << 20
)

// persister writes one room's updates to the Store, in order, off the room goroutine.
//
// Write-behind: the room appends an update to its in-memory log and broadcasts it IMMEDIATELY,
// then hands it here. One persister per room keeps database order equal to log order. Updates
// are only removed from the queue after the store confirmed them, so a failed write is retried
// with the same items in the same order. The queue is bounded: past MaxPendingBytes the room
// refuses further writes from the sender instead of growing without limit.
//
// A retry after a commit whose acknowledgement was lost can store an update twice. That is
// harmless (Yjs updates are idempotent, the room drops exact duplicates in memory, compaction
// removes them) and cheaper than a two-phase protocol.
type persister struct {
	id    string
	store Store
	cfg   *Config
	stats *stats
	log   *slog.Logger

	// idle is called (from the persister goroutine) whenever the queue has just been drained.
	idle func(ctx context.Context)

	mu    sync.Mutex
	queue [][]byte
	bytes int

	failing bool // persister goroutine only: currently in a retry streak

	// lastID is the id of the newest row this room knows to be committed (seeded from the load).
	// It is advanced BEFORE the queue shrinks, so a reader that sees pending()==0 also sees every
	// committed id: the room uses that pair as its compaction watermark.
	lastID atomic.Int64

	wake   chan struct{}
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
}

func newPersister(id string, store Store, cfg *Config, st *stats, log *slog.Logger, idle func(context.Context)) *persister {
	ctx, cancel := context.WithCancel(context.Background())
	return &persister{
		id: id, store: store, cfg: cfg, stats: st, log: log, idle: idle,
		wake: make(chan struct{}, 1), ctx: ctx, cancel: cancel, done: make(chan struct{}),
	}
}

// enqueue never blocks. It returns false when accepting payload would exceed MaxPendingBytes.
func (p *persister) enqueue(payload []byte) bool {
	p.mu.Lock()
	if p.bytes+len(payload) > p.cfg.MaxPendingBytes {
		p.mu.Unlock()
		return false
	}
	p.queue = append(p.queue, payload)
	p.bytes += len(payload)
	p.mu.Unlock()
	p.stats.pending.Add(1)
	select {
	case p.wake <- struct{}{}:
	default: // a wake-up is already pending
	}
	return true
}

func (p *persister) pending() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.queue)
}

// shutdown stops the goroutine and waits for it. Anything still queued is abandoned (the room
// only calls this when the queue is empty, or when the process is giving up).
func (p *persister) shutdown() {
	p.cancel()
	<-p.done
	if n := p.pending(); n > 0 {
		p.stats.pending.Add(int64(-n))
		p.log.Error("room closed with unpersisted updates", "workspace", p.id, "updates", n)
	}
	if p.failing {
		p.stats.degraded.Add(-1)
	}
}

func (p *persister) run() {
	defer close(p.done)
	for {
		select {
		case <-p.wake:
		case <-p.ctx.Done():
			return
		}
		for {
			batch := p.peek()
			if len(batch) == 0 {
				break
			}
			if !p.commit(batch) {
				return
			}
		}
		p.idle(p.ctx)
	}
}

// peek copies the head of the queue (bounded) without removing it.
func (p *persister) peek() [][]byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	var batch [][]byte
	size := 0
	for _, u := range p.queue {
		if len(batch) > 0 && (len(batch) >= persistBatchItems || size+len(u) > persistBatchBytes) {
			break
		}
		batch = append(batch, u)
		size += len(u)
	}
	return batch
}

// finish removes the first n queue items after they were stored or deliberately dropped.
func (p *persister) finish(n, stored int) {
	p.mu.Lock()
	for _, u := range p.queue[:n] {
		p.bytes -= len(u)
	}
	p.queue = p.queue[n:]
	p.mu.Unlock()
	p.stats.pending.Add(int64(-n))
	p.stats.persisted.Add(int64(stored))
	p.stats.persistDropped.Add(int64(n - stored))
}

// commit persists batch. It returns false only when the persister was stopped.
func (p *persister) commit(batch [][]byte) bool {
	err, ok := p.writeRetrying(batch)
	if !ok {
		return false
	}
	if err == nil {
		p.finish(len(batch), len(batch))
		return true
	}
	// The store rejected something permanently. Find out which payload, so one poison update
	// cannot take the good ones in its batch down with it.
	if len(batch) == 1 {
		p.log.Error("dropping an update the store rejected", "workspace", p.id, "bytes", len(batch[0]), "err", err)
		p.finish(1, 0)
		return true
	}
	for _, one := range batch {
		err, ok := p.writeRetrying([][]byte{one})
		if !ok {
			return false
		}
		if err != nil {
			p.log.Error("dropping an update the store rejected", "workspace", p.id, "bytes", len(one), "err", err)
			p.finish(1, 0)
		} else {
			p.finish(1, 1)
		}
	}
	return true
}

// writeRetrying keeps trying transient failures with exponential backoff. It returns
// (nil, true) on success, (err, true) on a permanent error, and (_, false) when stopped.
func (p *persister) writeRetrying(batch [][]byte) (error, bool) {
	backoff := p.cfg.PersistRetryMin
	for {
		ctx, cancel := context.WithTimeout(p.ctx, p.cfg.PersistTimeout)
		id, err := p.store.AppendBatch(ctx, p.id, batch)
		cancel()
		switch {
		case err == nil:
			for cur := p.lastID.Load(); id > cur && !p.lastID.CompareAndSwap(cur, id); cur = p.lastID.Load() {
			}
			if p.failing {
				p.failing = false
				p.stats.degraded.Add(-1)
				p.log.Info("persistence recovered", "workspace", p.id)
			}
			return nil, true
		case errors.Is(err, ErrPermanent):
			return err, true
		case p.ctx.Err() != nil:
			return nil, false
		}
		p.stats.persistErrors.Add(1)
		if !p.failing {
			p.failing = true
			p.stats.degraded.Add(1)
			p.log.Warn("persisting updates failed, will retry", "workspace", p.id, "pending", p.pending(), "err", err)
		}
		select {
		case <-timeAfter(backoff):
		case <-p.ctx.Done():
			return nil, false
		}
		if backoff *= 2; backoff > p.cfg.PersistRetryMax {
			backoff = p.cfg.PersistRetryMax
		}
	}
}

// timeAfter is time.After, replaceable in tests.
var timeAfter = func(d time.Duration) <-chan time.Time { return time.After(d) }
