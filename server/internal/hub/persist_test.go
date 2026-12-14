package hub

import (
	"context"
	"testing"
	"time"

	"edgesync/server/internal/protocol"
)

// recvUpdates reads n frames and returns their payloads and sync types.
func (c *client) recvSync(want protocol.SyncType, payload ...byte) {
	c.t.Helper()
	f := c.recv()
	if f.Type != protocol.TypeSync || f.Sync != want || string(f.Payload) != string(payload) {
		c.t.Fatalf("got %+v, want sync=%d payload % x", f, want, payload)
	}
}

func TestLoadedRoomReplaysPersistedUpdatesInPreamble(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws", []byte{1}, []byte{2}, []byte{3})
	h := New(fastPersistConfig(fs))

	c := connect(t, h, "ws", 64)
	c.recvSync(protocol.SyncUpdate, 1)
	c.recvSync(protocol.SyncUpdate, 2)
	c.recvSync(protocol.SyncStep2, 3) // last entry doubles as Step2, exactly as for an in-memory log
	c.recvSync(protocol.SyncStep1, protocol.EmptyStateVector...)

	fs.addWorkspace("empty")
	e := connect(t, h, "empty", 64)
	e.preambleEmpty()
}

func TestJoinsWaitForASlowLoad(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws", []byte{9})
	gate := make(chan struct{})
	fs.set(func(s *fakeStore) { s.loadGate = gate })
	h := New(fastPersistConfig(fs))

	a := connect(t, h, "ws", 64)
	b := connect(t, h, "ws", 64)
	a.expectNone(150 * time.Millisecond) // still loading: nothing sent, nothing failed
	close(gate)
	a.recvSync(protocol.SyncStep2, 9)
	b.recvSync(protocol.SyncStep2, 9)
	fs.mu.Lock()
	defer fs.mu.Unlock()
	if fs.loads != 1 {
		t.Fatalf("the room was loaded %d times, want 1 (joiners share one load)", fs.loads)
	}
}

func TestFailedLoadClosesWith1013ThenTheNextJoinRetries(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws", []byte{7})
	fs.set(func(s *fakeStore) { s.loadErrs = 1 })
	h := New(fastPersistConfig(fs))

	a := connect(t, h, "ws", 64)
	code, err := a.waitClosed()
	if code != CloseTryAgainLater || err == nil {
		t.Fatalf("close = %d err = %v, want 1013 and an error", code, err)
	}
	a.conn.mu.Lock()
	reason := a.conn.reason
	a.conn.mu.Unlock()
	if reason != "workspace storage unavailable" {
		t.Fatalf("reason %q must not leak the database error", reason)
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Rooms == 0 && s.LoadFailures == 1 }, "failed room evicted")

	b := connect(t, h, "ws", 64)
	b.recvSync(protocol.SyncStep2, 7) // the retry loaded fine
}

func TestUnknownWorkspaceIsAPolicyViolation(t *testing.T) {
	h := New(fastPersistConfig(newFakeStore()))
	c := connect(t, h, "nope", 64)
	if code, _ := c.waitClosed(); code != ClosePolicyViolation {
		t.Fatalf("close = %d, want 1008", code)
	}
	if err := h.Preflight(context.Background(), "nope"); err != ErrWorkspaceNotFound {
		t.Fatalf("preflight = %v", err)
	}
}

func TestBroadcastDoesNotWaitForTheStore(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	gate := make(chan struct{})
	fs.set(func(s *fakeStore) { s.appendGate = gate })
	h := New(fastPersistConfig(fs))

	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	b := connect(t, h, "ws", 64)
	b.preambleEmpty()

	a.send(update(1))
	b.recvSync(protocol.SyncUpdate, 1) // delivered while the "database" is completely blocked
	if got := fs.persisted("ws"); len(got) != 0 {
		t.Fatalf("persisted %v while the store was blocked", got)
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Pending == 1 }, "one update pending")

	close(gate)
	eventually(t, "update persisted", func() bool { return len(fs.persisted("ws")) == 1 })
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Pending == 0 && s.Persisted == 1 }, "pending drained")
}

