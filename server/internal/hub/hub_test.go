package hub

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"testing"
	"time"

	"edgesync/server/internal/protocol"
)

func TestJoinEmptyRoomGetsStep2ThenStep1(t *testing.T) {
	h := New(Config{})
	a := connect(t, h, "r", 16)
	a.preambleEmpty()
	a.disconnect()
	if code, err := a.waitClosed(); code != CloseNormal || err != nil {
		t.Fatalf("close = %d, err = %v", code, err)
	}
}

func TestBroadcastExcludesSenderAndRelabelsStep2AsUpdate(t *testing.T) {
	h := New(Config{})
	a, b := connect(t, h, "r", 64), connect(t, h, "r", 64)
	a.preambleEmpty()
	b.preambleEmpty()

	a.send(protocol.NewSync(protocol.SyncStep2, []byte{1, 1})) // arrives as Step2...
	a.send(update(2, 2))

	for _, want := range [][]byte{{1, 1}, {2, 2}} {
		f := b.recv()
		// ...but peers must see it as an Update: a foreign Step2 would flip y-websocket's
		// `synced` flag on a client that has not finished its own sync.
		if f.Type != protocol.TypeSync || f.Sync != protocol.SyncUpdate || string(f.Payload) != string(want) {
			t.Fatalf("b got %+v, want Update % x", f, want)
		}
	}
	a.expectNone(50 * time.Millisecond) // never echoed to the sender
}

func TestLateJoinerReplayOrder(t *testing.T) {
	h := New(Config{})
	a := connect(t, h, "r", 64)
	a.preambleEmpty()
	a.send(update(1))
	a.send(update(2))
	a.send(update(3))
	waitStats(t, h, func(s StatsSnapshot) bool { return s.FramesIn >= 3 }, "3 frames in")
	// Make sure the room processed them before the joiner arrives.
	probe := connect(t, h, "r", 64)
	probe.recv() // some preamble frame; the room had handled earlier events by now

	c := connect(t, h, "r", 64)
	want := []struct {
		sync protocol.SyncType
		pay  []byte
	}{
		{protocol.SyncUpdate, []byte{1}},
		{protocol.SyncUpdate, []byte{2}},
		{protocol.SyncStep2, []byte{3}}, // the last log entry doubles as Step2
		{protocol.SyncStep1, protocol.EmptyStateVector},
	}
	for i, w := range want {
		f := c.recv()
		if f.Type != protocol.TypeSync || f.Sync != w.sync || string(f.Payload) != string(w.pay) {
			t.Fatalf("frame %d = %+v, want sync=%d payload % x", i, f, w.sync, w.pay)
		}
	}
}

func TestDuplicateUpdatesAreSuppressed(t *testing.T) {
	h := New(Config{})
	a, b := connect(t, h, "r", 64), connect(t, h, "r", 64)
	a.preambleEmpty()
	b.preambleEmpty()
	a.send(update(7, 7))
	a.send(update(7, 7))
	a.send(update(8))
	if f := b.recv(); string(f.Payload) != "\x07\x07" {
		t.Fatalf("first = % x", f.Payload)
	}
	if f := b.recv(); string(f.Payload) != "\x08" {
		t.Fatalf("second = % x (duplicate should have been dropped)", f.Payload)
	}
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Duplicates == 1 }, "1 duplicate")
}

func TestEmptyUpdateIsIgnoredButZeroLengthPayloadKicks(t *testing.T) {
	h := New(Config{})
	a, b := connect(t, h, "r", 64), connect(t, h, "r", 64)
	a.preambleEmpty()
	b.preambleEmpty()
	a.send(protocol.NewSync(protocol.SyncUpdate, protocol.EmptyUpdate))
	b.expectNone(50 * time.Millisecond)

	a.send(protocol.NewSync(protocol.SyncUpdate, nil)) // invalid Yjs update
	if code, err := a.waitClosed(); code != CloseUnsupportedData || err == nil {
		t.Fatalf("close = %d, err = %v", code, err)
	}
	b.expectNone(50 * time.Millisecond) // never forwarded
}

