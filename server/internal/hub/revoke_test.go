package hub

import (
	"context"
	"sort"
	"testing"
	"time"

	"edgesync/server/internal/protocol"
)

const (
	uA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	uB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
)

func revoke(h *Hub, ws, user, role string) int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return h.Revoke(ctx, ws, user, role)
}

func joined(t *testing.T, h *Hub, ws, user, role string) *client {
	t.Helper()
	c := connectAs(t, h, ws, Access{Role: role, UserID: user})
	c.preambleEmpty()
	return c
}

func TestRemovingAUserClosesAllTheirConnectionsAndNobodyElses(t *testing.T) {
	h := New(Config{})
	a1 := joined(t, h, "ws", uA, "editor")
	a2 := joined(t, h, "ws", uA, "editor") // a second tab
	b := joined(t, h, "ws", uB, "editor")
	other := joined(t, h, "other", uA, "editor") // same person, another workspace
	_, _ = a1, a2

	if n := revoke(h, "ws", uA, ""); n != 2 {
		t.Fatalf("closed %d connections, want 2", n)
	}
	for i, c := range []*client{a1, a2} {
		if code, err := c.waitClosed(); code != CloseAccessRemoved || err == nil {
			t.Fatalf("tab %d: close = %d, err = %v, want %d", i, code, err, CloseAccessRemoved)
		}
	}
	// Others are untouched and still work.
	b.expectNone(150 * time.Millisecond)
	other.expectNone(50 * time.Millisecond)
	if st := h.Stats(); st.Revoked != 2 || st.Peers != 2 {
		t.Fatalf("stats = %+v, want 2 revoked and 2 peers left", st)
	}
	b.send(update(9))
	// b is alone now, so nothing is echoed; the point is that it was not closed.
	b.expectNone(100 * time.Millisecond)
}

func TestUserIdsMatchWithoutRegardToCase(t *testing.T) {
	h := New(Config{})
	c := joined(t, h, "ws", uA, "editor")
	if n := revoke(h, "ws", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", ""); n != 1 {
		t.Fatalf("closed %d, want 1 (the database accepts either spelling of a UUID)", n)
	}
	if code, _ := c.waitClosed(); code != CloseAccessRemoved {
		t.Fatalf("close = %d", code)
	}
}

func TestChangingARoleClosesWithRoleChangedOnlyWhenWhatTheyMayDoChanges(t *testing.T) {
	h := New(Config{})
	editor := joined(t, h, "ws", uA, "editor")
	viewer := connectAs(t, h, "ws", Access{Role: RoleViewer, UserID: uB})
	viewer.recvSync(protocol.SyncStep2, protocol.EmptyUpdate...)

	// editor -> owner and viewer -> viewer change nothing that matters: stay connected.
	if n := revoke(h, "ws", uA, "owner"); n != 0 {
		t.Fatalf("editor->owner closed %d", n)
	}
	if n := revoke(h, "ws", uB, "viewer"); n != 0 {
		t.Fatalf("viewer->viewer closed %d", n)
	}
	editor.expectNone(100 * time.Millisecond)

	// editor -> viewer and viewer -> editor do.
	if n := revoke(h, "ws", uA, "viewer"); n != 1 {
		t.Fatalf("editor->viewer closed %d", n)
	}
	if code, _ := editor.waitClosed(); code != CloseRoleChanged {
		t.Fatalf("demoted editor: close = %d, want %d", code, CloseRoleChanged)
	}
	if n := revoke(h, "ws", uB, "editor"); n != 1 {
		t.Fatalf("viewer->editor closed %d", n)
	}
	if code, _ := viewer.waitClosed(); code != CloseRoleChanged {
		t.Fatalf("promoted viewer: close = %d, want %d", code, CloseRoleChanged)
	}
}

func TestRevokeIsANoOpForUnknownRoomsUnknownUsersAndUnauthenticatedPeers(t *testing.T) {
	h := New(Config{})
	anon := connect(t, h, "ws", 64) // no user id: authentication is off for this peer
	anon.preambleEmpty()
	named := joined(t, h, "ws", uA, "editor")

	if n := revoke(h, "no-such-room", uA, ""); n != 0 {
		t.Fatalf("unknown room: %d", n)
	}
	if n := revoke(h, "ws", uB, ""); n != 0 {
		t.Fatalf("unknown user: %d", n)
	}
	if n := revoke(h, "ws", "", ""); n != 0 {
		t.Fatalf("empty user id matched %d peers", n)
	}
	anon.expectNone(100 * time.Millisecond)
	named.expectNone(50 * time.Millisecond)
	if h.Stats().Revoked != 0 {
		t.Fatal("a no-op counted as a revocation")
	}
}

func TestARevokedPeerNoLongerReceivesOrSendsAnything(t *testing.T) {
	h := New(Config{})
	victim := joined(t, h, "ws", uA, "editor")
	keeper := joined(t, h, "ws", uB, "editor")
	revoke(h, "ws", uA, "")
	victim.waitClosed()
	keeper.send(update(5))
	keeper.expectNone(100 * time.Millisecond)
	// The room still works for the remaining peer and a new one sees its write.
	late := connectAs(t, h, "ws", Access{UserID: uB})
	if f := late.recv(); len(f.Payload) != 1 || f.Payload[0] != 5 {
		t.Fatalf("a new peer was not given the surviving write: %+v", f)
	}
}

func TestRevokeDoesNotBlockOnACancelledContext(t *testing.T) {
	h := New(Config{})
	joined(t, h, "ws", uA, "editor")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	done := make(chan struct{})
	go func() { h.Revoke(ctx, "ws", uA, ""); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Revoke ignored a cancelled context")
	}
}

func TestOccupantsListsDistinctAuthenticatedUsersAndRoomsAreListed(t *testing.T) {
	h := New(Config{})
	joined(t, h, "ws", uA, "editor")
	joined(t, h, "ws", uA, "editor")
	v := connectAs(t, h, "ws", Access{Role: RoleViewer, UserID: uB}) // viewers get no Step1, so no preambleEmpty
	v.recvSync(protocol.SyncStep2, protocol.EmptyUpdate...)
	c := connect(t, h, "ws", 64) // anonymous: not listed
	c.preambleEmpty()
	got := h.Occupants(context.Background(), "ws")
	sort.Strings(got)
	if len(got) != 2 || got[0] != uA || got[1] != uB {
		t.Fatalf("occupants = %v, want [%s %s]", got, uA, uB)
	}
	if h.Occupants(context.Background(), "nope") != nil {
		t.Fatal("unknown room has occupants")
	}
	if rooms := h.LiveRooms(); len(rooms) != 1 || rooms[0] != "ws" {
		t.Fatalf("rooms = %v", rooms)
	}
}

func TestRevocationRacingJoinsAndLeavesIsClean(t *testing.T) {
	h := New(Config{})
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
				revoke(h, "ws", uA, "")
			}
		}
	}()
	for i := 0; i < 40; i++ {
		c := connectAs(t, h, "ws", Access{UserID: uA})
		time.Sleep(time.Millisecond)
		c.disconnect()
		c.waitClosed()
	}
	close(stop)
	waitStats(t, h, func(s StatsSnapshot) bool { return s.Peers == 0 }, "all peers gone")
}
