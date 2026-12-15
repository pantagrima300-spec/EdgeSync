package main

import (
	"testing"
	"time"
)

// A clock too coarse for the latencies we report invalidates every number, so check its resolution and that it
// tracks wall time (this exact check would have caught the Windows tick problem).
func TestClockHasMicrosecondResolutionAndTracksTime(t *testing.T) {
	distinct := map[int64]bool{}
	prev := clockNS()
	for i := 0; i < 20000; i++ {
		v := clockNS()
		if v < prev {
			t.Fatal("clock went backwards")
		}
		distinct[v] = true
		prev = v
	}
	if len(distinct) < 200 {
		t.Fatalf("only %d distinct readings in 20000 calls: clock is too coarse for microsecond latencies", len(distinct))
	}
	a := clockNS()
	time.Sleep(100 * time.Millisecond)
	if d := time.Duration(clockNS() - a); d < 95*time.Millisecond || d > 200*time.Millisecond {
		t.Fatalf("100ms sleep measured as %v", d)
	}
}