func TestPersistedOrderMatchesArrivalOrder(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(fastPersistConfig(fs))
	a := connect(t, h, "ws", 4096)
	a.preambleEmpty()

	var want [][]byte
	for i := 0; i < 300; i++ {
		u := []byte{byte(i >> 8), byte(i), 0xAA} // distinct payloads
		want = append(want, u)
		a.send(update(u...))
	}
	eventually(t, "all persisted", func() bool { return len(fs.persisted("ws")) == len(want) })
	if flat(fs.persisted("ws")) != flat(want) {
		t.Fatal("database order differs from arrival order")
	}
}

func TestTransientFailuresAreRetriedWithoutGapsOrDuplicates(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	fs.set(func(s *fakeStore) { s.failAppends = 4 })
	h := New(fastPersistConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()

	var want [][]byte
	for i := 1; i <= 20; i++ {
		want = append(want, []byte{byte(i)})
		a.send(update(byte(i)))
	}
	eventually(t, "all persisted after failures", func() bool { return len(fs.persisted("ws")) == 20 })
	if flat(fs.persisted("ws")) != flat(want) {
		t.Fatalf("got %q, want %q", flat(fs.persisted("ws")), flat(want))
	}
	s := h.Stats()
	if s.PersistErrors < 4 {
		t.Fatalf("PersistErrors = %d, want >= 4", s.PersistErrors)
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Degraded == 0 && s.Pending == 0 }, "recovered")
}

func TestPermanentRejectionDropsOnlyThePoisonPayload(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	gate := make(chan struct{})
	fs.set(func(s *fakeStore) {
		s.appendGate = gate
		s.poison = func(p []byte) bool { return len(p) > 0 && p[0] == 0xEE }
	})
	h := New(fastPersistConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()

	for _, b := range []byte{1, 2, 0xEE, 3} { // all four land in one batch
		a.send(update(b))
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Pending == 4 }, "4 pending")
	close(gate)

	eventually(t, "good updates persisted", func() bool { return len(fs.persisted("ws")) == 3 })
	if got := flat(fs.persisted("ws")); got != "\x01|\x02|\x03|" {
		t.Fatalf("persisted %q, want 1,2,3 without the poison payload", got)
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.PersistDropped == 1 && s.Pending == 0 }, "poison dropped")

	a.send(update(4)) // the room still works afterwards
	eventually(t, "later update persisted", func() bool { return len(fs.persisted("ws")) == 4 })
}

func TestPendingCapRefusesOnlyTheSender(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	fs.set(func(s *fakeStore) { s.appendGate = make(chan struct{}) })
	cfg := fastPersistConfig(fs)
	cfg.MaxPendingBytes = 10
	h := New(cfg)

	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	b := connect(t, h, "ws", 64)
	b.preambleEmpty()

	a.send(update(1, 2, 3, 4, 5, 6)) // 6 of 10 bytes
	b.recvSync(protocol.SyncUpdate, 1, 2, 3, 4, 5, 6)
	a.send(update(7, 8, 9, 10, 11, 12)) // would be 12 > 10
	if code, _ := a.waitClosed(); code != CloseTryAgainLater {
		t.Fatalf("sender close = %d, want 1013", code)
	}
	b.expectNone(100 * time.Millisecond) // the refused update was never broadcast
	select {
	case err := <-b.serve:
		t.Fatalf("the other peer was disconnected too: %v", err)
	default:
	}
}

