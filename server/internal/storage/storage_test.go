package storage_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"edgesync/server/internal/storage"
	"edgesync/server/migrations"
)

// Integration tests need a real Postgres. Start one with:
//
//	podman run -d --name edgesync-test-pg -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=edgesync_test \
//	    -e POSTGRES_DB=edgesync_test --tmpfs /var/lib/postgresql/data docker.io/library/postgres:16-alpine
//	$env:EDGESYNC_TEST_DATABASE_URL = "postgres://postgres:edgesync_test@127.0.0.1:55432/edgesync_test?sslmode=disable"
//
// Without the variable the tests SKIP (so `go test ./...` works anywhere); set
// EDGESYNC_REQUIRE_DB=1 to turn a missing database into a failure instead.
func testDSN(t *testing.T) string {
	t.Helper()
	dsn := os.Getenv("EDGESYNC_TEST_DATABASE_URL")
	if dsn == "" {
		if os.Getenv("EDGESYNC_REQUIRE_DB") == "1" {
			t.Fatal("EDGESYNC_TEST_DATABASE_URL is not set but EDGESYNC_REQUIRE_DB=1")
		}
		t.Skip("EDGESYNC_TEST_DATABASE_URL not set: skipping Postgres integration test")
	}
	return dsn
}

var (
	sharedOnce  sync.Once
	sharedStore *storage.Store
	sharedErr   error
)

// testStore returns a Store on the shared test database (migrated once per test run).
func testStore(t *testing.T) *storage.Store {
	t.Helper()
	dsn := testDSN(t)
	sharedOnce.Do(func() {
		ctx := context.Background()
		sharedStore, sharedErr = storage.Open(ctx, dsn, storage.Config{})
		if sharedErr == nil {
			sharedErr = sharedStore.Migrate(ctx)
		}
	})
	if sharedErr != nil {
		t.Fatalf("shared store: %v", sharedErr)
	}
	return sharedStore
}

func rawPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool, err := pgxpool.New(context.Background(), testDSN(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// newWorkspace inserts a workspace row (the log has a foreign key to it) and returns its id.
func newWorkspace(t *testing.T) string {
	t.Helper()
	var id string
	err := rawPool(t).QueryRow(context.Background(),
		`insert into workspaces (owner_id, title) values (gen_random_uuid(), 'test') returning id::text`).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// freshDB creates an empty database for migration tests and returns a pool on it.
func freshDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := testDSN(t)
	ctx := context.Background()
	admin := rawPool(t)
	name := fmt.Sprintf("edgesync_mig_%d", time.Now().UnixNano())
	if _, err := admin.Exec(ctx, `create database `+name); err != nil {
		t.Fatalf("create database: %v", err)
	}
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pool.Close()
		_, _ = admin.Exec(ctx, `drop database if exists `+name+` with (force)`)
	})
	return pool
}

// ------------------------------------------------------------------ migrations

func TestMigrateAppliesEmbeddedMigrationsOnceAndIsIdempotent(t *testing.T) {
	pool := freshDB(t)
	ctx := context.Background()
	for i := 0; i < 2; i++ { // second run must be a no-op
		if err := storage.Migrate(ctx, pool, migrations.FS); err != nil {
			t.Fatalf("migrate run %d: %v", i+1, err)
		}
	}
	var n int
	if err := pool.QueryRow(ctx, `select count(*) from schema_migrations`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n < 2 {
		t.Fatalf("schema_migrations rows = %d, want >= 2", n)
	}
	for _, col := range [][2]string{{"doc_snapshots", "state_vector"}, {"doc_updates", "compacted_at"}} {
		var found bool
		err := pool.QueryRow(ctx,
			`select exists (select 1 from information_schema.columns where table_name=$1 and column_name=$2)`,
			col[0], col[1]).Scan(&found)
		if err != nil || !found {
			t.Fatalf("column %s.%s missing (err=%v)", col[0], col[1], err)
		}
	}
}

func TestMigrateIsSafeWhenRunConcurrently(t *testing.T) {
	pool := freshDB(t)
	ctx := context.Background()
	var wg sync.WaitGroup
	errs := make(chan error, 6)
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- storage.Migrate(ctx, pool, migrations.FS)
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent migrate: %v", err)
		}
	}
	var dup int
	if err := pool.QueryRow(ctx, `select count(*) - count(distinct version) from schema_migrations`).Scan(&dup); err != nil || dup != 0 {
		t.Fatalf("duplicate migration records: %d (err=%v)", dup, err)
	}
}