func TestClientStep1IsIgnored(t *testing.T) {
	h := New(Config{})
	a, b := connect(t, h, "r", 64), connect(t, h, "r", 64)
	a.preambleEmpty()
	b.preambleEmpty()
	a.send(protocol.NewSync(protocol.SyncStep1, protocol.EmptyStateVector))
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Ignored == 1 }, "ignored step1")
	a.expectNone(50 * time.Millisecond)
	b.expectNone(50 * time.Millisecond)
}

func TestAwarenessIsForwardedCachedAndQueryable(t *testing.T) {
	h := New(Config{})
	a, b := connect(t, h, "r", 64), connect(t, h, "r", 64)
	a.preambleEmpty()
	b.preambleEmpty()

	aw := protocol.NewAwareness([]byte{9, 9, 9})
	a.send(aw)
	if f := b.recv(); f.Type != protocol.TypeAwareness || string(f.Payload) != "\x09\x09\x09" {
		t.Fatalf("b got %+v", f)
	}
	a.expectNone(50 * time.Millisecond) // not echoed

	// A newcomer gets cached awareness in its preamble, after Step2 and Step1.
	c := connect(t, h, "r", 64)
	c.recv()
	c.recv()
	if f := c.recv(); f.Type != protocol.TypeAwareness || string(f.Payload) != "\x09\x09\x09" {
		t.Fatalf("c preamble awareness = %+v", f)
	}

	// QueryAwareness replays the others' frames to the requester only.
	b.send(protocol.Frame{Type: protocol.TypeQueryAwareness})
	if f := b.recv(); f.Type != protocol.TypeAwareness {
		t.Fatalf("query reply = %+v", f)
	}
	a.expectNone(50 * time.Millisecond)
}

func TestLogCapKicksOnlyTheSender(t *testing.T) {
	h := New(Config{MaxLogBytes: 10})
	a, b := connect(t, h, "r", 64), connect(t, h, "r", 64)
	a.preambleEmpty()
	b.preambleEmpty()

	a.send(update(1, 2, 3, 4, 5, 6, 7, 8)) // 8 bytes: fits
	if f := b.recv(); len(f.Payload) != 8 {
		t.Fatalf("b got %+v", f)
	}
	a.send(update(9, 9, 9, 9, 9, 9, 9, 9)) // would exceed 10
	code, err := a.waitClosed()
	var ce *CloseError
	if code != CloseTryAgainLater || !errors.As(err, &ce) {
		t.Fatalf("close = %d, err = %v", code, err)
	}
	b.expectNone(50 * time.Millisecond) // the rejected update was NOT broadcast
}

func TestSlowConsumerIsKickedWithoutAffectingOthers(t *testing.T) {
	// SendBuffer applies to EVERY peer, so the sender paces itself in batches smaller than
	// the buffer, and the healthy peer drains each batch. Only the peer that never reads
	// can fall behind.
	h := New(Config{SendBuffer: 16})
	a := connect(t, h, "r", 256)
	c := connect(t, h, "r", 256)
	slow := connect(t, h, "r", 0) // server writes to it block forever: it never reads
	a.preambleEmpty()
	c.preambleEmpty()
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Peers == 3 }, "3 peers")

	const batches, batchSize = 4, 10
	seq := byte(0)
	for b := 0; b < batches; b++ {
		first := seq
		for i := 0; i < batchSize; i++ {
			seq++
			a.send(update(seq))
		}
		for i := 0; i < batchSize; i++ {
			want := first + byte(i) + 1
			if f := c.recv(); len(f.Payload) != 1 || f.Payload[0] != want {
				t.Fatalf("healthy peer got %+v, want %d", f, want)
			}
		}
	}
	code, err := slow.waitClosed()
	var ce *CloseError
	if code != CloseTryAgainLater || !errors.As(err, &ce) {
		t.Fatalf("slow peer close = %d, err = %v", code, err)
	}
	a.expectNone(30 * time.Millisecond)
	if h.Stats().Kicks < 1 {
		t.Fatalf("kicks = %d", h.Stats().Kicks)
	}
}

func TestWriteTimeoutDisconnectsStalledPeer(t *testing.T) {
	h := New(Config{WriteTimeout: 50 * time.Millisecond})
	stalled := connect(t, h, "r", 0) // first preamble write blocks and times out
	code, _ := stalled.waitClosed()
	if code != CloseTryAgainLater {
		t.Fatalf("close = %d", code)
	}
}

