package protocol

import (
	"bytes"
	"testing"
)

// Micro-benchmarks for the per-frame hot path. They measure CPU cost of parsing/encoding in isolation, not
// network behaviour: see loadtest/README.md for end-to-end numbers. Run: go test ./internal/protocol -bench . -benchmem

func benchPayload(n int) []byte { return bytes.Repeat([]byte{0x5a}, n) }

func BenchmarkParseUpdate(b *testing.B) {
	for _, size := range []int{100, 1000, 100_000} {
		frame := NewSync(SyncUpdate, benchPayload(size)).Encode()
		b.Run(sizeName(size), func(b *testing.B) {
			b.SetBytes(int64(len(frame)))
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				if _, err := Parse(frame); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkEncodeUpdate(b *testing.B) {
	for _, size := range []int{100, 1000, 100_000} {
		f := NewSync(SyncUpdate, benchPayload(size))
		b.Run(sizeName(size), func(b *testing.B) {
			b.SetBytes(int64(size))
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				_ = f.Encode()
			}
		})
	}
}

func sizeName(n int) string {
	switch {
	case n >= 1_000_000:
		return "1MB"
	case n >= 100_000:
		return "100KB"
	case n >= 1000:
		return "1KB"
	default:
		return "100B"
	}
}
