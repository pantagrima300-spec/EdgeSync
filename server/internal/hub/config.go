package hub

import "time"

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
	return c
}
