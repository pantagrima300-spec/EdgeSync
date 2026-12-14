package storage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"sort"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// migrationLockKey is the advisory-lock key serializing concurrent migrators (two relay
// instances starting together). It only has to be unique among this application's locks.
const migrationLockKey int64 = 0x45444745_53594e43 // "EDGESYNC"

var migrationName = regexp.MustCompile(`^\d{3}_[a-z0-9_]+\.sql$`)

// ErrMigrationModified means an already-applied migration file no longer matches what ran.
// Fix it by adding a NEW migration, never by editing an applied one.
var ErrMigrationModified = errors.New("storage: applied migration was modified")

// Migrate applies every NNN_name.sql in files that is not yet recorded, in filename order.
//
// Each migration runs in its own transaction together with the bookkeeping row, so a failure
// leaves no partial schema and no "applied" record. A transaction-level advisory lock makes
// concurrent callers safe (it is also safe behind a transaction-mode pooler, unlike
// session-level locks). The SHA-256 of each applied file is stored and re-checked on every run.
func Migrate(ctx context.Context, pool *pgxpool.Pool, files fs.FS) error {
	names, err := listMigrations(files)
	if err != nil {
		return err
	}
	if err := ensureMigrationsTable(ctx, pool); err != nil {
		return err
	}
	for _, name := range names {
		body, err := fs.ReadFile(files, name)
		if err != nil {
			return fmt.Errorf("storage: read %s: %w", name, err)
		}
		if err := applyOne(ctx, pool, name, body); err != nil {
			return err
		}
	}
	return nil
}

func listMigrations(files fs.FS) ([]string, error) {
	entries, err := fs.ReadDir(files, ".")
	if err != nil {
		return nil, fmt.Errorf("storage: list migrations: %w", err)
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		if !migrationName.MatchString(e.Name()) {
			return nil, fmt.Errorf("storage: migration %q must be named NNN_snake_case.sql", e.Name())
		}
		names = append(names, e.Name())
	}
	sort.Strings(names)
	return names, nil
}

func ensureMigrationsTable(ctx context.Context, pool *pgxpool.Pool) error {
	// IF NOT EXISTS can still race on the catalog when two sessions create the same table at the
	// same instant, so take the same lock here.
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("storage: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock($1)`, migrationLockKey); err != nil {
		return fmt.Errorf("storage: migration lock: %w", err)
	}
	if _, err := tx.Exec(ctx, `create table if not exists schema_migrations (
		version    text primary key,
		checksum   text        not null,
		applied_at timestamptz not null default now())`); err != nil {
		return fmt.Errorf("storage: create schema_migrations: %w", err)
	}
	return tx.Commit(ctx)
}

func applyOne(ctx context.Context, pool *pgxpool.Pool, name string, body []byte) error {
	sum := sha256.Sum256(body)
	checksum := hex.EncodeToString(sum[:])

	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("storage: begin %s: %w", name, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock($1)`, migrationLockKey); err != nil {
		return fmt.Errorf("storage: migration lock: %w", err)
	}

	var applied string
	err = tx.QueryRow(ctx, `select checksum from schema_migrations where version = $1`, name).Scan(&applied)
	switch {
	case err == nil:
		if applied != checksum {
			return fmt.Errorf("%w: %s", ErrMigrationModified, name)
		}
		return nil // already applied, unchanged
	case !errors.Is(err, pgx.ErrNoRows):
		return fmt.Errorf("storage: check %s: %w", name, err)
	}

	// Migration files hold several statements and no parameters, which the simple protocol allows.
	if _, err := tx.Exec(ctx, string(body), pgx.QueryExecModeSimpleProtocol); err != nil {
		return fmt.Errorf("storage: apply %s: %w", name, err)
	}
	if _, err := tx.Exec(ctx, `insert into schema_migrations (version, checksum) values ($1, $2)`, name, checksum); err != nil {
		return fmt.Errorf("storage: record %s: %w", name, err)
	}
	return tx.Commit(ctx)
}
