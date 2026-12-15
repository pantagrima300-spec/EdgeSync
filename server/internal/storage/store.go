// Package storage is the relay's Postgres repository: an append-only log of raw Yjs updates plus
// one compacted snapshot per workspace. It contains no Yjs logic: payloads are opaque bytes.
//
// Invariants (see ARCHITECTURE.md):
//  1. A snapshot with last_update_id = N contains every update with id <= N.
//  2. Compaction writes the snapshot and retires rows <= N in ONE transaction.
//  3. Recovery = snapshot + every row with id > last_update_id. Replays are idempotent.
//
// Invariant 1 needs one more thing that a plain bigserial does not give: rows of one workspace
// must become VISIBLE in id order. Without it, transaction A takes id 5, transaction B takes id 6
// and commits, a compaction watermarks at 6, and A's row 5 then commits "below" the watermark and
// is never loaded again: a silently lost edit. Append and Compact therefore take the same
// per-workspace transaction-level advisory lock, which serializes them.
package storage

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"edgesync/server/migrations"
)

var (
	ErrNoWorkspace    = errors.New("storage: workspace does not exist")
	ErrEmptyPayload   = errors.New("storage: empty payload")
	ErrTooLarge       = errors.New("storage: payload exceeds the configured size limit")
	ErrStaleWatermark = errors.New("storage: snapshot watermark is not newer than the current one")
	ErrWatermarkAhead = errors.New("storage: snapshot watermark is beyond the newest logged update")
)

// Config bounds what a caller may store. Zero values select the defaults.
type Config struct {
	// MaxUpdateBytes bounds one logged update. Default 1 MiB (also a CHECK in the schema).
	MaxUpdateBytes int
	// MaxSnapshotBytes bounds one snapshot. Default 64 MiB.
	MaxSnapshotBytes int
}

func (c Config) withDefaults() Config {
	if c.MaxUpdateBytes <= 0 {
		c.MaxUpdateBytes = 1 << 20
	}
	if c.MaxSnapshotBytes <= 0 {
		c.MaxSnapshotBytes = 64 << 20
	}
	return c
}

// Store is safe for concurrent use.
type Store struct {
	pool *pgxpool.Pool
	cfg  Config
}

// Open connects, verifies the connection, and returns a Store. It does not migrate: call Migrate.
// Behind a transaction-mode pooler (e.g. Supabase's pooler on port 6543) add
// `default_query_exec_mode=simple_protocol` to the DSN, because prepared statements do not
// survive connection multiplexing.
func Open(ctx context.Context, dsn string, cfg Config) (*Store, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, fmt.Errorf("storage: open pool: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("storage: ping database: %w", err)
	}
	return &Store{pool: pool, cfg: cfg.withDefaults()}, nil
}

// Migrate applies the embedded schema migrations.
func (s *Store) Migrate(ctx context.Context) error { return Migrate(ctx, s.pool, migrations.FS) }

// Ping reports whether the database answers (for /healthz).
func (s *Store) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }

func (s *Store) Close() { s.pool.Close() }

// Update is one logged update with its log position.
type Update struct {
	ID   int64
	Data []byte
}

// State is everything needed to rebuild a room: the snapshot (if any) then the updates after it.
type State struct {
	Snapshot       []byte // nil when the workspace was never compacted
	SnapshotVector []byte // Yjs state vector of Snapshot; nil when Snapshot is nil
	LastUpdateID   int64  // watermark: Snapshot already contains every update with id <= this
	Updates        []Update
}

// lockWorkspace serializes Append and Compact for one workspace for the rest of the transaction.
func lockWorkspace(ctx context.Context, tx pgx.Tx, workspaceID string) error {
	_, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, workspaceID)
	return err
}

func isCode(err error, code string) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == code
}

// Exists reports whether the workspace row exists. A malformed id is simply "no such workspace".
func (s *Store) Exists(ctx context.Context, workspaceID string) (bool, error) {
	var ok bool
	err := s.pool.QueryRow(ctx, `select exists(select 1 from workspaces where id = $1::uuid)`, workspaceID).Scan(&ok)
	if err != nil {
		if isCode(err, "22P02") { // invalid_text_representation: not a UUID
			return false, nil
		}
		return false, fmt.Errorf("storage: check workspace: %w", err)
	}
	return ok, nil
}

