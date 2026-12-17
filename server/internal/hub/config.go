package hub

import (
	"log/slog"
	"time"
)

// Config holds the hub's limits. Zero fields take the defaults below. The values are
// initial guesses to be tuned by the M5 load tests, not measured optima.
type Config struct {
	MaxPeersPerRoom  int           // default 100
	MaxRooms         int           // default 10_000; bounds memory before auth exists (M4)
	SendBuffer       int           // frames queued per peer before it is declared too slow; default 256
	MaxFrameBytes    int           // default 1 MiB; larger frames close the connection
	MaxLogBytes      int           // per-room update log cap; default 64 MiB
	WriteTimeout     time.Duration // per-write deadline; default 10 s
	MaxUnknownFrames int           // unknown-type frames tolerated per connection; default 3
	// Keepalive: a peer that has been sent nothing for this long gets an empty awareness frame. y-websocket clients
	// reconnect when they receive nothing for 30 s, and a client alone in a room never would. Default 10 s;
	// negative turns it off (the relay flag maps 0 to that).
	Keepalive time.Duration

	// ---- persistence (all ignored when Store is nil) ----
	Store           Store         // nil = rooms live in memory only (the M3 behaviour)
	Logger          *slog.Logger  // nil = discard
	LoadTimeout     time.Duration // loading a room from the store; default 10 s
	PersistTimeout  time.Duration // one AppendBatch attempt; default 10 s
	MaxPendingBytes int           // per-room bytes waiting for the store; default 8 MiB
	PersistRetryMin time.Duration // first retry delay; default 100 ms
	PersistRetryMax time.Duration // retry delay ceiling; default 5 s
	IdleRoomTimeout time.Duration // a room with no peers and nothing pending is dropped after this; default 10 s

	// ---- compaction (needs Store; off unless CompactEnabled) ----
	// CompactEnabled lets the relay ask a connected client for a snapshot and accept the upload.
	// Off by default: until M4d there is no authentication, so any client that receives a request
	// could replace the workspace snapshot.
	CompactEnabled     bool
	CompactMinUpdates  int           // ask once this many log entries follow the snapshot; default 200
	CompactMinBytes    int           // ... or this many bytes; default 4 MiB
	CompactMinInterval time.Duration // at most one request per room per this interval; default 30 s
	BarrierTimeout     time.Duration // a request unanswered for this long is forgotten; default 60 s
	MaxSnapshotBytes   int           // largest accepted upload; default 32 MiB
}

// DefaultConfig returns the documented defaults.
func DefaultConfig() Config {
	return Config{
		MaxPeersPerRoom:  100,
		MaxRooms:         10_000,
		SendBuffer:       256,
		MaxFrameBytes:    1 << 20,
		MaxLogBytes:      64 << 20,
		WriteTimeout:     10 * time.Second,
		MaxUnknownFrames: 3,
		Keepalive:        10 * time.Second,

		LoadTimeout:     10 * time.Second,
		PersistTimeout:  10 * time.Second,
		MaxPendingBytes: 8 << 20,
		PersistRetryMin: 100 * time.Millisecond,
		PersistRetryMax: 5 * time.Second,
		IdleRoomTimeout: 10 * time.Second,

		CompactMinUpdates:  200,
		CompactMinBytes:    4 << 20,
		CompactMinInterval: 30 * time.Second,
		BarrierTimeout:     60 * time.Second,
		MaxSnapshotBytes:   32 << 20,
	}
}

// WithDefaults returns c with every zero field replaced by its default, i.e. the
// effective limits the hub will enforce.
func (c Config) WithDefaults() Config {
	d := DefaultConfig()
	if c.MaxPeersPerRoom <= 0 {
		c.MaxPeersPerRoom = d.MaxPeersPerRoom
	}
	if c.MaxRooms <= 0 {
		c.MaxRooms = d.MaxRooms
	}
	if c.SendBuffer <= 0 {
		c.SendBuffer = d.SendBuffer
	}
	if c.MaxFrameBytes <= 0 {
		c.MaxFrameBytes = d.MaxFrameBytes
	}
	if c.MaxLogBytes <= 0 {
		c.MaxLogBytes = d.MaxLogBytes
	}
	if c.WriteTimeout <= 0 {
		c.WriteTimeout = d.WriteTimeout
	}
	if c.MaxUnknownFrames <= 0 {
		c.MaxUnknownFrames = d.MaxUnknownFrames
	}
	if c.Keepalive == 0 {
		c.Keepalive = d.Keepalive
	}
	// Logger is deliberately NOT defaulted here: Validate() calls WithDefaults long before the server
	// hands over its own logger, and a discard logger filled in this early would win for good.
	// hub.New treats nil as "discard".
	if c.LoadTimeout <= 0 {
		c.LoadTimeout = d.LoadTimeout
	}
	if c.PersistTimeout <= 0 {
		c.PersistTimeout = d.PersistTimeout
	}
	if c.MaxPendingBytes <= 0 {
		c.MaxPendingBytes = d.MaxPendingBytes
	}
	if c.PersistRetryMin <= 0 {
		c.PersistRetryMin = d.PersistRetryMin
	}
	if c.PersistRetryMax <= 0 {
		c.PersistRetryMax = d.PersistRetryMax
	}
	if c.IdleRoomTimeout <= 0 {
		c.IdleRoomTimeout = d.IdleRoomTimeout
	}
	if c.CompactMinUpdates <= 0 {
		c.CompactMinUpdates = d.CompactMinUpdates
	}
	if c.CompactMinBytes <= 0 {
		c.CompactMinBytes = d.CompactMinBytes
	}
	if c.CompactMinInterval <= 0 {
		c.CompactMinInterval = d.CompactMinInterval
	}
	if c.BarrierTimeout <= 0 {
		c.BarrierTimeout = d.BarrierTimeout
	}
	if c.MaxSnapshotBytes <= 0 {
		c.MaxSnapshotBytes = d.MaxSnapshotBytes
	}
	return c
}
