package hub

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

// fakeStore is an in-memory Store with knobs for the failure modes the persistence code must
// survive: slow or failing loads, blocked/slow/failing writes, and payloads the "database" rejects.
type fakeStore struct {
	mu         sync.Mutex
	workspaces map[string][][]byte
	ids        map[string][]int64 // row id of each entry (0 for a snapshot entry)
	seq        map[string]int64   // newest row id
	vectors    map[string][]byte
	marks      map[string]int64 // snapshot watermark
	compacts   []Snapshot       // accepted uploads, in order
	compactErr error            // non-nil: Compact fails with it

	loadGate    chan struct{} // non-nil: Load blocks until closed
	loadErrs    int           // fail the next n loads
	appendGate  chan struct{} // non-nil: AppendBatch blocks until closed
	appendDelay time.Duration
	failAppends int // fail the next n AppendBatch calls (transient)
	poison      func([]byte) bool

	attempts int   // AppendBatch calls, successful or not
	batches  []int // sizes of successful batches
	loads    int   // Load calls
	pingErr  error
}

func newFakeStore() *fakeStore {
	return &fakeStore{workspaces: map[string][][]byte{}, ids: map[string][]int64{}, seq: map[string]int64{},
		vectors: map[string][]byte{}, marks: map[string]int64{}}
}

func (s *fakeStore) addWorkspace(id string, updates ...[]byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.workspaces[id] = append([][]byte(nil), updates...)
	s.ids[id], s.seq[id] = nil, 0
	for range updates {
		s.seq[id]++
		s.ids[id] = append(s.ids[id], s.seq[id])
	}
}

func (s *fakeStore) persisted(id string) [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([][]byte(nil), s.workspaces[id]...)
}

func (s *fakeStore) set(f func(*fakeStore)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f(s)
}

func (s *fakeStore) Exists(_ context.Context, id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.workspaces[id]
	return ok, nil
}

func (s *fakeStore) Ping(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pingErr
}

func (s *fakeStore) Load(ctx context.Context, id string) (Loaded, error) {
	s.mu.Lock()
	gate := s.loadGate
	s.loads++
	s.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return Loaded{}, ctx.Err()
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.loadErrs > 0 {
		s.loadErrs--
		return Loaded{}, errors.New("database exploded")
	}
	ups, ok := s.workspaces[id]
	if !ok {
		return Loaded{}, ErrWorkspaceNotFound
	}
	l := Loaded{Updates: append([][]byte(nil), ups...), Vector: s.vectors[id], Watermark: s.marks[id], LastID: s.seq[id]}
	if s.marks[id] > 0 && len(ups) > 0 {
		l.SnapshotBytes = len(ups[0])
	}
	return l, nil
}

func (s *fakeStore) AppendBatch(ctx context.Context, id string, batch [][]byte) (int64, error) {
	s.mu.Lock()
	gate, delay := s.appendGate, s.appendDelay
	s.attempts++
	s.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failAppends > 0 {
		s.failAppends--
		return 0, errors.New("connection refused")
	}
	if s.poison != nil {
		for _, p := range batch {
			if s.poison(p) {
				return 0, fmt.Errorf("%w: payload rejected", ErrPermanent)
			}
		}
	}
	s.workspaces[id] = append(s.workspaces[id], batch...)
	for range batch {
		s.seq[id]++
		s.ids[id] = append(s.ids[id], s.seq[id])
	}
	s.batches = append(s.batches, len(batch))
	return s.seq[id], nil
}

func (s *fakeStore) Compact(_ context.Context, id string, snap Snapshot) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.compactErr != nil {
		return s.compactErr
	}
	if len(snap.State) == 0 || len(snap.Vector) == 0 || snap.Through <= s.marks[id] || snap.Through > s.seq[id] {
		return fmt.Errorf("%w: through %d (mark %d, newest %d)", ErrSnapshotRejected, snap.Through, s.marks[id], s.seq[id])
	}
	next, nextIDs := [][]byte{snap.State}, []int64{0}
	for i, rid := range s.ids[id] {
		if rid > snap.Through {
			next, nextIDs = append(next, s.workspaces[id][i]), append(nextIDs, rid)
		}
	}
	s.workspaces[id], s.ids[id] = next, nextIDs
	s.vectors[id], s.marks[id] = snap.Vector, snap.Through
	s.compacts = append(s.compacts, snap)
	return nil
}

// eventually polls cond until it holds or the deadline passes.
func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func flat(updates [][]byte) string {
	var out []byte
	for _, u := range updates {
		out = append(out, u...)
		out = append(out, '|')
	}
	return string(out)
}

func fastPersistConfig(s *fakeStore) Config {
	return Config{Store: s, PersistRetryMin: 5 * time.Millisecond, PersistRetryMax: 20 * time.Millisecond}
}