func TestMigrateRollsBackAFailingMigrationAndRecordsNothing(t *testing.T) {
	pool := freshDB(t)
	ctx := context.Background()
	files := fstest.MapFS{
		"001_ok.sql":  {Data: []byte(`create table good (i int);`)},
		"002_bad.sql": {Data: []byte(`create table partial (i int); select 1/0;`)},
	}
	if err := storage.Migrate(ctx, pool, files); err == nil {
		t.Fatal("expected the failing migration to return an error")
	}
	var recorded []string
	rows, err := pool.Query(ctx, `select version from schema_migrations order by version`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var v string
		_ = rows.Scan(&v)
		recorded = append(recorded, v)
	}
	if len(recorded) != 1 || recorded[0] != "001_ok.sql" {
		t.Fatalf("recorded = %v, want only 001_ok.sql", recorded)
	}
	var partial bool
	if err := pool.QueryRow(ctx, `select to_regclass('partial') is not null`).Scan(&partial); err != nil || partial {
		t.Fatalf("table from the failed migration survived (partial=%v err=%v)", partial, err)
	}
}

func TestMigrateDetectsAnEditedAppliedMigration(t *testing.T) {
	pool := freshDB(t)
	ctx := context.Background()
	v1 := fstest.MapFS{"001_a.sql": {Data: []byte(`create table a (i int);`)}}
	if err := storage.Migrate(ctx, pool, v1); err != nil {
		t.Fatal(err)
	}
	v2 := fstest.MapFS{"001_a.sql": {Data: []byte(`create table a (i int, j int);`)}}
	if err := storage.Migrate(ctx, pool, v2); !errors.Is(err, storage.ErrMigrationModified) {
		t.Fatalf("err = %v, want ErrMigrationModified", err)
	}
}

func TestMigrateRejectsBadFileNames(t *testing.T) {
	pool := freshDB(t)
	files := fstest.MapFS{"init.sql": {Data: []byte(`select 1;`)}}
	if err := storage.Migrate(context.Background(), pool, files); err == nil {
		t.Fatal("expected a naming error")
	}
}

// ----------------------------------------------------------------------- log

func TestAppendThenLoadReturnsUpdatesInOrder(t *testing.T) {
	s, ctx, ws := testStore(t), context.Background(), ""
	ws = newWorkspace(t)

	st, err := s.Load(ctx, ws)
	if err != nil || st.Snapshot != nil || len(st.Updates) != 0 || st.LastUpdateID != 0 {
		t.Fatalf("empty workspace: %+v err=%v", st, err)
	}
	ids, err := s.AppendBatch(ctx, ws, [][]byte{[]byte("a"), []byte("b"), []byte("c")})
	if err != nil || len(ids) != 3 || !(ids[0] < ids[1] && ids[1] < ids[2]) {
		t.Fatalf("batch ids = %v err=%v", ids, err)
	}
	d, err := s.Append(ctx, ws, []byte("d"))
	if err != nil || d <= ids[2] {
		t.Fatalf("append id = %d (prev %d) err=%v", d, ids[2], err)
	}
	st, err = s.Load(ctx, ws)
	if err != nil {
		t.Fatal(err)
	}
	var got string
	for _, u := range st.Updates {
		got += string(u.Data)
	}
	if got != "abcd" {
		t.Fatalf("payload order = %q, want abcd", got)
	}
}

func TestAppendValidation(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	ws := newWorkspace(t)
	if _, err := s.Append(ctx, ws, nil); !errors.Is(err, storage.ErrEmptyPayload) {
		t.Fatalf("empty: %v", err)
	}
	if _, err := s.Append(ctx, ws, make([]byte, (1<<20)+1)); !errors.Is(err, storage.ErrTooLarge) {
		t.Fatalf("too large: %v", err)
	}
	if _, err := s.Append(ctx, "00000000-0000-4000-8000-000000000000", []byte("x")); !errors.Is(err, storage.ErrNoWorkspace) {
		t.Fatalf("no workspace: %v", err)
	}
}

