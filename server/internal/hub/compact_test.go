package hub

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"edgesync/server/internal/protocol"
)

func compactConfig(fs *fakeStore) Config {
	c := fastPersistConfig(fs)
	c.CompactEnabled = true
	c.CompactMinUpdates = 3
	c.CompactMinInterval = 10 * time.Millisecond
	c.IdleRoomTimeout = 50 * time.Millisecond // the room re-checks for a due request on this tick
	return c
}

// nextBarrier reads frames until a barrier arrives and returns its token.
func (c *client) nextBarrier() []byte {
	c.t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case m := <-c.conn.out:
			if len(m) > 0 && m[0] == byte(protocol.TypeBarrier) {
				if len(m) != 1+16 {
					c.t.Fatalf("barrier frame has %d bytes, want 17", len(m))
				}
				return append([]byte(nil), m[1:]...)
			}
		case <-deadline:
			c.t.Fatal("timed out waiting for a compaction request")
			return nil
		}
	}
}

// noBarrier fails if a barrier arrives within d.
func (c *client) noBarrier(d time.Duration) {
	c.t.Helper()
	deadline := time.After(d)
	for {
		select {
		case m := <-c.conn.out:
			if len(m) > 0 && m[0] == byte(protocol.TypeBarrier) {
				c.t.Fatalf("unexpected compaction request % x", m)
			}
		case <-deadline:
			return
		}
	}
}

func upload(h *Hub, ws string, token, state, vector []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return h.Compact(ctx, ws, token, state, vector)
}

// fill sends n distinct updates (1..n) from c and waits until the store has them all.
func fill(t *testing.T, fs *fakeStore, ws string, c *client, n int) {
	t.Helper()
	for i := 1; i <= n; i++ {
		c.send(update(byte(i)))
	}
	eventually(t, "updates persisted", func() bool { return len(fs.persisted(ws)) == n })
}

func TestBarrierIsRequestedOncePastTheThresholdAndOnlyOnce(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()

	a.send(update(1))
	a.send(update(2))
	a.noBarrier(100 * time.Millisecond) // below the threshold
	a.send(update(3))
	a.nextBarrier()
	a.send(update(4))
	a.send(update(5))
	a.noBarrier(200 * time.Millisecond) // one outstanding request per room
	if s := h.Stats(); s.Barriers != 1 {
		t.Fatalf("barriers = %d, want 1", s.Barriers)
	}
}

func TestNothingIsRequestedWhileWritesAreStillPending(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	gate := make(chan struct{})
	fs.set(func(s *fakeStore) { s.appendGate = gate })
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()

	for i := 1; i <= 4; i++ {
		a.send(update(byte(i)))
	}
	// Past the threshold, but the store has none of it: a barrier now would name a row id that
	// does not cover the updates the client has seen.
	a.noBarrier(200 * time.Millisecond)
	close(gate)
	a.nextBarrier()
}

func TestCompactionIsOffUnlessEnabled(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	cfg := compactConfig(fs)
	cfg.CompactEnabled = false
	h := New(cfg)
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 5)
	a.noBarrier(200 * time.Millisecond)
	if err := upload(h, "ws", make([]byte, 16), []byte{1}, []byte{1}); !errors.Is(err, ErrNoBarrier) {
		t.Fatalf("upload with compaction off = %v, want ErrNoBarrier", err)
	}
}

func TestUploadReplacesTheLogAndNewJoinersGetTheSnapshotAndItsVector(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 3)
	token := a.nextBarrier()

	if err := upload(h, "ws", token, []byte{0xAA, 0xBB}, []byte{0x07}); err != nil {
		t.Fatal(err)
	}
	fs.mu.Lock()
	got := fs.compacts
	fs.mu.Unlock()
	if len(got) != 1 || got[0].Through != 3 || !bytes.Equal(got[0].State, []byte{0xAA, 0xBB}) {
		t.Fatalf("store saw %+v, want one snapshot through row 3", got)
	}
	if flat(fs.persisted("ws")) != flat([][]byte{{0xAA, 0xBB}}) {
		t.Fatalf("store log = %q, want only the snapshot", flat(fs.persisted("ws")))
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Compactions == 1 }, "room applied the compaction")

	// The in-memory log shrank too: a new joiner is replayed the snapshot, not the 3 old updates,
	// and the relay's Step1 carries the snapshot's vector, not the empty one.
	b := connect(t, h, "ws", 64)
	b.recvSync(protocol.SyncStep2, 0xAA, 0xBB)
	b.recvSync(protocol.SyncStep1, 0x07)
}

