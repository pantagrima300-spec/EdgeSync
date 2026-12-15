package main

import (
	"encoding/binary"

	"edgesync/server/internal/protocol"
)

// A load message is a well-formed sync Update frame whose payload is NOT a real Yjs update: the relay never
// interprets update bytes, so this exercises everything the relay does (parse, log, fan out, persist) without
// a Yjs engine. No real client would accept these bytes, so the numbers say nothing about client merge cost.
//
//	payload = "ESLT" | peer u32 | seq u64 | sentNS i64 | padding
//
// peer+seq make every payload unique (the relay drops byte-identical updates as duplicates).
const (
	payloadMagic   = "ESLT"
	minPayloadSize = 4 + 4 + 8 + 8
)

type loadMsg struct {
	peer   uint32
	seq    uint64
	sentNS int64
}

func encodeLoad(m loadMsg, size int) []byte {
	if size < minPayloadSize {
		size = minPayloadSize
	}
	p := make([]byte, size)
	copy(p, payloadMagic)
	binary.BigEndian.PutUint32(p[4:], m.peer)
	binary.BigEndian.PutUint64(p[8:], m.seq)
	binary.BigEndian.PutUint64(p[16:], uint64(m.sentNS))
	return protocol.NewSync(protocol.SyncUpdate, p).Encode()
}

// decodeLoad returns ok=false for anything that is not one of our messages (join preamble, awareness, ...).
func decodeLoad(frame []byte) (loadMsg, bool) {
	f, err := protocol.Parse(frame)
	if err != nil || f.Type != protocol.TypeSync || f.Sync != protocol.SyncUpdate {
		return loadMsg{}, false
	}
	p := f.Payload
	if len(p) < minPayloadSize || string(p[:4]) != payloadMagic {
		return loadMsg{}, false
	}
	return loadMsg{
		peer:   binary.BigEndian.Uint32(p[4:]),
		seq:    binary.BigEndian.Uint64(p[8:]),
		sentNS: int64(binary.BigEndian.Uint64(p[16:])),
	}, true
}
