package hub

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"edgesync/server/internal/protocol"
)

// benchConn is a Conn with no network: Read yields frames the benchmark pushes, Write only counts. So this
// measures the hub's own cost (room actor, log append, fan-out to per-peer queues, writer goroutines), not the
// WebSocket stack or the kernel. End-to-end numbers are in loadtest/README.md.
type benchConn struct {
	in   chan []byte
	recv *atomic.Int64
	done chan struct{}
	once sync.Once
}

func (c *benchConn) Read(ctx context.Context) ([]byte, error) {
	select {
	case m := <-c.in:
		return m, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.done:
		return nil, io.EOF
	}
}
func (c *benchConn) Write(ctx context.Context, msg []byte) error { c.recv.Add(1); return nil }
func (c *benchConn) Close(code int, reason string) error {
	c.once.Do(func() { close(c.done) })
	return nil
}

// BenchmarkRoomFanOut: one writer sends b.N unique updates into a room of N peers; the benchmark ends when
// every other peer has received every update. ns/op is per update (so per N-1 deliveries); the custom metric
// gives the per-delivery cost. The sender is paced so no peer's send queue overflows (a slow-consumer kick
// would make the run meaningless): see the loop below.
func BenchmarkRoomFanOut(b *testing.B) {
	for _, n := range []int{2, 10, 50, 100} {
		b.Run(fmt.Sprintf("peers=%d", n), func(b *testing.B) {
			var recv atomic.Int64
			h := New(Config{MaxPeersPerRoom: n + 1, SendBuffer: 4096})
			ctx, cancel := context.WithCancel(context.Background())
			var wg sync.WaitGroup
			conns := make([]*benchConn, n)
			for i := range conns {
				conns[i] = &benchConn{in: make(chan []byte, 1024), recv: &recv, done: make(chan struct{})}
				wg.Add(1)
				go func() { defer wg.Done(); _ = h.Serve(ctx, "bench-room", conns[i]) }()
			}
			for h.Stats().Peers < int64(n) {
				runtime.Gosched()
			}
			// let the join preambles drain, then take the baseline
			prev := int64(-1)
			for recv.Load() != prev {
				prev = recv.Load()
				time.Sleep(20 * time.Millisecond)
			}
			base := recv.Load()
			frames := make([][]byte, b.N)
			for i := range frames {
				p := make([]byte, 64)
				binary.BigEndian.PutUint64(p, uint64(i)+1) // unique: the hub drops byte-identical updates
				frames[i] = protocol.NewSync(protocol.SyncUpdate, p).Encode()
			}
			want := int64(b.N) * int64(n-1)
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				// keep at most ~1000 updates in flight so queues (4096) never overflow
				for int64(i)*int64(n-1)-(recv.Load()-base) > 1000*int64(n-1) {
					runtime.Gosched()
				}
				conns[0].in <- frames[i]
			}
			for recv.Load()-base < want {
				runtime.Gosched()
			}
			b.StopTimer()
			b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(want), "ns/delivery")
			if k := h.Stats().Kicks; k != 0 {
				b.Fatalf("%d peers were kicked: the measurement is invalid", k)
			}
			cancel()
			wg.Wait()
		})
	}
}
