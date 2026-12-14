package hub

import (
	"context"
	"io"
	"runtime"
	"sync"
	"testing"
	"time"

	"edgesync/server/internal/protocol"
)

// fakeConn is an in-memory Conn. The test plays the client:
//
//	client -> server: conn.in    (server's Read)
//	server -> client: conn.out   (server's Write)
type fakeConn struct {
	in    chan []byte
	out   chan []byte
	stuck chan struct{} // if non-nil, Read ignores ctx and blocks until closed

	failRead error // if non-nil, Read returns it immediately

	inOnce sync.Once

	mu       sync.Mutex
	closed   bool
	code     int
	reason   string
	closedCh chan struct{}
}

// newFakeConn: outBuf == 0 makes server writes block until the test reads, which is how
// tests simulate a client that stopped reading.
func newFakeConn(outBuf int) *fakeConn {
	return &fakeConn{
		in:       make(chan []byte, 4096),
		out:      make(chan []byte, outBuf),
		closedCh: make(chan struct{}),
	}
}

func (c *fakeConn) Read(ctx context.Context) ([]byte, error) {
	if c.failRead != nil {
		return nil, c.failRead
	}
	if c.stuck != nil {
		<-c.stuck
		return nil, io.EOF
	}
	select {
	case m, ok := <-c.in:
		if !ok {
			return nil, io.EOF
		}
		return m, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *fakeConn) Write(ctx context.Context, msg []byte) error {
	select {
	case c.out <- msg:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *fakeConn) Close(code int, reason string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		panic("hub closed the connection twice")
	}
	c.closed, c.code, c.reason = true, code, reason
	close(c.closedCh)
	return nil
}

// ---- test client wrapper ----------------------------------------------------------

type client struct {
	t     *testing.T
	conn  *fakeConn
	serve chan error // receives Serve's result
}

func connect(t *testing.T, h *Hub, roomID string, outBuf int) *client {
	t.Helper()
	c := &client{t: t, conn: newFakeConn(outBuf), serve: make(chan error, 1)}
	go func() { c.serve <- h.Serve(context.Background(), roomID, c.conn) }()
	return c
}

func (c *client) send(f protocol.Frame) { c.conn.in <- f.Encode() }
func (c *client) sendRaw(b []byte)      { c.conn.in <- b }
func (c *client) disconnect()           { c.conn.inOnce.Do(func() { close(c.conn.in) }) }

func (c *client) recv() protocol.Frame {
	c.t.Helper()
	select {
	case m := <-c.conn.out:
		f, err := protocol.Parse(m)
		if err != nil {
			c.t.Fatalf("server sent an unparseable frame % x: %v", m, err)
		}
		return f
	case <-time.After(3 * time.Second):
		c.t.Fatal("timed out waiting for a frame from the server")
		return protocol.Frame{}
	}
}

func (c *client) expectNone(d time.Duration) {
	c.t.Helper()
	select {
	case m := <-c.conn.out:
		c.t.Fatalf("unexpected frame from server: % x", m)
	case <-time.After(d):
	}
}

// preambleEmpty consumes the join preamble of an empty room and checks it.
func (c *client) preambleEmpty() {
	c.t.Helper()
	s2 := c.recv()
	if s2.Type != protocol.TypeSync || s2.Sync != protocol.SyncStep2 || string(s2.Payload) != string(protocol.EmptyUpdate) {
		c.t.Fatalf("expected Step2(empty update), got %+v", s2)
	}
	s1 := c.recv()
	if s1.Type != protocol.TypeSync || s1.Sync != protocol.SyncStep1 || string(s1.Payload) != string(protocol.EmptyStateVector) {
		c.t.Fatalf("expected Step1(empty state vector), got %+v", s1)
	}
}

// waitClosed waits for Serve to return and the connection to be closed; it returns the
// close code and Serve's error.
func (c *client) waitClosed() (int, error) {
	c.t.Helper()
	select {
	case err := <-c.serve:
		c.conn.mu.Lock()
		defer c.conn.mu.Unlock()
		if !c.conn.closed {
			c.t.Fatal("Serve returned without closing the connection")
		}
		return c.conn.code, err
	case <-time.After(5 * time.Second):
		c.t.Fatal("timed out waiting for Serve to return")
		return 0, nil
	}
}

// ---- helpers ---------------------------------------------------------------------

func update(b ...byte) protocol.Frame { return protocol.NewSync(protocol.SyncUpdate, b) }

func waitStats(t *testing.T, h *Hub, cond func(StatsSnapshot) bool, what string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond(h.Stats()) {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s; stats = %+v", what, h.Stats())
}

// settledGoroutines returns the goroutine count once earlier tests' stragglers are gone.
func settledGoroutines() int {
	for i := 0; i < 20; i++ {
		runtime.GC()
		time.Sleep(10 * time.Millisecond)
	}
	return runtime.NumGoroutine()
}

func expectGoroutinesAtMost(t *testing.T, baseline int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if runtime.NumGoroutine() <= baseline {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	buf := make([]byte, 1<<16)
	n := runtime.Stack(buf, true)
	t.Fatalf("goroutine leak: %d running, baseline %d\n%s", runtime.NumGoroutine(), baseline, buf[:n])
}
