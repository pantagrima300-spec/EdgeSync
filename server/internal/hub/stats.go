package hub

import "sync/atomic"

// stats are lock-free counters, safe to read while the hub is running.
type stats struct {
	framesIn   atomic.Int64 // valid frames received from peers
	framesOut  atomic.Int64 // frames successfully written to peers
	kicks      atomic.Int64 // peers disconnected by policy
	rejected   atomic.Int64 // joins refused (room full, too many rooms)
	duplicates atomic.Int64 // identical updates dropped
	ignored    atomic.Int64 // frames deliberately ignored (client SyncStep1, auth)
	rooms      atomic.Int64 // gauge
	peers      atomic.Int64 // gauge
}

// StatsSnapshot is a point-in-time copy of the counters.
type StatsSnapshot struct {
	FramesIn, FramesOut, Kicks, Rejected, Duplicates, Ignored int64
	Rooms, Peers                                              int64
}

func (s *stats) snapshot() StatsSnapshot {
	return StatsSnapshot{
		FramesIn:   s.framesIn.Load(),
		FramesOut:  s.framesOut.Load(),
		Kicks:      s.kicks.Load(),
		Rejected:   s.rejected.Load(),
		Duplicates: s.duplicates.Load(),
		Ignored:    s.ignored.Load(),
		Rooms:      s.rooms.Load(),
		Peers:      s.peers.Load(),
	}
}
