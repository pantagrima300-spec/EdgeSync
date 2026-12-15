package hub

import (
	"context"
	"testing"
	"time"

	"edgesync/server/internal/protocol"
)

func connectAs(t *testing.T, h *Hub, roomID string, acc Access) *client {
	t.Helper()
	c := &client{t: t, conn: newFakeConn(64), serve: make(chan error, 1)}
	go func() { c.serve <- h.ServeAs(context.Background(), roomID, c.conn, acc) }()
	return c
}

func TestAViewersUpdatesAreDroppedNotBroadcastNotPersistedButItKeepsReading(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(fastPersistConfig(fs))
	editor := connect(t, h, "ws", 64)
	editor.preambleEmpty()
	viewer := connectAs(t, h, "ws", Access{Role: RoleViewer})
	viewer.recvSync(protocol.SyncStep2, protocol.EmptyUpdate...)

	// Both kinds of write frame a client can send.
	viewer.send(update(7))
	viewer.send(protocol.NewSync(protocol.SyncStep2, []byte{8}))
	editor.expectNone(200 * time.Millisecond)
	waitStats(t, h, func(s StatsSnapshot) bool { return s.ViewerWrites == 2 }, "both writes counted")
	if n := len(fs.persisted("ws")); n != 0 {
		t.Fatalf("a viewer's write reached the store: %d rows", n)
	}

	// Still connected, and still receives what editors write.
	editor.send(update(1))
	viewer.recvSync(protocol.SyncUpdate, 1)
	eventually(t, "editor write persisted", func() bool { return len(fs.persisted("ws")) == 1 })
}

func TestAViewerGetsTheLogButIsNeverAskedForItsState(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws", []byte{1}, []byte{2})
	h := New(fastPersistConfig(fs))
	viewer := connectAs(t, h, "ws", Access{Role: RoleViewer})
	viewer.recvSync(protocol.SyncUpdate, 1)
	viewer.recvSync(protocol.SyncStep2, 2)
	viewer.expectNone(200 * time.Millisecond) // no Step1: it could only be rejected

	editor := connect(t, h, "ws", 64)
	editor.recvSync(protocol.SyncUpdate, 1)
	editor.recvSync(protocol.SyncStep2, 2)
	editor.recvSync(protocol.SyncStep1, protocol.EmptyStateVector...) // editors still are
}

func TestAViewersPresenceIsStillShared(t *testing.T) {
	h := New(Config{})
	editor := connect(t, h, "r", 64)
	editor.preambleEmpty()
	viewer := connectAs(t, h, "r", Access{Role: RoleViewer})
	viewer.recvSync(protocol.SyncStep2, protocol.EmptyUpdate...)

	aw := protocol.NewAwareness([]byte{1, 2, 3})
	viewer.send(aw)
	got := editor.recv()
	if got.Type != protocol.TypeAwareness {
		t.Fatalf("editor got %+v, want the viewer's awareness frame", got)
	}
}

func TestOnlyAnEditorIsAskedForASnapshot(t *testing.T) {
	fs := newFakeStore()
	fs.addWorkspace("ws")
	h := New(compactConfig(fs))
	editor := connect(t, h, "ws", 64)
	editor.preambleEmpty()
	viewer := connectAs(t, h, "ws", Access{Role: RoleViewer})
	viewer.recvSync(protocol.SyncStep2, protocol.EmptyUpdate...)

	fill(t, fs, "ws", editor, 3)
	editor.nextBarrier()
	viewer.noBarrier(150 * time.Millisecond)

	// A room with only a viewer never asks anyone.
	fs.addWorkspace("solo")
	only := connectAs(t, h, "solo", Access{Role: RoleViewer})
	only.recvSync(protocol.SyncStep2, protocol.EmptyUpdate...)
	only.noBarrier(150 * time.Millisecond)
}

func TestAConnectionCannotOutliveItsToken(t *testing.T) {
	h := New(Config{})
	c := connectAs(t, h, "r", Access{Expires: time.Now().Add(120 * time.Millisecond)})
	c.preambleEmpty()
	start := time.Now()
	code, err := c.waitClosed()
	if code != CloseTokenExpired || err == nil {
		t.Fatalf("close = %d err = %v, want %d and an error", code, err, CloseTokenExpired)
	}
	if d := time.Since(start); d < 60*time.Millisecond || d > 2*time.Second {
		t.Fatalf("closed after %v, want about the token's remaining life", d)
	}
}

func TestAnAlreadyExpiredTokenClosesImmediately(t *testing.T) {
	h := New(Config{})
	c := connectAs(t, h, "r", Access{Expires: time.Now().Add(-time.Second)})
	if code, _ := c.waitClosed(); code != CloseTokenExpired {
		t.Fatalf("close = %d, want %d", code, CloseTokenExpired)
	}
}

func TestAnExpiryTimerDoesNotOutliveTheConnection(t *testing.T) {
	h := New(Config{})
	baseline := settledGoroutines()
	for i := 0; i < 20; i++ {
		c := connectAs(t, h, "r", Access{Expires: time.Now().Add(time.Hour)})
		c.preambleEmpty()
		c.disconnect()
		c.waitClosed()
	}
	expectGoroutinesAtMost(t, baseline)
}