func TestRoomFull(t *testing.T) {
	h := New(Config{MaxPeersPerRoom: 2})
	a, b := connect(t, h, "r", 16), connect(t, h, "r", 16)
	a.preambleEmpty()
	b.preambleEmpty()
	c := connect(t, h, "r", 16)
	code, err := c.waitClosed()
	if code != CloseTryAgainLater || !errors.Is(err, ErrRoomFull) {
		t.Fatalf("close = %d, err = %v", code, err)
	}
	// A different room is unaffected.
	d := connect(t, h, "other", 16)
	d.preambleEmpty()
}

func TestTooManyRooms(t *testing.T) {
	h := New(Config{MaxRooms: 1})
	a := connect(t, h, "one", 16)
	a.preambleEmpty()
	b := connect(t, h, "two", 16)
	if _, err := b.waitClosed(); !errors.Is(err, ErrTooManyRooms) {
		t.Fatalf("err = %v", err)
	}
}

func TestMalformedFramesAndUnknownTypes(t *testing.T) {
	h := New(Config{})
	a, b := connect(t, h, "r", 64), connect(t, h, "r", 64)
	a.preambleEmpty()
	b.preambleEmpty()

	for i := 0; i < 3; i++ {
		a.sendRaw([]byte{0x09}) // unknown type: tolerated MaxUnknownFrames (3) times
	}
	a.send(update(5)) // still served
	if f := b.recv(); string(f.Payload) != "\x05" {
		t.Fatalf("b got %+v", f)
	}
	a.sendRaw([]byte{0x09}) // 4th: too many
	if code, _ := a.waitClosed(); code != CloseUnsupportedData {
		t.Fatalf("close = %d", code)
	}

	// A structurally malformed sync frame closes immediately.
	c := connect(t, h, "r", 64)
	c.recv() // Step2 carrying the one stored update
	c.recv() // Step1 with an empty state vector
	c.sendRaw([]byte{0x00, 0x02, 0x05, 0x01})
	if code, _ := c.waitClosed(); code != CloseUnsupportedData {
		t.Fatalf("close = %d", code)
	}
}

func TestFrameTooBigClosesWith1009(t *testing.T) {
	h := New(Config{MaxFrameBytes: 64})
	a := connect(t, h, "r", 16)
	a.preambleEmpty()
	a.sendRaw(make([]byte, 100))
	if code, _ := a.waitClosed(); code != CloseMessageTooBig {
		t.Fatalf("close = %d", code)
	}
}

func TestRoomIsEvictedAndRecreatedEmpty(t *testing.T) {
	h := New(Config{})
	a := connect(t, h, "r", 16)
	a.preambleEmpty()
	a.send(update(1))
	a.disconnect()
	a.waitClosed()
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Rooms == 0 && s.Peers == 0 }, "room eviction")

	b := connect(t, h, "r", 16)
	b.preambleEmpty() // the in-memory log died with the room (M4 adds persistence)
}

func TestRoomsAreIsolated(t *testing.T) {
	h := New(Config{})
	a, b := connect(t, h, "alpha", 16), connect(t, h, "beta", 16)
	a.preambleEmpty()
	b.preambleEmpty()
	a.send(update(1))
	a.send(protocol.NewAwareness([]byte{4}))
	b.expectNone(80 * time.Millisecond)
}

// A burst of joins and leaves on the same few rooms exercises the eviction/retry path and,
// under -race, every cross-goroutine access.
func TestJoinLeaveStorm(t *testing.T) {
	baseline := settledGoroutines()
	h := New(Config{})
	var wg sync.WaitGroup
	for i := 0; i < 300; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := fmt.Sprintf("room-%d", i%3)
			c := connect(t, h, id, 512)
			if i%2 == 0 {
				c.send(update(byte(i), byte(i>>8)))
			}
			if i%5 == 0 {
				c.send(protocol.NewAwareness([]byte{byte(i), 1}))
			}
			if i%7 == 0 {
				time.Sleep(time.Millisecond)
			}
			c.disconnect()
			select {
			case <-c.serve:
			case <-time.After(10 * time.Second):
				t.Errorf("Serve did not return for peer %d", i)
			}
		}(i)
	}
	wg.Wait()
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Peers == 0 && s.Rooms == 0 }, "empty hub")
	expectGoroutinesAtMost(t, baseline)
}