func TestDirtyRoomSurvivesItsLastPeerAndServesTheCompleteLog(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	gate := make(chan struct{})
	fs.set(func(s *fakeStore) { s.appendGate = gate })
	h := New(fastPersistConfig(fs))

	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	a.send(update(1))
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Pending == 1 }, "pending")
	a.disconnect()
	a.waitClosed()

	time.Sleep(150 * time.Millisecond)
	if s := h.Stats(); s.Rooms != 1 {
		t.Fatalf("rooms = %d: a room with unsaved updates must not be evicted", s.Rooms)
	}
	b := connect(t, h, "ws", 64) // would load a STALE (empty) document if the room had been dropped
	b.recvSync(protocol.SyncStep2, 1)

	close(gate)
	eventually(t, "persisted", func() bool { return len(fs.persisted("ws")) == 1 })
	b.disconnect()
	b.waitClosed()
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Rooms == 0 }, "clean empty room evicted")
}

func TestEvictionWaitsForTheFlushSoANewRoomSeesEverything(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	fs.set(func(s *fakeStore) { s.appendDelay = 120 * time.Millisecond })
	h := New(fastPersistConfig(fs))

	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	a.send(update(1))
	a.send(update(2))
	a.send(update(3))
	waitStats(t, h, func(s StatsSnapshot) bool { return s.FramesIn >= 3 }, "frames in")
	a.disconnect()
	a.waitClosed()

	b := connect(t, h, "ws", 64) // arrives while the writes are still in flight
	b.recvSync(protocol.SyncUpdate, 1)
	b.recvSync(protocol.SyncUpdate, 2)
	b.recvSync(protocol.SyncStep2, 3)
}

func TestReloadedRoomStillDropsDuplicates(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws", []byte{1})
	h := New(fastPersistConfig(fs))
	a := connect(t, h, "ws", 64)
	a.recvSync(protocol.SyncStep2, 1)
	a.recvSync(protocol.SyncStep1, protocol.EmptyStateVector...)

	a.send(update(1)) // a client re-pushing something we already hold (the M3e crash-repair path)
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Duplicates == 1 }, "duplicate dropped")
	time.Sleep(50 * time.Millisecond)
	if got := flat(fs.persisted("ws")); got != "\x01|" {
		t.Fatalf("persisted %q: the duplicate must not be stored again", got)
	}
}

func TestShutdownWaitsForPendingWrites(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	fs.set(func(s *fakeStore) { s.appendDelay = 200 * time.Millisecond })
	h := New(fastPersistConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	a.send(update(1))
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Pending == 1 }, "pending")

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := h.Shutdown(ctx); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	if got := fs.persisted("ws"); len(got) != 1 {
		t.Fatalf("shutdown returned before the pending update was saved: %v", got)
	}
}

func TestShutdownGivesUpAtItsDeadlineWhenTheStoreIsStuck(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	gate := make(chan struct{})
	fs.set(func(s *fakeStore) { s.appendGate = gate })
	h := New(fastPersistConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	a.send(update(1))
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Pending == 1 }, "pending")

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if err := h.Shutdown(ctx); err == nil {
		t.Fatal("shutdown should report that it timed out")
	}
	close(gate) // let the stuck write finish so no goroutine outlives the test
	eventually(t, "late flush", func() bool { return len(fs.persisted("ws")) == 1 })
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Rooms == 0 }, "room finished after the deadline")
}

func TestIdleRoomWithoutPeersIsDropped(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	cfg := fastPersistConfig(fs)
	cfg.IdleRoomTimeout = 60 * time.Millisecond
	h := New(cfg)
	if _, err := h.getOrCreate("ws"); err != nil { // a room whose first joiner gave up
		t.Fatal(err)
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Rooms == 0 }, "idle room dropped")
}

func TestPersistenceLeavesNoGoroutinesBehind(t *testing.T) {
	baseline := settledGoroutines()
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(fastPersistConfig(fs))
	a := connect(t, h, "ws", 64)
	a.preambleEmpty()
	a.send(update(1))
	a.disconnect()
	a.waitClosed()
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Rooms == 0 && s.Pending == 0 }, "clean")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := h.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	expectGoroutinesAtMost(t, baseline)
}
