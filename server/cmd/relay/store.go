package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"edgesync/server/internal/hub"
	"edgesync/server/internal/storage"
)

// hubStore adapts storage.Store (Postgres) to hub.Store. It lives here, in the binary, so neither
// package imports the other.
type hubStore struct{ s *storage.Store }

func (a hubStore) Exists(ctx context.Context, id string) (bool, error) { return a.s.Exists(ctx, id) }
func (a hubStore) Ping(ctx context.Context) error                      { return a.s.Ping(ctx) }

func (a hubStore) Load(ctx context.Context, id string) (hub.Loaded, error) {
	st, err := a.s.Load(ctx, id)
	if err != nil {
		if errors.Is(err, storage.ErrNoWorkspace) {
			return hub.Loaded{}, hub.ErrWorkspaceNotFound
		}
		return hub.Loaded{}, err
	}
	// The snapshot is itself a valid Yjs update, so it replays like any other entry, first.
	var updates [][]byte
	if st.Snapshot != nil {
		updates = append(updates, st.Snapshot)
	}
	for _, u := range st.Updates {
		updates = append(updates, u.Data)
	}
	return hub.Loaded{Updates: updates}, nil
}

func (a hubStore) AppendBatch(ctx context.Context, id string, batch [][]byte) error {
	_, err := a.s.AppendBatch(ctx, id, batch)
	switch {
	case err == nil:
		return nil
	case errors.Is(err, storage.ErrTooLarge), errors.Is(err, storage.ErrEmptyPayload), errors.Is(err, storage.ErrNoWorkspace):
		// Retrying cannot make these succeed; tell the hub so it drops the payload instead of
		// retrying forever and blocking every update behind it.
		return fmt.Errorf("%w: %v", hub.ErrPermanent, err)
	default:
		return err
	}
}

// openStore connects to Postgres and optionally applies the embedded migrations. Errors are
// scrubbed of the password, because a DSN is a secret and error text ends up in logs.
func openStore(ctx context.Context, dsn string, migrate bool) (*storage.Store, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	st, err := storage.Open(ctx, dsn, storage.Config{})
	if err != nil {
		return nil, fmt.Errorf("database: %s", redact(err.Error(), dsn))
	}
	if migrate {
		if err := st.Migrate(ctx); err != nil {
			st.Close()
			return nil, fmt.Errorf("database migration: %s", redact(err.Error(), dsn))
		}
	}
	return st, nil
}

// redact removes the DSN and its password from s. pgx already masks passwords in many of its
// messages; this is the belt to that pair of braces.
func redact(s, dsn string) string {
	s = strings.ReplaceAll(s, dsn, "<database-url>")
	if u, err := url.Parse(dsn); err == nil && u.User != nil {
		if pw, ok := u.User.Password(); ok && pw != "" {
			s = strings.ReplaceAll(s, pw, "<password>")
		}
	}
	return s
}