func TestFanOutEveryPeerReceivesEveryoneElsesFramesInOrder(t *testing.T) {
	const peers, per = 8, 50
	// Every peer is sent (peers-1)*per = 350 frames in a burst before the test reads any. The default
	// 256-frame send buffer would make this test depend on the writer goroutines keeping up (under
	// -race and load they sometimes do not, and the hub then correctly kicks the peer as a slow
	// consumer). A buffer larger than the burst makes overflow impossible by construction.
	h := New(Config{SendBuffer: peers * per * 2})
	cs := make([]*client, peers)
	for i := range cs {
		cs[i] = connect(t, h, "r", 2048)
	}
	for _, c := range cs {
		c.preambleEmpty()
	}

	var sendWG sync.WaitGroup
	for i, c := range cs {
		sendWG.Add(1)
		go func() {
			defer sendWG.Done()
			for s := 0; s < per; s++ {
				c.send(update(byte(i), byte(s), 0xAA))
			}
		}()
	}
	sendWG.Wait()

	for me, c := range cs {
		next := make(map[byte]byte) // per-sender next expected sequence number
		for k := 0; k < (peers-1)*per; k++ {
			f := c.recv()
			if f.Sync != protocol.SyncUpdate || len(f.Payload) != 3 {
				t.Fatalf("peer %d got %+v", me, f)
			}
			sender, seq := f.Payload[0], f.Payload[1]
			if int(sender) == me {
				t.Fatalf("peer %d received its own frame", me)
			}
			if seq != next[sender] {
				t.Fatalf("peer %d: sender %d seq %d, want %d (per-sender order broken)", me, sender, seq, next[sender])
			}
			next[sender]++
		}
		c.expectNone(20 * time.Millisecond)
	}
}

func TestShutdownClosesEveryoneWith1001(t *testing.T) {
	baseline := settledGoroutines()
	h := New(Config{})
	cs := []*client{
		connect(t, h, "r1", 16), connect(t, h, "r1", 16), connect(t, h, "r2", 16),
	}
	for _, c := range cs {
		c.preambleEmpty()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := h.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	for i, c := range cs {
		code, err := c.waitClosed()
		var ce *CloseError
		if code != CloseGoingAway || !errors.As(err, &ce) {
			t.Fatalf("peer %d: close = %d, err = %v", i, code, err)
		}
	}
	// New connections are refused after shutdown.
	late := connect(t, h, "r1", 16)
	if code, err := late.waitClosed(); code != CloseGoingAway || !errors.Is(err, ErrShuttingDown) {
		t.Fatalf("late: close = %d, err = %v", code, err)
	}
	expectGoroutinesAtMost(t, baseline)
}

func TestShutdownTimesOutOnAPeerThatNeverReturns(t *testing.T) {
	h := New(Config{})
	conn := newFakeConn(16)
	conn.stuck = make(chan struct{}) // Read ignores ctx: a misbehaving Conn implementation
	served := make(chan error, 1)
	go func() { served <- h.Serve(context.Background(), "r", conn) }()
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Peers == 1 }, "peer joined")

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if err := h.Shutdown(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Shutdown err = %v, want deadline exceeded", err)
	}
	close(conn.stuck) // let the stuck goroutine finish so the test does not leak it
	select {
	case <-served:
	case <-time.After(3 * time.Second):
		t.Fatal("Serve never returned after unblocking")
	}
	_ = io.EOF
}

func TestUnsupportedDataFromConnClosesWith1003(t *testing.T) {
	h := New(Config{})
	conn := newFakeConn(16)
	conn.failRead = ErrUnsupportedData // what the WebSocket adapter returns for a text frame
	served := make(chan error, 1)
	go func() { served <- h.Serve(context.Background(), "r", conn) }()
	select {
	case err := <-served:
		var ce *CloseError
		if !errors.As(err, &ce) || ce.Code != CloseUnsupportedData {
			t.Fatalf("err = %v, want CloseError 1003", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Serve did not return")
	}
	if conn.code != CloseUnsupportedData {
		t.Fatalf("close code = %d", conn.code)
	}
}
