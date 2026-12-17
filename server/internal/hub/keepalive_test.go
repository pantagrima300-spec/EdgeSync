package hub

import (
	"bytes"
	"testing"
	"time"

	"edgesync/server/internal/protocol"
)

// readRaw returns every frame that arrives within d.
func readRaw(c *client, d time.Duration) [][]byte {
	var got [][]byte
	deadline := time.After(d)
	for {
		select {
		case m := <-c.conn.out:
			got = append(got, m)
		case <-deadline:
			return got
		}
	}
}

func TestKeepaliveFrameIsAnEmptyAwarenessUpdate(t *testing.T) {
	// 01 = awareness, 01 = one byte follows, 00 = zero clients. y-protocols applies it as a no-op and sends no reply.
	if want := []byte{0x01, 0x01, 0x00}; !bytes.Equal(keepaliveFrame, want) {
		t.Fatalf("keepalive frame = % x, want % x", keepaliveFrame, want)
	}
	f, err := protocol.Parse(keepaliveFrame) // the relay's own strict parser accepts it too
	if err != nil || f.Type != protocol.TypeAwareness || !bytes.Equal(f.Payload, []byte{0x00}) {
		t.Fatalf("parse = %+v, %v", f, err)
	}
}

func TestIdlePeerReceivesKeepalivesRepeatedly(t *testing.T) {
	h := New(Config{Keepalive: 30 * time.Millisecond})
	a := connect(t, h, "r", 64)
	a.preambleEmpty()
	got := readRaw(a, 400*time.Millisecond)
	if len(got) < 3 {
		t.Fatalf("an idle peer got %d frames in 400 ms, want several", len(got))
	}
	for _, m := range got {
		if !bytes.Equal(m, keepaliveFrame) {
			t.Fatalf("unexpected frame % x", m)
		}
	}
}

func TestPeerThatIsBeingSentTrafficGetsNoKeepalive(t *testing.T) {
	h := New(Config{Keepalive: 200 * time.Millisecond})
	a, b := connect(t, h, "r", 256), connect(t, h, "r", 256)
	a.preambleEmpty()
	b.preambleEmpty()
	stop := time.After(700 * time.Millisecond)
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	n := byte(0)
send:
	for {
		select {
		case <-tick.C:
			n++
			a.send(update(n, n))
		case <-stop:
			break send
		}
	}
	for _, m := range readRaw(b, 100*time.Millisecond) {
		if bytes.Equal(m, keepaliveFrame) {
			t.Fatal("a peer that was receiving updates every 50 ms was also sent a keepalive")
		}
	}
}

func TestKeepaliveCanBeTurnedOffAndDefaultsToTenSeconds(t *testing.T) {
	if got := (Config{}).WithDefaults().Keepalive; got != 10*time.Second {
		t.Fatalf("default keepalive = %v", got)
	}
	if got := (Config{Keepalive: -1}).WithDefaults().Keepalive; got >= 0 {
		t.Fatalf("negative keepalive was replaced by %v", got)
	}
	h := New(Config{Keepalive: -1})
	a := connect(t, h, "r", 16)
	a.preambleEmpty()
	a.expectNone(200 * time.Millisecond)
}

func TestKeepalivesAreNotCountedAsRoomTraffic(t *testing.T) {
	h := New(Config{Keepalive: 20 * time.Millisecond})
	a := connect(t, h, "r", 64)
	a.preambleEmpty()
	waitStats(t, h, func(s StatsSnapshot) bool { return s.FramesOut >= 2 }, "preamble counted")
	before := h.Stats().FramesOut
	if n := len(readRaw(a, 200*time.Millisecond)); n < 3 {
		t.Fatalf("only %d keepalives", n)
	}
	if after := h.Stats().FramesOut; after != before {
		t.Fatalf("frames_out moved from %d to %d because of keepalives", before, after)
	}
}
