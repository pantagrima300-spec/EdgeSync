# EdgeSync Architecture (M1 draft)

Source of truth: *EdgeSync Technical Blueprint & Architecture Report*. Items marked
**[R]** are additions, **[V]** need validation by implementation or measurement.

## Goals
- Local-first: every write hits the local `Y.Doc` and IndexedDB before any network call.
- Deterministic merge of concurrent offline edits via Yjs CRDTs (no LWW).
- A thin Go relay for rooms, auth and persistence; clients own document semantics.

## Components
```
Browser: React UI -> Y.Doc (Y.Map tasks, Y.Text notes) -> y-indexeddb
            | binary WebSocket frames (docs/protocol.md)
Go relay:   hub -> room (goroutine + channels) -> peers
            | storage interface
Postgres:   workspaces, workspace_members, doc_updates, doc_snapshots
```

| Path | Responsibility |
|------|----------------|
| `client/src/crdt` | Y.Doc setup, providers (IndexedDB, WebSocket) |
| `client/src/store` | Hooks binding React to Y.Map / Y.Text |
| `client/src/components` | Kanban, Markdown editor, status UI |
| `server/internal/protocol` | [R] Frame encode/decode, pure and unit-tested |
| `server/internal/hub` | Rooms, peers, broadcast, limits |
| `server/internal/auth` | [R] JWT verification, membership checks |
| `server/internal/storage` | Snapshot and update-log repository (Postgres) |
| `server/internal/compactor` | Background snapshot compaction |
| `loadtest/` | [R] Go load generator for the 500-peer objective |

## Key decision: the relay has no Yjs engine [V]
Go has no mature Yjs implementation, so the relay stores and forwards raw updates and
does not compute diffs. See `docs/protocol.md`. Consequence: the blueprint's "server
computes the minimal diff" and "server-side tombstone compaction" are replaced by
replay-from-log and **client-assisted compaction**: a client uploads
`Y.encodeStateAsUpdate(doc)`, and the server atomically stores it as the snapshot and
deletes log rows up to a watermark. Alternatives (Node sidecar, y-crdt via WASM) are
deferred; revisit if compaction ratios or trust in clients prove inadequate.

## Persistence invariants
1. A snapshot with `last_update_id = N` contains every update with id <= N.
2. Compaction writes the snapshot and retires rows <= N in one transaction.
3. Recovery = snapshot + all rows with id > `last_update_id`. Replays are idempotent.
4. **Rows of one workspace become visible in id order.** A plain `bigserial` does not give this:
   transaction A takes id 5, B takes id 6 and commits, a compaction sets the watermark to 6, then A
   commits row 5 "below" the watermark and it is never loaded again (a silently lost edit).
   `Append` and `Compact` therefore take the same per-workspace `pg_advisory_xact_lock`
   (transaction-level, so it also works behind a transaction-mode pooler). Removing the lock from
   `Append` makes `TestNoUpdateIsLostWhenCompactionRacesAppends` lose acknowledged updates.
5. Retired rows are soft-deleted (`compacted_at`) and purged after a retention window, so a bad
   snapshot uploaded by a buggy or malicious client can be recovered from. Readers use the watermark,
   never `compacted_at`.

The relay cannot verify that a snapshot contains everything up to its watermark (no Yjs engine);
it only checks that the watermark moves forward and does not point past the newest logged update.

## Security model [R]
- Supabase Auth issues the JWT; Go verifies it and checks `workspace_members`.
- RLS does not protect the relay's server connection; Go enforces access itself.
- Viewers are read-only at the relay.

## Claims policy
No performance figure (latency, payload size, peer count) is stated as fact until it is
measured and recorded in `docs/benchmarks.md` with the test environment.

## Status
| Milestone | State |
|-----------|-------|
| M1 repo, docs, schema draft | done |
| M2 local-first client core | done |
| M3 relay (protocol, hub, binary), client sync, e2e | done; in-memory only, no auth |
| M4a Postgres storage layer (migrations, append, load, compact) | done |
| M4b hub persistence (load, write-behind, restart survival) | done |
| M4c client-assisted compaction (barrier, snapshot upload, snapshot-vector Step1, retention purge) | done; opt-in |
| M4d JWT auth, membership, roles, REST workspaces, authenticated snapshot | done; tested with locally signed tokens, NOT yet against a real Supabase project |
| M4e client sign-in (Supabase SDK behind an interface), workspace list over REST, token refresh, read-only viewers, offline list cache | done; tested with a fake provider and locally signed tokens, NOT against a real Supabase project (docs/auth.md) |
| M4f containers, compose, README | images built and run with Podman and checked (non-root, read-only fs, no secrets in layers, data survives a relay container re-create); `podman compose` (Docker Compose v5.8.1 as provider) brought the stack up, passed `stack.ps1 smoke`, and kept data across `down`/`up`; not run with Docker itself |
| M5 load test, benchmarks | done: generator (`server/cmd/loadtest`), 14 scenarios x 1-3 runs, Go micro-benchmarks, results in `loadtest/`; single laptop, synthetic payloads, no failure point found up to 10,000 peers |
| M6 sharing: invite by email, claim on verified sign-in, roles, remove, People panel | done; unit, integration (Postgres), 14 mutation checks and an end-to-end run with locally signed tokens; the verified-email claim of a real identity provider and two real browsers are NOT checked |
| M6b live revocation: removal (4403) and role change (4402) close open connections at once; periodic sweep as backstop | done; hub/server/storage/client tests, 17 mutation checks, e2e on the real relay and Postgres; per relay process only |

Database tests run against a throwaway Postgres (see `scripts/dev-db.ps1`); containers are
verified with Podman, not Docker. No Supabase project exists yet: real sign-in is unverified (see docs/auth.md).