func TestLargePayloadRoundTrips(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	ws := newWorkspace(t)
	payload := bytes.Repeat([]byte{0xAB, 0x00, 0xFF}, (1<<20)/3) // ~1 MiB, includes NUL bytes
	if _, err := s.Append(ctx, ws, payload); err != nil {
		t.Fatal(err)
	}
	st, err := s.Load(ctx, ws)
	if err != nil || len(st.Updates) != 1 || !bytes.Equal(st.Updates[0].Data, payload) {
		t.Fatalf("round trip failed (err=%v, updates=%d)", err, len(st.Updates))
	}
}

// ----------------------------------------------------------------- compaction

func TestCompactReplacesLogPrefixAndKeepsTheTail(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	pool := rawPool(t)
	ws := newWorkspace(t)
	ids, err := s.AppendBatch(ctx, ws, [][]byte{[]byte("1"), []byte("2"), []byte("3"), []byte("4"), []byte("5")})
	if err != nil {
		t.Fatal(err)
	}

	res, err := s.Compact(ctx, ws, storage.Snapshot{State: []byte("S123"), Vector: []byte{0x01, 0x02}, Through: ids[2]})
	if err != nil || res.RowsRetired != 3 || res.Through != ids[2] || res.SnapshotBytes != 4 {
		t.Fatalf("compact result %+v err=%v", res, err)
	}
	st, err := s.Load(ctx, ws)
	if err != nil {
		t.Fatal(err)
	}
	if string(st.Snapshot) != "S123" || !bytes.Equal(st.SnapshotVector, []byte{1, 2}) || st.LastUpdateID != ids[2] {
		t.Fatalf("snapshot state wrong: %+v", st)
	}
	if len(st.Updates) != 2 || string(st.Updates[0].Data) != "4" || string(st.Updates[1].Data) != "5" {
		t.Fatalf("tail wrong: %+v", st.Updates)
	}
	// Retired rows are soft-deleted, not gone (recovery window for a bad snapshot).
	var retired, live int
	_ = pool.QueryRow(ctx, `select count(*) from doc_updates where workspace_id=$1::uuid and compacted_at is not null`, ws).Scan(&retired)
	_ = pool.QueryRow(ctx, `select count(*) from doc_updates where workspace_id=$1::uuid and compacted_at is null`, ws).Scan(&live)
	if retired != 3 || live != 2 {
		t.Fatalf("retired=%d live=%d, want 3 and 2", retired, live)
	}

	// A second compaction moves the watermark on and bumps the version.
	if _, err := s.Compact(ctx, ws, storage.Snapshot{State: []byte("S12345"), Vector: []byte{3}, Through: ids[4]}); err != nil {
		t.Fatal(err)
	}
	var version int64
	_ = pool.QueryRow(ctx, `select clock_version from doc_snapshots where workspace_id=$1::uuid`, ws).Scan(&version)
	if version != 2 {
		t.Fatalf("clock_version = %d, want 2", version)
	}
	st, _ = s.Load(ctx, ws)
	if len(st.Updates) != 0 || string(st.Snapshot) != "S12345" {
		t.Fatalf("after second compaction: %+v", st)
	}
}

func TestCompactRejectsBadWatermarksAndInputs(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	ws := newWorkspace(t)
	ids, _ := s.AppendBatch(ctx, ws, [][]byte{[]byte("1"), []byte("2")})
	snap := func(through int64) storage.Snapshot {
		return storage.Snapshot{State: []byte("S"), Vector: []byte{1}, Through: through}
	}

	if _, err := s.Compact(ctx, ws, snap(ids[1]+1000)); !errors.Is(err, storage.ErrWatermarkAhead) {
		t.Fatalf("ahead: %v", err)
	}
	if _, err := s.Compact(ctx, ws, snap(0)); !errors.Is(err, storage.ErrStaleWatermark) {
		t.Fatalf("zero: %v", err)
	}
	if _, err := s.Compact(ctx, ws, snap(ids[1])); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Compact(ctx, ws, snap(ids[1])); !errors.Is(err, storage.ErrStaleWatermark) {
		t.Fatalf("repeat: %v", err)
	}
	if _, err := s.Compact(ctx, ws, snap(ids[0])); !errors.Is(err, storage.ErrStaleWatermark) {
		t.Fatalf("backwards: %v", err)
	}
	if _, err := s.Compact(ctx, ws, storage.Snapshot{Vector: []byte{1}, Through: ids[1]}); !errors.Is(err, storage.ErrEmptyPayload) {
		t.Fatalf("empty state: %v", err)
	}
	if _, err := s.Compact(ctx, "00000000-0000-4000-8000-000000000000", snap(1)); !errors.Is(err, storage.ErrNoWorkspace) {
		t.Fatalf("no workspace: %v", err)
	}
	// Rejected compactions changed nothing.
	st, _ := s.Load(ctx, ws)
	if st.LastUpdateID != ids[1] {
		t.Fatalf("watermark = %d, want %d", st.LastUpdateID, ids[1])
	}
}