func TestUpdatesArrivingAfterTheBarrierSurviveCompaction(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 3)
	token := a.nextBarrier()

	a.send(update(4)) // after the barrier: row 4 > through
	eventually(t, "row 4 persisted", func() bool { return len(fs.persisted("ws")) == 4 })
	if err := upload(h, "ws", token, []byte{0xAA}, []byte{0x07}); err != nil {
		t.Fatal(err)
	}
	if flat(fs.persisted("ws")) != flat([][]byte{{0xAA}, {4}}) {
		t.Fatalf("store log = %q, want snapshot then update 4", flat(fs.persisted("ws")))
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Compactions == 1 }, "compaction applied")
	b := connect(t, h, "ws", 64)
	b.recvSync(protocol.SyncUpdate, 0xAA)
	b.recvSync(protocol.SyncStep2, 4)
	b.recvSync(protocol.SyncStep1, 0x07)
}

func TestAWrongOrReusedTokenChangesNothing(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 3)
	token := a.nextBarrier()

	wrong := append([]byte(nil), token...)
	wrong[0] ^= 0xFF
	if err := upload(h, "ws", wrong, []byte{1}, []byte{1}); !errors.Is(err, ErrNoBarrier) {
		t.Fatalf("wrong token = %v, want ErrNoBarrier", err)
	}
	if err := upload(h, "nope", token, []byte{1}, []byte{1}); !errors.Is(err, ErrNoBarrier) {
		t.Fatalf("unknown room = %v, want ErrNoBarrier", err)
	}
	if n := len(fs.persisted("ws")); n != 3 {
		t.Fatalf("a refused upload changed the store: %d rows", n)
	}
	// The real token still works once...
	if err := upload(h, "ws", token, []byte{1}, []byte{1}); err != nil {
		t.Fatal(err)
	}
	// ...and never twice.
	if err := upload(h, "ws", token, []byte{2}, []byte{2}); !errors.Is(err, ErrNoBarrier) {
		t.Fatalf("reused token = %v, want ErrNoBarrier", err)
	}
}

func TestAnExpiredRequestCannotBeAnsweredEvenBeforeTheRoomNoticesItExpired(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	cfg := compactConfig(fs)
	cfg.BarrierTimeout = 60 * time.Millisecond
	cfg.IdleRoomTimeout = time.Hour // no tick: only the check at upload time can refuse
	h := New(cfg)
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 3)
	token := a.nextBarrier()
	time.Sleep(150 * time.Millisecond)
	if err := upload(h, "ws", token, []byte{1}, []byte{1}); !errors.Is(err, ErrNoBarrier) {
		t.Fatalf("expired token = %v, want ErrNoBarrier", err)
	}
	if n := len(fs.persisted("ws")); n != 3 {
		t.Fatalf("an expired upload changed the store: %d rows", n)
	}
}

func TestAnExpiredRequestIsForgottenAndReplacedByANewOne(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	cfg := compactConfig(fs)
	cfg.BarrierTimeout = 80 * time.Millisecond
	cfg.IdleRoomTimeout = 30 * time.Millisecond // the room's tick forgets expired requests
	h := New(cfg)
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 3)
	old := a.nextBarrier()
	time.Sleep(150 * time.Millisecond)

	if err := upload(h, "ws", old, []byte{1}, []byte{1}); !errors.Is(err, ErrNoBarrier) {
		t.Fatalf("expired token = %v, want ErrNoBarrier", err)
	}
	a.send(update(4)) // triggers a fresh request
	fresh := a.nextBarrier()
	if bytes.Equal(old, fresh) {
		t.Fatal("a new request reused the expired token")
	}
}

