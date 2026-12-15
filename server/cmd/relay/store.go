package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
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
	l := hub.Loaded{Watermark: st.LastUpdateID, LastID: st.LastUpdateID}
	if st.Snapshot != nil {
		l.Updates = append(l.Updates, st.Snapshot)
		l.SnapshotBytes, l.Vector = len(st.Snapshot), st.SnapshotVector
	}
	for _, u := range st.Updates {
		l.Updates = append(l.Updates, u.Data)
		l.LastID = u.ID
	}
	return l, nil
}

func (a hubStore) Compact(ctx context.Context, id string, snap hub.Snapshot) error {
	_, err := a.s.Compact(ctx, id, storage.Snapshot{State: snap.State, Vector: snap.Vector, Through: snap.Through})
	switch {
	case err == nil:
		return nil
	case errors.Is(err, storage.ErrTooLarge), errors.Is(err, storage.ErrEmptyPayload), errors.Is(err, storage.ErrStaleWatermark),
		errors.Is(err, storage.ErrWatermarkAhead), errors.Is(err, storage.ErrNoWorkspace):
		return fmt.Errorf("%w: %v", hub.ErrSnapshotRejected, err)
	default:
		return err
	}
}

func (a hubStore) AppendBatch(ctx context.Context, id string, batch [][]byte) (int64, error) {
	ids, err := a.s.AppendBatch(ctx, id, batch)
	switch {
	case err == nil:
		return ids[len(ids)-1], nil
	case errors.Is(err, storage.ErrTooLarge), errors.Is(err, storage.ErrEmptyPayload), errors.Is(err, storage.ErrNoWorkspace):
		// Retrying cannot make these succeed; tell the hub so it drops the payload instead of
		// retrying forever and blocking every update behind it.
		return 0, fmt.Errorf("%w: %v", hub.ErrPermanent, err)
	default:
		return 0, err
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

// purgeLoop deletes log rows that compaction retired more than retain ago, once at startup and then
// every interval, until ctx ends. It is the only thing that ever hard-deletes rows.
func purgeLoop(ctx context.Context, st *storage.Store, every, retain time.Duration, log *slog.Logger) {
	run := func() {
		pctx, cancel := context.WithTimeout(ctx, time.Minute)
		defer cancel()
		n, err := st.PurgeRetired(pctx, int64(retain.Seconds()))
		switch {
		case err != nil && ctx.Err() == nil:
			log.Warn("purging retired rows failed", "err", redactErr(err))
		case n > 0:
			log.Info("purged retired log rows", "rows", n)
		}
	}
	run()
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			run()
		}
	}
}

// redactErr keeps a database error free of anything that looks like a connection string.
func redactErr(err error) string {
	s := err.Error()
	if i := strings.Index(s, "postgres://"); i >= 0 {
		s = s[:i] + "<database-url>"
	}
	return s
}