func TestConcurrentCompactionsOfTheSameWatermarkLetExactlyOneWin(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	ws := newWorkspace(t)
	ids, _ := s.AppendBatch(ctx, ws, [][]byte{[]byte("1"), []byte("2"), []byte("3")})

	const n = 8
	results := make(chan error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := s.Compact(ctx, ws, storage.Snapshot{State: []byte(fmt.Sprintf("S%d", i)), Vector: []byte{1}, Through: ids[2]})
			results <- err
		}(i)
	}
	wg.Wait()
	close(results)
	wins, stale := 0, 0
	for err := range results {
		switch {
		case err == nil:
			wins++
		case errors.Is(err, storage.ErrStaleWatermark):
			stale++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if wins != 1 || stale != n-1 {
		t.Fatalf("wins=%d stale=%d, want 1 and %d", wins, stale, n-1)
	}
}

// The invariant that motivated the per-workspace lock. The "snapshot" is modelled as the JSON set of
// payload tags it contains, built from a consistent Load. While appenders run flat out, a compactor
// repeatedly snapshots "everything visible" and retires it. At the end every acknowledged append
// must be in exactly one place: the snapshot OR the live tail. A row that commits "below" an
// already-written watermark would vanish and fail this test.
func TestNoUpdateIsLostWhenCompactionRacesAppends(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	ws := newWorkspace(t)

	const appenders, perAppender = 8, 60
	var mu sync.Mutex
	acked := map[string]bool{}

	done := make(chan struct{})
	var compactErr error
	var cwg sync.WaitGroup
	cwg.Add(1)
	go func() {
		defer cwg.Done()
		for {
			select {
			case <-done:
				return
			default:
			}
			st, err := s.Load(ctx, ws)
			if err != nil {
				compactErr = err
				return
			}
			if len(st.Updates) == 0 {
				continue
			}
			var tags []string
			if st.Snapshot != nil {
				_ = json.Unmarshal(st.Snapshot, &tags)
			}
			for _, u := range st.Updates {
				tags = append(tags, string(u.Data))
			}
			blob, _ := json.Marshal(tags)
			through := st.Updates[len(st.Updates)-1].ID
			if _, err := s.Compact(ctx, ws, storage.Snapshot{State: blob, Vector: []byte{1}, Through: through}); err != nil && !errors.Is(err, storage.ErrStaleWatermark) {
				compactErr = err
				return
			}
		}
	}()

	var awg sync.WaitGroup
	for a := 0; a < appenders; a++ {
		awg.Add(1)
		go func(a int) {
			defer awg.Done()
			for i := 0; i < perAppender; i++ {
				tag := fmt.Sprintf("a%d-%d", a, i)
				if _, err := s.Append(ctx, ws, []byte(tag)); err != nil {
					t.Errorf("append %s: %v", tag, err)
					return
				}
				mu.Lock()
				acked[tag] = true
				mu.Unlock()
			}
		}(a)
	}
	awg.Wait()
	close(done)
	cwg.Wait()
	if compactErr != nil {
		t.Fatalf("compactor: %v", compactErr)
	}

	st, err := s.Load(ctx, ws)
	if err != nil {
		t.Fatal(err)
	}
	var tags []string
	if st.Snapshot != nil {
		_ = json.Unmarshal(st.Snapshot, &tags)
	}
	for _, u := range st.Updates {
		tags = append(tags, string(u.Data))
	}
	sort.Strings(tags)
	seen := map[string]int{}
	for _, tag := range tags {
		seen[tag]++
	}
	for tag := range acked {
		if seen[tag] == 0 {
			t.Errorf("LOST: %s was acknowledged but is in neither snapshot nor tail", tag)
		}
	}
	for tag, n := range seen {
		if n != 1 {
			t.Errorf("DUPLICATE: %s appears %d times", tag, n)
		}
	}
	if len(acked) != appenders*perAppender {
		t.Fatalf("acked %d, want %d", len(acked), appenders*perAppender)
	}
}

// Invariant 2: the snapshot write and the retirement of log rows commit together or not at all.
// A trigger makes the retirement step fail AFTER the snapshot was written inside the transaction.
func TestCompactIsAtomic(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	pool := rawPool(t)
	ws := newWorkspace(t)
	ids, _ := s.AppendBatch(ctx, ws, [][]byte{[]byte("1"), []byte("2")})

	for _, stmt := range []string{
		`create or replace function edgesync_test_fail() returns trigger language plpgsql as $$ begin raise exception 'injected failure'; end $$`,
		fmt.Sprintf(`create trigger edgesync_test_fail before update on doc_updates for each row when (new.workspace_id = '%s'::uuid) execute function edgesync_test_fail()`, ws),
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { _, _ = pool.Exec(ctx, `drop trigger if exists edgesync_test_fail on doc_updates`) })

	if _, err := s.Compact(ctx, ws, storage.Snapshot{State: []byte("S"), Vector: []byte{1}, Through: ids[1]}); err == nil {
		t.Fatal("expected the injected failure")
	}
	st, err := s.Load(ctx, ws)
	if err != nil {
		t.Fatal(err)
	}
	if st.Snapshot != nil || st.LastUpdateID != 0 || len(st.Updates) != 2 {
		t.Fatalf("partial compaction leaked: snapshot=%q watermark=%d updates=%d", st.Snapshot, st.LastUpdateID, len(st.Updates))
	}
}

func TestPurgeRetiredOnlyRemovesOldRetiredRows(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	pool := rawPool(t)
	ws := newWorkspace(t)
	ids, _ := s.AppendBatch(ctx, ws, [][]byte{[]byte("1"), []byte("2"), []byte("3")})
	if _, err := s.Compact(ctx, ws, storage.Snapshot{State: []byte("S"), Vector: []byte{1}, Through: ids[1]}); err != nil {
		t.Fatal(err)
	}
	count := func() (n int) {
		_ = pool.QueryRow(ctx, `select count(*) from doc_updates where workspace_id=$1::uuid`, ws).Scan(&n)
		return
	}
	if _, err := s.PurgeRetired(ctx, 3600); err != nil || count() != 3 {
		t.Fatalf("a fresh retirement must survive the purge (rows=%d err=%v)", count(), err)
	}
	if _, err := pool.Exec(ctx, `update doc_updates set compacted_at = now() - interval '2 hours' where workspace_id=$1::uuid and compacted_at is not null`, ws); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PurgeRetired(ctx, 3600); err != nil {
		t.Fatal(err)
	}
	if count() != 1 {
		t.Fatalf("rows after purge = %d, want 1 (the live tail)", count())
	}
	st, _ := s.Load(ctx, ws)
	if len(st.Updates) != 1 || string(st.Updates[0].Data) != "3" {
		t.Fatalf("live tail damaged by purge: %+v", st.Updates)
	}
}

func TestExistsAndLoadDistinguishUnknownFromEmpty(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	ws := newWorkspace(t)
	if ok, err := s.Exists(ctx, ws); err != nil || !ok {
		t.Fatalf("existing workspace: ok=%v err=%v", ok, err)
	}
	for _, id := range []string{"00000000-0000-4000-8000-000000000000", "not-a-uuid", ""} {
		if ok, err := s.Exists(ctx, id); err != nil || ok {
			t.Fatalf("Exists(%q) = %v, %v; want false, nil", id, ok, err)
		}
		if _, err := s.Load(ctx, id); !errors.Is(err, storage.ErrNoWorkspace) {
			t.Fatalf("Load(%q) err = %v, want ErrNoWorkspace", id, err)
		}
	}
	if st, err := s.Load(ctx, ws); err != nil || len(st.Updates) != 0 {
		t.Fatalf("an existing, empty workspace must load fine: %+v err=%v", st, err)
	}
}

func newUser(t *testing.T) string {
	t.Helper()
	var id string
	if err := rawPool(t).QueryRow(context.Background(), `select gen_random_uuid()::text`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func addMember(t *testing.T, ws, user, role string) {
	t.Helper()
	if _, err := rawPool(t).Exec(context.Background(),
		`insert into workspace_members (workspace_id, user_id, role) values ($1::uuid, $2::uuid, $3)`, ws, user, role); err != nil {
		t.Fatal(err)
	}
}

func TestRoleReflectsMembershipOwnershipAndNothingElse(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	owner, editor, viewer, stranger := newUser(t), newUser(t), newUser(t), newUser(t)
	ws, err := st.CreateWorkspace(ctx, owner, "roles")
	if err != nil {
		t.Fatal(err)
	}
	addMember(t, ws, editor, "editor")
	addMember(t, ws, viewer, "viewer")

	for user, want := range map[string]string{owner: "owner", editor: "editor", viewer: "viewer", stranger: ""} {
		got, err := st.Role(ctx, ws, user)
		if err != nil || got != want {
			t.Errorf("role of %s = %q (err %v), want %q", user, got, err, want)
		}
	}
	// A workspace row whose owner has no membership row (seeded by hand) still has that owner.
	hand := newUser(t)
	var seeded string
	if err := rawPool(t).QueryRow(ctx, `insert into workspaces (owner_id, title) values ($1::uuid, 'seeded') returning id::text`, hand).Scan(&seeded); err != nil {
		t.Fatal(err)
	}
	if got, _ := st.Role(ctx, seeded, hand); got != "owner" {
		t.Errorf("owner_id without a membership row: role %q, want owner", got)
	}
	// Garbage ids and unknown workspaces are "not a member", never an error and never a role.
	for _, c := range [][2]string{{"nope", owner}, {ws, "nope"}, {"00000000-0000-4000-8000-000000000000", owner}, {"", ""}} {
		if got, err := st.Role(ctx, c[0], c[1]); err != nil || got != "" {
			t.Errorf("role(%q,%q) = %q, %v; want empty and no error", c[0], c[1], got, err)
		}
	}
}

func TestCreateWorkspaceValidatesAndMakesTheOwnerAMember(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	owner := newUser(t)

	for name, title := range map[string]string{"empty": "", "201 chars": strings.Repeat("a", 201)} {
		if _, err := st.CreateWorkspace(ctx, owner, title); !errors.Is(err, storage.ErrInvalidTitle) {
			t.Errorf("%s: err = %v, want ErrInvalidTitle", name, err)
		}
	}
	// The limit counts characters, not bytes: 200 two-byte characters are fine.
	if _, err := st.CreateWorkspace(ctx, owner, strings.Repeat("é", 200)); err != nil {
		t.Errorf("200 multi-byte characters rejected: %v", err)
	}
	if _, err := st.CreateWorkspace(ctx, "not-a-uuid", "x"); err == nil {
		t.Error("a non-UUID owner was accepted")
	}
	id, err := st.CreateWorkspace(ctx, owner, "mine")
	if err != nil {
		t.Fatal(err)
	}
	var n int
	if err := rawPool(t).QueryRow(ctx,
		`select count(*) from workspace_members where workspace_id = $1::uuid and user_id = $2::uuid and role = 'owner'`, id, owner).Scan(&n); err != nil || n != 1 {
		t.Fatalf("owner membership rows = %d (%v), want 1", n, err)
	}
	if ok, _ := st.Exists(ctx, id); !ok {
		t.Fatal("created workspace does not exist")
	}
}

func TestListWorkspacesReturnsOnlyTheUsersOwnNewestFirst(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	me, other := newUser(t), newUser(t)
	first, _ := st.CreateWorkspace(ctx, me, "first")
	time.Sleep(5 * time.Millisecond)
	second, _ := st.CreateWorkspace(ctx, me, "second")
	theirs, _ := st.CreateWorkspace(ctx, other, "theirs")
	addMember(t, theirs, me, "viewer")

	got, err := st.ListWorkspaces(ctx, me)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 {
		t.Fatalf("got %d workspaces, want 3: %+v", len(got), got)
	}
	// Newest first: theirs (shared with me) was created last, then second, then first.
	if got[0].ID != theirs || got[0].Role != "viewer" || got[1].ID != second || got[1].Role != "owner" || got[2].ID != first {
		t.Fatalf("order/roles wrong: %+v", got)
	}
	if empty, err := st.ListWorkspaces(ctx, newUser(t)); err != nil || len(empty) != 0 {
		t.Fatalf("stranger sees %v (%v)", empty, err)
	}
	if none, err := st.ListWorkspaces(ctx, "not-a-uuid"); err != nil || len(none) != 0 {
		t.Fatalf("garbage id: %v, %v", none, err)
	}
}