// Load returns a consistent view: snapshot and updates read in one repeatable-read transaction,
// so a compaction committing in between cannot pair an old snapshot with new rows (or vice versa).
// A workspace that does not exist is ErrNoWorkspace, so "empty" and "unknown" are never confused.
func (s *Store) Load(ctx context.Context, workspaceID string) (State, error) {
	var st State
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return st, fmt.Errorf("storage: begin load: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var exists bool
	if err := tx.QueryRow(ctx, `select exists(select 1 from workspaces where id = $1::uuid)`, workspaceID).Scan(&exists); err != nil {
		if isCode(err, "22P02") {
			return State{}, ErrNoWorkspace
		}
		return State{}, fmt.Errorf("storage: check workspace: %w", err)
	}
	if !exists {
		return State{}, ErrNoWorkspace
	}

	err = tx.QueryRow(ctx,
		`select state_blob, state_vector, last_update_id from doc_snapshots where workspace_id = $1::uuid`,
		workspaceID).Scan(&st.Snapshot, &st.SnapshotVector, &st.LastUpdateID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return State{}, fmt.Errorf("storage: load snapshot: %w", err)
	}

	rows, err := tx.Query(ctx,
		`select id, delta_blob from doc_updates where workspace_id = $1::uuid and id > $2 order by id`,
		workspaceID, st.LastUpdateID)
	if err != nil {
		return State{}, fmt.Errorf("storage: load updates: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var u Update
		if err := rows.Scan(&u.ID, &u.Data); err != nil {
			return State{}, fmt.Errorf("storage: scan update: %w", err)
		}
		st.Updates = append(st.Updates, u)
	}
	if err := rows.Err(); err != nil {
		return State{}, fmt.Errorf("storage: read updates: %w", err)
	}
	return st, tx.Commit(ctx)
}

// Append logs one update and returns its id.
func (s *Store) Append(ctx context.Context, workspaceID string, data []byte) (int64, error) {
	ids, err := s.AppendBatch(ctx, workspaceID, [][]byte{data})
	if err != nil {
		return 0, err
	}
	return ids[0], nil
}

// AppendBatch logs updates in the given order in one transaction (all or nothing) and returns
// their ids, which are increasing in the same order.
func (s *Store) AppendBatch(ctx context.Context, workspaceID string, batch [][]byte) ([]int64, error) {
	if len(batch) == 0 {
		return nil, nil
	}
	for _, data := range batch {
		if len(data) == 0 {
			return nil, ErrEmptyPayload
		}
		if len(data) > s.cfg.MaxUpdateBytes {
			return nil, ErrTooLarge
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("storage: begin append: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockWorkspace(ctx, tx, workspaceID); err != nil {
		return nil, fmt.Errorf("storage: lock workspace: %w", err)
	}

	ids := make([]int64, 0, len(batch))
	for _, data := range batch {
		var id int64
		err := tx.QueryRow(ctx,
			`insert into doc_updates (workspace_id, delta_blob) values ($1::uuid, $2) returning id`,
			workspaceID, data).Scan(&id)
		if err != nil {
			if isCode(err, "23503") { // foreign_key_violation: no such workspace
				return nil, ErrNoWorkspace
			}
			return nil, fmt.Errorf("storage: insert update: %w", err)
		}
		ids = append(ids, id)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("storage: commit append: %w", err)
	}
	return ids, nil
}

// Snapshot is what a compacting client uploads.
type Snapshot struct {
	State   []byte // Y.encodeStateAsUpdate(doc)
	Vector  []byte // Y.encodeStateVector(doc), taken at the same instant
	Through int64  // the state contains every logged update with id <= Through
}

// CompactResult reports what a compaction did, for logs and benchmarks.
type CompactResult struct {
	Through       int64
	RowsRetired   int64
	SnapshotBytes int
}

// Compact atomically replaces the workspace snapshot and retires the log rows it now contains.
//
// The relay cannot check that snap.State really contains everything up to Through (it has no Yjs
// engine); that trust is the client-assisted-compaction trade-off, mitigated by retaining retired
// rows until PurgeRetired. What it CAN check, it does: the watermark must move forward, and may not
// point past the newest logged update.
func (s *Store) Compact(ctx context.Context, workspaceID string, snap Snapshot) (CompactResult, error) {
	if len(snap.State) == 0 || len(snap.Vector) == 0 {
		return CompactResult{}, ErrEmptyPayload
	}
	if len(snap.State) > s.cfg.MaxSnapshotBytes {
		return CompactResult{}, ErrTooLarge
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CompactResult{}, fmt.Errorf("storage: begin compact: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockWorkspace(ctx, tx, workspaceID); err != nil {
		return CompactResult{}, fmt.Errorf("storage: lock workspace: %w", err)
	}

	var exists bool
	if err := tx.QueryRow(ctx, `select exists(select 1 from workspaces where id = $1::uuid)`, workspaceID).Scan(&exists); err != nil {
		return CompactResult{}, fmt.Errorf("storage: check workspace: %w", err)
	}
	if !exists {
		return CompactResult{}, ErrNoWorkspace
	}

	var current int64
	err = tx.QueryRow(ctx, `select last_update_id from doc_snapshots where workspace_id = $1::uuid`, workspaceID).Scan(&current)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return CompactResult{}, fmt.Errorf("storage: read watermark: %w", err)
	}
	if snap.Through <= current {
		return CompactResult{}, ErrStaleWatermark
	}

	var newest int64
	if err := tx.QueryRow(ctx, `select coalesce(max(id), 0) from doc_updates where workspace_id = $1::uuid`, workspaceID).Scan(&newest); err != nil {
		return CompactResult{}, fmt.Errorf("storage: read newest id: %w", err)
	}
	if snap.Through > newest {
		return CompactResult{}, ErrWatermarkAhead
	}

	if _, err := tx.Exec(ctx, `
		insert into doc_snapshots (workspace_id, state_blob, state_vector, last_update_id, clock_version)
		values ($1::uuid, $2, $3, $4, 1)
		on conflict (workspace_id) do update set
			state_blob     = excluded.state_blob,
			state_vector   = excluded.state_vector,
			last_update_id = excluded.last_update_id,
			clock_version  = doc_snapshots.clock_version + 1,
			updated_at     = now()`,
		workspaceID, snap.State, snap.Vector, snap.Through); err != nil {
		return CompactResult{}, fmt.Errorf("storage: write snapshot: %w", err)
	}

	tag, err := tx.Exec(ctx,
		`update doc_updates set compacted_at = now()
		  where workspace_id = $1::uuid and id <= $2 and compacted_at is null`,
		workspaceID, snap.Through)
	if err != nil {
		return CompactResult{}, fmt.Errorf("storage: retire updates: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return CompactResult{}, fmt.Errorf("storage: commit compact: %w", err)
	}
	return CompactResult{Through: snap.Through, RowsRetired: tag.RowsAffected(), SnapshotBytes: len(snap.State)}, nil
}

// PurgeRetired permanently deletes rows retired by Compact more than olderThanSeconds ago.
func (s *Store) PurgeRetired(ctx context.Context, olderThanSeconds int64) (int64, error) {
	tag, err := s.pool.Exec(ctx,
		`delete from doc_updates where compacted_at is not null and compacted_at < now() - make_interval(secs => $1)`,
		olderThanSeconds)
	if err != nil {
		return 0, fmt.Errorf("storage: purge: %w", err)
	}
	return tag.RowsAffected(), nil
}

// ---- directory: who may do what (M4d) ----

// Roles a workspace member can have (the CHECK in workspace_members).
const (
	RoleOwner  = "owner"
	RoleEditor = "editor"
	RoleViewer = "viewer"
)

// ErrInvalidTitle is returned for a workspace title the schema would reject.
var ErrInvalidTitle = errors.New("storage: title must be 1 to 200 characters")

// Workspace is one entry of a user's workspace list.
type Workspace struct {
	ID        string
	Title     string
	Role      string
	CreatedAt time.Time
}

// Role returns the user's role in the workspace, or "" when they are not a member (or the ids are
// not UUIDs). The workspace's owner_id counts as owner even without a membership row, so a
// workspace seeded by hand still has an owner.
func (s *Store) Role(ctx context.Context, workspaceID, userID string) (string, error) {
	var role string
	err := s.pool.QueryRow(ctx, `
		select coalesce(
		    (select m.role from workspace_members m where m.workspace_id = w.id and m.user_id = $2::uuid),
		    case when w.owner_id = $2::uuid then 'owner' end,
		    '')
		  from workspaces w where w.id = $1::uuid`, workspaceID, userID).Scan(&role)
	switch {
	case errors.Is(err, pgx.ErrNoRows), isCode(err, "22P02"):
		return "", nil
	case err != nil:
		return "", fmt.Errorf("storage: look up role: %w", err)
	}
	return role, nil
}

// Roles returns the role of each listed user in one workspace with a single query, using the same rules as
// Role (a membership row, else ownership of the workspace, else ""). A user without access, and every user of
// a workspace that no longer exists, maps to "". All ids must be UUIDs.
func (s *Store) Roles(ctx context.Context, workspaceID string, userIDs []string) (map[string]string, error) {
	out := make(map[string]string, len(userIDs))
	for _, u := range userIDs {
		out[u] = ""
	}
	if len(userIDs) == 0 {
		return out, nil
	}
	rows, err := s.pool.Query(ctx, `
		select u::text, coalesce(
		    (select m.role from workspace_members m where m.workspace_id = w.id and m.user_id = u),
		    case when w.owner_id = u then 'owner' end,
		    '')
		  from workspaces w, unnest($2::uuid[]) as u
		 where w.id = $1::uuid`, workspaceID, userIDs)
	if err != nil {
		return nil, fmt.Errorf("storage: look up roles: %w", err)
	}
	defer rows.Close()
	byLower := make(map[string]string, len(userIDs))
	for rows.Next() {
		var u, role string
		if err := rows.Scan(&u, &role); err != nil {
			return nil, fmt.Errorf("storage: scan role: %w", err)
		}
		byLower[u] = role
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("storage: read roles: %w", err)
	}
	for _, u := range userIDs {
		out[u] = byLower[strings.ToLower(u)]
	}
	return out, nil
}

// CreateWorkspace creates a workspace owned by ownerID, with the owner's membership row, in one
// transaction, and returns its id.
func (s *Store) CreateWorkspace(ctx context.Context, ownerID, title string) (string, error) {
	if n := utf8.RuneCountInString(title); n < 1 || n > 200 {
		return "", ErrInvalidTitle
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", fmt.Errorf("storage: begin create workspace: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var id string
	if err := tx.QueryRow(ctx,
		`insert into workspaces (owner_id, title) values ($1::uuid, $2) returning id::text`, ownerID, title).Scan(&id); err != nil {
		if isCode(err, "22P02") {
			return "", ErrNoWorkspace // not a UUID owner: nothing sensible to create
		}
		return "", fmt.Errorf("storage: create workspace: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`insert into workspace_members (workspace_id, user_id, role) values ($1::uuid, $2::uuid, 'owner')`, id, ownerID); err != nil {
		return "", fmt.Errorf("storage: add owner membership: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return "", fmt.Errorf("storage: commit create workspace: %w", err)
	}
	return id, nil
}

// ListWorkspaces returns the workspaces the user belongs to (by membership or ownership), newest first.
func (s *Store) ListWorkspaces(ctx context.Context, userID string) ([]Workspace, error) {
	rows, err := s.pool.Query(ctx, `
		select w.id::text, w.title, coalesce(m.role, 'owner'), w.created_at
		  from workspaces w
		  left join workspace_members m on m.workspace_id = w.id and m.user_id = $1::uuid
		 where m.user_id is not null or w.owner_id = $1::uuid
		 order by w.created_at desc, w.id`, userID)
	if err != nil {
		if isCode(err, "22P02") {
			return nil, nil
		}
		return nil, fmt.Errorf("storage: list workspaces: %w", err)
	}
	defer rows.Close()
	var out []Workspace
	for rows.Next() {
		var w Workspace
		if err := rows.Scan(&w.ID, &w.Title, &w.Role, &w.CreatedAt); err != nil {
			return nil, fmt.Errorf("storage: scan workspace: %w", err)
		}
		out = append(out, w)
	}
	if err := rows.Err(); err != nil {
		if isCode(err, "22P02") { // pgx reports a bad UUID while reading rows, not from Query
			return nil, nil
		}
		return nil, fmt.Errorf("storage: read workspaces: %w", err)
	}
	return out, nil
}
