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

	loads          atomic.Int64 // rooms loaded from the store
	loadFailures   atomic.Int64 // room loads that failed
	persisted      atomic.Int64 // updates confirmed by the store
	persistErrors  atomic.Int64 // failed write attempts (each retry counts)
	persistDropped atomic.Int64 // updates the store rejected permanently
	pending        atomic.Int64 // gauge: updates waiting for the store
	degraded       atomic.Int64 // gauge: rooms currently retrying a failing store

	revoked           atomic.Int64 // connections closed because the person's access was removed or changed
	viewerWrites      atomic.Int64 // update frames from read-only peers that were dropped
	barriers          atomic.Int64 // compaction requests sent to a client
	compactions       atomic.Int64 // snapshots stored
	compactionsFailed atomic.Int64 // uploads the store or the relay refused
}

// StatsSnapshot is a point-in-time copy of the counters.
type StatsSnapshot struct {
	FramesIn, FramesOut, Kicks, Rejected, Duplicates, Ignored int64
	Rooms, Peers                                              int64

	Loads, LoadFailures, Persisted, PersistErrors, PersistDropped int64
	Pending, Degraded                                             int64
	Barriers, Compactions, CompactionsFailed                      int64
	ViewerWrites, Revoked                                         int64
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

		Loads:          s.loads.Load(),
		LoadFailures:   s.loadFailures.Load(),
		Persisted:      s.persisted.Load(),
		PersistErrors:  s.persistErrors.Load(),
		PersistDropped: s.persistDropped.Load(),
		Pending:        s.pending.Load(),
		Degraded:       s.degraded.Load(),

		ViewerWrites:      s.viewerWrites.Load(),
		Revoked:           s.revoked.Load(),
		Barriers:          s.barriers.Load(),
		Compactions:       s.compactions.Load(),
		CompactionsFailed: s.compactionsFailed.Load(),
	}
}