func TestAFailedStoreCallLeavesTheRoomUntouchedAndLaterRetries(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 3)
	token := a.nextBarrier()

	fs.set(func(s *fakeStore) { s.compactErr = errors.New("database exploded") })
	if err := upload(h, "ws", token, []byte{0xAA}, []byte{7}); err == nil || errors.Is(err, ErrNoBarrier) {
		t.Fatalf("upload = %v, want the store's error", err)
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.CompactionsFailed == 1 }, "failure counted")

	b := connect(t, h, "ws", 64)
	b.recvSync(protocol.SyncUpdate, 1) // full log, as before
	b.recvSync(protocol.SyncUpdate, 2)
	b.recvSync(protocol.SyncStep2, 3)
	b.recvSync(protocol.SyncStep1, protocol.EmptyStateVector...)

	b.disconnect() // only a is left to be asked (the relay may pick any peer)
	b.waitClosed()
	fs.set(func(s *fakeStore) { s.compactErr = nil })
	a.send(update(4)) // still past the threshold: the room asks again
	a.nextBarrier()
}

func TestWhenTheAskedClientLeavesAnotherIsAsked(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 3)
	asked := a.nextBarrier()

	b := connect(t, h, "ws", 64)
	_ = b
	a.disconnect()
	a.waitClosed()
	// b is the only peer left; the next trigger asks it, and the first token is dead.
	b.send(update(9))
	got := b.nextBarrier()
	if bytes.Equal(asked, got) {
		t.Fatal("the new request reused the old token")
	}
	if err := upload(h, "ws", asked, []byte{1}, []byte{1}); !errors.Is(err, ErrNoBarrier) {
		t.Fatalf("old token = %v, want ErrNoBarrier", err)
	}
}

func TestARoomLoadedFromASnapshotSendsItsVectorAndSeedsTheWatermark(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws", []byte{0xAA}, []byte{4}, []byte{5})
	fs.set(func(s *fakeStore) {
		s.marks["ws"] = 3 // entry 0 is a snapshot through row 3; rows 4 and 5 follow... ids 1..3 stand in
		s.vectors["ws"] = []byte{0x09}
	})
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.recvSync(protocol.SyncUpdate, 0xAA)
	a.recvSync(protocol.SyncUpdate, 4)
	a.recvSync(protocol.SyncStep2, 5)
	a.recvSync(protocol.SyncStep1, 0x09)
}

func TestRepeatedCompactionKeepsTheLogSmall(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(compactConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()

	next := byte(1)
	for round := 1; round <= 3; round++ {
		for i := 0; i < 3; i++ {
			a.send(update(next))
			next++
		}
		want := 0
		if round > 1 {
			want = 1 // the previous snapshot is still the first entry
		}
		eventually(t, "round persisted", func() bool { return len(fs.persisted("ws")) == want+3 })
		token := a.nextBarrier()
		if err := upload(h, "ws", token, []byte{0xA0 + byte(round)}, []byte{byte(round)}); err != nil {
			t.Fatalf("round %d: %v", round, err)
		}
		waitStats(t, h, func(s StatsSnapshot) bool { return s.Compactions == int64(round) }, "compaction applied")
		if n := len(fs.persisted("ws")); n != 1 {
			t.Fatalf("round %d: store holds %d entries, want exactly the snapshot", round, n)
		}
		time.Sleep(20 * time.Millisecond) // past CompactMinInterval
	}
}

// syncBuffer is a goroutine-safe log sink.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func TestACompactionIsLoggedForOperators(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	var sink syncBuffer
	cfg := compactConfig(fs)
	cfg.Logger = slog.New(slog.NewTextHandler(&sink, nil))
	h := New(cfg)
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	fill(t, fs, "ws", a, 3)
	if err := upload(h, "ws", a.nextBarrier(), []byte{0xAA}, []byte{7}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the compaction is logged", func() bool { return strings.Contains(sink.String(), "workspace compacted") })
}
