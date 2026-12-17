// Package protocol parses and builds EdgeSync WebSocket frames.
//
// The wire format is the one spoken by the stock y-websocket client (see docs/protocol.md):
//
//	frame      = type  body
//	type       = 1 byte:  0 sync | 1 awareness | 2 auth | 3 query-awareness
//	sync body  = syncType(1 byte: 0 step1 | 1 step2 | 2 update)  varUint8Array
//	awareness  = varUint8Array
//	query      = (empty)
//	varUint8Array = varuint(length) bytes
//
// This package deliberately does NOT interpret the Yjs payload (state vectors, updates,
// awareness states). The relay has no Yjs engine; it only needs to know which kind of
// frame it holds and where the payload is. Everything here is pure and allocation-light
// so it can be fuzzed and used on the hot path.
package protocol

import "errors"

// MessageType is the top-level frame type.
type MessageType byte

const (
	TypeSync           MessageType = 0
	TypeAwareness      MessageType = 1
	TypeAuth           MessageType = 2
	TypeQueryAwareness MessageType = 3

	// TypeBarrier is an EdgeSync extension (not part of y-websocket): the relay asks ONE client to
	// upload a snapshot. Body = the raw 16-byte request token (no length prefix). Relay -> client
	// only; a client that sends one is treated like any unknown type.
	TypeBarrier MessageType = 100
)

// SyncType is the sub-type of a TypeSync frame.
type SyncType byte

const (
	SyncStep1  SyncType = 0 // payload: state vector ("what I have")
	SyncStep2  SyncType = 1 // payload: update ("what you lacked")
	SyncUpdate SyncType = 2 // payload: incremental update
)

// Byte strings every Yjs implementation agrees on (verified against real Yjs in tests).
var (
	// EmptyUpdate is Y.encodeStateAsUpdate of a brand-new doc: zero structs, empty delete set.
	EmptyUpdate = []byte{0x00, 0x00}
	// EmptyStateVector is Y.encodeStateVector of a brand-new doc.
	EmptyStateVector = []byte{0x00}
	// EmptyAwarenessUpdate is an awareness update that names no client (a varuint count of 0). Applying it changes
	// nothing and a client does not answer it, so the relay uses it as a keepalive (see hub.Config.Keepalive).
	EmptyAwarenessUpdate = []byte{0x00}
)

var (
	ErrEmpty           = errors.New("protocol: empty frame")
	ErrUnknownType     = errors.New("protocol: unknown message type")
	ErrUnknownSyncType = errors.New("protocol: unknown sync type")
	ErrTrailingData    = errors.New("protocol: unexpected bytes after frame body")
)

// Frame is a parsed frame. Payload ALIASES the input slice passed to Parse (no copy):
// the caller must not modify or reuse that buffer while the Frame is in use. The hub
// copies when it needs to keep a payload (e.g. appending to a room's update log).
type Frame struct {
	Type    MessageType
	Sync    SyncType // meaningful only when Type == TypeSync
	Payload []byte
}

// Parse validates msg as exactly one frame. It is strict: unknown types, unknown sync
// sub-types, length prefixes that disagree with the data, and trailing bytes are all
// errors. Strictness is cheap protection for a relay that forwards bytes to other peers.
//
// Types are single bytes. lib0 would also accept multi-byte varuint encodings of 0..3
// (e.g. 0x80 0x00); no real client sends them, so they are rejected as unknown types.
//
// Parse never allocates based on a length prefix: it only slices msg, so a frame that
// claims a huge payload cannot cost more than the bytes actually received.
func Parse(msg []byte) (Frame, error) {
	if len(msg) == 0 {
		return Frame{}, ErrEmpty
	}
	t := MessageType(msg[0])
	rest := msg[1:]

	switch t {
	case TypeSync:
		if len(rest) == 0 {
			return Frame{}, ErrTruncated
		}
		st := SyncType(rest[0])
		if st > SyncUpdate {
			return Frame{}, ErrUnknownSyncType
		}
		payload, err := readBytes(rest[1:])
		if err != nil {
			return Frame{}, err
		}
		return Frame{Type: TypeSync, Sync: st, Payload: payload}, nil

	case TypeAwareness:
		payload, err := readBytes(rest)
		if err != nil {
			return Frame{}, err
		}
		return Frame{Type: TypeAwareness, Payload: payload}, nil

	case TypeQueryAwareness:
		if len(rest) != 0 {
			return Frame{}, ErrTrailingData
		}
		return Frame{Type: TypeQueryAwareness}, nil

	case TypeAuth:
		// Clients never send auth frames; accept the type so the hub can ignore it
		// deliberately instead of treating it as a protocol violation. Body is opaque.
		return Frame{Type: TypeAuth, Payload: rest}, nil

	default:
		return Frame{}, ErrUnknownType
	}
}

// readBytes reads a varUint8Array that must consume all of b.
func readBytes(b []byte) ([]byte, error) {
	length, n, err := ReadVarUint(b)
	if err != nil {
		return nil, err
	}
	body := b[n:]
	// Compare as uint64 so a hostile length cannot overflow an int conversion.
	if length > uint64(len(body)) {
		return nil, ErrTruncated
	}
	if length < uint64(len(body)) {
		return nil, ErrTrailingData
	}
	return body, nil
}

// Encode returns the canonical wire form of f. Parse(f.Encode()) yields an equal frame.
func (f Frame) Encode() []byte {
	switch f.Type {
	case TypeSync:
		out := make([]byte, 0, 2+maxVarUintLen+len(f.Payload))
		out = append(out, byte(TypeSync), byte(f.Sync))
		out = AppendVarUint(out, uint64(len(f.Payload)))
		return append(out, f.Payload...)
	case TypeAwareness:
		out := make([]byte, 0, 1+maxVarUintLen+len(f.Payload))
		out = append(out, byte(TypeAwareness))
		out = AppendVarUint(out, uint64(len(f.Payload)))
		return append(out, f.Payload...)
	case TypeQueryAwareness:
		return []byte{byte(TypeQueryAwareness)}
	default:
		out := make([]byte, 0, 1+len(f.Payload))
		out = append(out, byte(f.Type))
		return append(out, f.Payload...)
	}
}

// NewSync builds a sync frame.
func NewSync(t SyncType, payload []byte) Frame {
	return Frame{Type: TypeSync, Sync: t, Payload: payload}
}

// NewBarrier builds a compaction request carrying token.
func NewBarrier(token []byte) Frame { return Frame{Type: TypeBarrier, Payload: token} }

// NewAwareness builds an awareness frame.
func NewAwareness(payload []byte) Frame {
	return Frame{Type: TypeAwareness, Payload: payload}
}
