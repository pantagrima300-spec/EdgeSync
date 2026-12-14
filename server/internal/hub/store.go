package hub

import (
	"context"
	"errors"
)

// Store is the hub's view of durable storage. It is defined here, by its consumer, so the hub
// never imports a database driver and tests can use an in-memory fake. cmd/relay adapts
// storage.Store to it. A nil Config.Store keeps the M3 behaviour: rooms live in memory only.
type Store interface {
	// Exists reports whether the workspace exists. An unknown or malformed id is (false, nil).
	Exists(ctx context.Context, workspaceID string) (bool, error)
	// Load returns the room's persisted state. A missing workspace is ErrWorkspaceNotFound.
	Load(ctx context.Context, workspaceID string) (Loaded, error)
	// AppendBatch durably logs the updates in order, all or nothing. An error that retrying cannot
	// fix (payload rejected by the schema) must wrap ErrPermanent; every other error is retried.
	AppendBatch(ctx context.Context, workspaceID string, batch [][]byte) error
	// Ping reports whether the store answers (for /healthz).
	Ping(ctx context.Context) error
}

// Loaded is a room's persisted state as a replayable sequence of Yjs updates: the snapshot (if
// there is one) first, then every update logged after it. Yjs applies updates idempotently, so
// replaying them in order rebuilds the document.
type Loaded struct {
	Updates [][]byte
}

var (
	// ErrPermanent marks a store error that retrying cannot fix. The persister drops that payload
	// (counted and logged) instead of retrying it forever and blocking everything behind it.
	ErrPermanent = errors.New("hub: permanent store error")
	// ErrWorkspaceNotFound: the workspace does not exist in the store.
	ErrWorkspaceNotFound = errors.New("hub: workspace not found")
	// ErrStoreUnavailable: the store could not be reached or answered in time.
	ErrStoreUnavailable = errors.New("hub: workspace storage unavailable")
)
