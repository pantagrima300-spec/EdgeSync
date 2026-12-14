# CRDT Design (M2: local-first core)

Scope: the document model and local persistence in `client/src/crdt`. No network code
exists yet. Everything here is framework-free; React only appears in `client/src/store`.

## Document schema
One `Y.Doc` per workspace, with two root types addressed **by name** (renaming one is a data migration):

| Root | Type | Contents |
|------|------|----------|
| `tasks` | `Y.Map<Y.Map>` | key = task id (UUID), value = one `Y.Map` per task |
| `notes` | `Y.Text` | the Markdown note |

Each task map holds `id, title, column, order, createdAt, updatedAt`. Columns (`todo`,
`in-progress`, `done`) are constants in code, not document data, so a new doc needs **no
seeding write**. That removes the classic "initialize on open" race with persisted or
remote state.

## Lifecycle (`doc.ts`, `registry.ts`)
1. `acquireWorkspace(id)` (ref-counted) creates the `Y.Doc` and attaches y-indexeddb
   (database `edgesync:ws:<id>`, which is also the workspace isolation boundary).
2. State is `hydrating` until `whenHydrated`. The UI renders no editors and allows no edits before that.
   `whenHydrated` never rejects: it resolves on success, failure, or destroy.
3. `releaseWorkspace(id)` destroys the doc after a 250 ms grace period (absorbs React
   StrictMode's mount/cleanup/mount). `destroy()` is idempotent: it stops timers, detaches
   observers, closes IndexedDB (pending write transactions finish first), destroys the `Y.Doc`.

## Persistence and the "saved" claim
y-indexeddb stores every update (origin other than itself) in an append-only `updates`
store and periodically compacts it. It gives no write acknowledgement, and its
`whenSynced` never rejects if the database cannot open. So `doc.ts`:
- builds its own `ready` promise (open failure or 5 s timeout => `error`);
- reports `memory-only` when IndexedDB is absent;
- reports `saved` only after **verification**: ~300 ms after the last edit it re-reads all
  stored updates, rebuilds a temporary doc and compares `Y.equalSnapshots` with the live
  doc. A mismatch is retried once, then becomes `error`.
Known limits: verification is O(log size) per settle (unmeasured at scale); y-indexeddb leaves
one unhandled promise rejection of its own if the database fails to open; a storage open
that succeeds after the timeout merges data but the session stays in `error`.

## Update handling
- Every mutator (`tasks.ts`) and text edit (`text-diff.ts`) is **one transaction = one Yjs update**.
- `Y.Text` edits use a minimal diff (common suffix, then prefix, caret as tie-breaker, no
  split surrogate pairs), so concurrent edits elsewhere in the note survive.
- Rendering: `useSyncExternalStore` over `observeDeep` (tasks) / `observe` (text) with
  cached snapshots; unchanged tasks keep object identity.

## Concurrency behaviour (all covered by tests)
| Situation | Result |
|-----------|--------|
| Different fields of one task edited on two replicas | both edits kept |
| Same task moved to different columns | replicas converge on one winner (by Yjs client-id rule, **not** wall-clock); never duplicated |
| Two tasks get equal `order` | sorted by `order`, then task id: identical everywhere |
| Delete vs concurrent edit of the same task | delete wins; the offline edit is discarded |
| Edits in different places of the note | both kept |
| Both type at the same index | both kept, deterministic order |
| Same word replaced concurrently | both replacements survive, possibly interleaved ("dogow") |

**Remaining limitations**
- `column` and `order` are separate keys, so concurrent moves can pair one peer's column
  with the other's order ("tearing"): converges, but the position is arbitrary. A single
  `position` key would fix it at the cost of coarser merging.
- `updatedAt` is advisory (clock skew, per-key winner).
- Rebalancing a column rewrites many `order` values and may conflict with concurrent moves.
- No undo history, no IME handling, no Markdown preview.

## M3 integration points
- Attach a WebSocket provider to `handle.doc` from outside; nothing in `crdt/` changes.
- Updates a provider applies carry the provider's own origin. y-indexeddb will persist them
  (it skips only its own origin), and the status will pass through `unsaved` -> `saved`
  for remote edits too. The provider must skip re-sending updates whose origin is itself.
- Gate connecting on `whenHydrated`, so the first sync step advertises a state vector that
  includes everything already on disk.
- Awareness (presence/cursors) is separate from the doc and is never persisted.
- `NoteEditor` already restores the caret via Yjs relative positions, which is what remote
  edits need; it is only tested with simulated remote updates so far.

## Network sync (M3d): `crdt/sync.ts`

`doc.ts` still knows nothing about the network. `openSync(handle)` attaches a stock
`y-websocket` `WebsocketProvider` to `handle.doc` from outside.

- **Hydrate first.** The provider is created with `connect: false` and `connect()` is called only
  after `handle.whenHydrated` resolves. If storage failed we still connect (editing and syncing
  work; the storage pill reports the durability problem separately).
- **`disableBc: true`.** No BroadcastChannel between tabs: every change must travel tab -> relay -> tab,
  so relay bugs cannot hide behind a browser shortcut.
- **What "synced" means.** `synced` = we received the relay's SyncStep2 on the current connection.
  It does NOT mean the data is stored on a server (the relay's log is in memory until M4).
  `connected` = socket open but no SyncStep2 yet; after `syncStallMs` (10 s) a detail message says so.
- **Offline edits.** y-websocket does not push local state on connect by itself; the relay's own
  SyncStep1 (part of its join preamble) triggers the client's SyncStep2 carrying offline edits.
  Tests cover this against a fake relay that behaves the same way; M3e re-checks with the Go relay.
- **Presence.** Awareness carries `{ name, color }` only. It is not part of the Y.Doc and is never persisted.
  Peer count is shown only while `synced`.
- **Lifecycle.** The registry creates the sync with the doc (only when `acquireWorkspace(..., { sync })`
  is given; default is local-only so tests never open sockets) and destroys it before the doc.
- **Config.** `VITE_RELAY_URL` (default `ws://127.0.0.1:8080/ws`; empty string disables sync).
- **Size limit.** A (re)connect sends the whole state in one frame, so a state over the relay's
  frame limit (1 MiB by default) cannot sync. `sync.ts` pre-checks the encoded size, treats close
  1009 as terminal (`blocked`, manual `retry()`), and reports `sizeRatio` so the status bar warns
  from 75%. Edits are not blocked: past the limit the workspace keeps working locally.
