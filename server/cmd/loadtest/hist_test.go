package main

import (
	"math"
	"math/rand/v2"
	"sort"
	"testing"
)

// The percentiles we publish come from this histogram, so check it against exact sorting.
func TestHistogramPercentilesWithinTwoPercentOfExact(t *testing.T) {
	var h hist
	rng := rand.New(rand.NewPCG(1, 2))
	var xs []int64
	for i := 0; i < 200000; i++ {
		// log-normal-ish: mostly sub-ms with a heavy tail, like real latencies
		v := int64(math.Exp(rng.NormFloat64()*1.2+12.5)) + 2000
		xs = append(xs, v)
		h.add(v)
	}
	sort.Slice(xs, func(i, j int) bool { return xs[i] < xs[j] })
	for _, q := range []float64{0.5, 0.9, 0.95, 0.99} {
		exact := float64(xs[int(math.Ceil(q*float64(len(xs))))-1])
		got := h.quantile(q)
		if got < exact || got > exact*1.0201 {
			t.Errorf("q=%v exact=%v got=%v: not within [exact, exact*1.02]", q, exact, got)
		}
	}
	if int64(h.n.Load()) != int64(len(xs)) {
		t.Fatalf("count %d want %d", h.n.Load(), len(xs))
	}
	if h.max.Load() != xs[len(xs)-1] {
		t.Fatalf("max %d want %d", h.max.Load(), xs[len(xs)-1])
	}
}

func TestHistogramEdgeCases(t *testing.T) {
	var h hist
	if h.quantile(0.99) != 0 || h.mean() != 0 {
		t.Fatal("empty histogram must report zeros")
	}
	h.add(-5)
	if h.neg.Load() != 1 {
		t.Fatal("negative samples must be counted, never hidden")
	}
	h.add(1 << 62) // absurdly large lands in the last bucket instead of panicking
}

func TestPayloadRoundTripAndForeignFrames(t *testing.T) {
	in := loadMsg{peer: 7, seq: 42, sentNS: 123456789}
	got, ok := decodeLoad(encodeLoad(in, 100))
	if !ok || got != in {
		t.Fatalf("round trip: %+v ok=%v", got, ok)
	}
	if len(encodeLoad(in, 1)) < minPayloadSize {
		t.Fatal("size below the minimum must be raised")
	}
	// the relay's own frames (Step1 with an empty vector, awareness) are not load messages
	for _, f := range [][]byte{{0, 0, 1, 0}, {1, 1, 0}, {}, {0, 2, 3, 'E', 'S', 'L'}} {
		if _, ok := decodeLoad(f); ok {
			t.Fatalf("%v wrongly decoded", f)
		}
	}
	// two different messages never produce identical bytes (the relay drops duplicates)
	a, b := encodeLoad(loadMsg{peer: 1, seq: 1, sentNS: 5}, 40), encodeLoad(loadMsg{peer: 1, seq: 2, sentNS: 5}, 40)
	if string(a) == string(b) {
		t.Fatal("distinct seq must give distinct bytes")
	}
}
