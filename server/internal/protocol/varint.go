package protocol

import "errors"

// Yjs frames use lib0's "varuint": an unsigned integer in little-endian base-128.
// Each byte carries 7 bits of the number; the high bit (0x80) means "more bytes follow".
//
//	  0 -> 00
//	127 -> 7f
//	128 -> 80 01        (low 7 bits first: 128 = 0b1_0000000 -> 0x80 | 0, then 1)
//	300 -> ac 02
//
// That is why a 5000-byte update has the 2-byte length prefix `88 27`.

// maxVarUintLen is the longest encoding of a uint64 (ceil(64/7) = 10 bytes).
const maxVarUintLen = 10

var (
	// ErrTruncated means the input ended in the middle of a value or before the
	// number of bytes a length prefix promised.
	ErrTruncated = errors.New("protocol: truncated input")
	// ErrVarintOverflow means the varuint does not fit in 64 bits.
	ErrVarintOverflow = errors.New("protocol: varuint overflows uint64")
)

// ReadVarUint decodes a varuint from the start of b and returns the value and the
// number of bytes consumed. It never reads past len(b).
func ReadVarUint(b []byte) (value uint64, n int, err error) {
	var shift uint
	for i := 0; i < len(b); i++ {
		if i >= maxVarUintLen {
			return 0, 0, ErrVarintOverflow
		}
		c := b[i]
		// The 10th byte can contribute only 1 bit (64 = 9*7 + 1); more would overflow.
		if i == maxVarUintLen-1 && c > 1 {
			return 0, 0, ErrVarintOverflow
		}
		value |= uint64(c&0x7f) << shift
		if c&0x80 == 0 {
			return value, i + 1, nil
		}
		shift += 7
	}
	return 0, 0, ErrTruncated
}

// AppendVarUint appends the canonical (shortest) varuint encoding of v to dst.
func AppendVarUint(dst []byte, v uint64) []byte {
	for v >= 0x80 {
		dst = append(dst, byte(v)|0x80)
		v >>= 7
	}
	return append(dst, byte(v))
}
