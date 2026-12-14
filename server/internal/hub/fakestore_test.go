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

func newFakeStore() *fakeStore { return &fakeStore{workspaces: map[string][][]byte{}} }

func (s *fakeStore) addWorkspace(id string, updates ...[]byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.workspaces[id] = append([][]byte(nil), updates...)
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
	return Loaded{Updates: append([][]byte(nil), ups...)}, nil
}

func (s *fakeStore) AppendBatch(ctx context.Context, id string, batch [][]byte) error {
	s.mu.Lock()
	gate, delay := s.appendGate, s.appendDelay
	s.attempts++
	s.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failAppends > 0 {
		s.failAppends--
		return errors.New("connection refused")
	}
	if s.poison != nil {
		for _, p := range batch {
			if s.poison(p) {
				return fmt.Errorf("%w: payload rejected", ErrPermanent)
			}
		}
	}
	s.workspaces[id] = append(s.workspaces[id], batch...)
	s.batches = append(s.batches, len(batch))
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
