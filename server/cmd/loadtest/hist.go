package main

import (
	"math"
	"sync/atomic"
)

// hist is a lock-free log-scaled latency histogram: bucket i covers (1µs*1.02^(i-1), 1µs*1.02^i], so any
// reported percentile is within 2% of the true sample. Memory is fixed (no per-sample storage), which keeps
// a 500k-sample run cheap. Values are nanoseconds.
const (
	histBuckets = 1200
	histGrowth  = 1.02
	histBase    = 1000.0 // ns: everything below 1µs lands in bucket 0
)

var logGrowth = math.Log(histGrowth)

type hist struct {
	b   [histBuckets]atomic.Int64
	n   atomic.Int64
	sum atomic.Int64
	max atomic.Int64
	neg atomic.Int64 // negative samples (a clock bug if ever non-zero)
}

func bucketOf(ns int64) int {
	if ns < int64(histBase) {
		return 0
	}
	i := 1 + int(math.Log(float64(ns)/histBase)/logGrowth)
	if i >= histBuckets {
		i = histBuckets - 1
	}
	return i
}

func bucketUpper(i int) float64 {
	if i == 0 {
		return histBase
	}
	return histBase * math.Pow(histGrowth, float64(i))
}

func (h *hist) add(ns int64) {
	if ns < 0 {
		h.neg.Add(1)
		ns = 0
	}
	h.b[bucketOf(ns)].Add(1)
	h.n.Add(1)
	h.sum.Add(ns)
	for {
		m := h.max.Load()
		if ns <= m || h.max.CompareAndSwap(m, ns) {
			return
		}
	}
}

// quantile returns the q-quantile in nanoseconds (upper edge of the bucket holding the sample of that rank).
func (h *hist) quantile(q float64) float64 {
	n := h.n.Load()
	if n == 0 {
		return 0
	}
	rank := int64(math.Ceil(q * float64(n)))
	if rank < 1 {
		rank = 1
	}
	var cum int64
	for i := 0; i < histBuckets; i++ {
		cum += h.b[i].Load()
		if cum >= rank {
			return bucketUpper(i)
		}
	}
	return float64(h.max.Load())
}

func (h *hist) mean() float64 {
	n := h.n.Load()
	if n == 0 {
		return 0
	}
	return float64(h.sum.Load()) / float64(n)
}
