// End-to-end with Postgres: real Go relay binary + real y-websocket clients + a real database.
// Needs EDGESYNC_TEST_DATABASE_URL (see scripts/dev-db.ps1). Without it these tests are skipped;
// with EDGESYNC_REQUIRE_DB=1 a missing URL is a failure.
import { Client as PgClient } from 'pg'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkspaceDoc, type WorkspaceDoc } from '../crdt/doc.ts'
import { openSync, type SyncHandle } from '../crdt/sync.ts'
import { addTask, listTasks } from '../crdt/tasks.ts'
import { buildRelay, freePort, startRelay, waitFor, type RelayProcess } from './harness.ts'

const dsn = process.env.EDGESYNC_TEST_DATABASE_URL
if (!dsn && process.env.EDGESYNC_REQUIRE_DB === '1') {
  throw new Error('EDGESYNC_TEST_DATABASE_URL is not set but EDGESYNC_REQUIRE_DB=1')
}

let exe: string
beforeAll(() => {
  if (dsn) exe = buildRelay()
})

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new PgClient({ connectionString: dsn })
  await c.connect()
  try {
    return (await c.query(text, params)).rows as T[]
  } finally {
    await c.end()
  }
}

async function newWorkspace(): Promise<string> {
  // These tests run the relay WITHOUT authentication, where there is no REST API, so the test seeds one. Migrations were applied
  // by the relay that started first (the Go tests and `-migrate` both do it), so make sure of it.
  const probe = await startRelay(exe, undefined, { databaseUrl: dsn })
  await probe.kill()
  const rows = await sql<{ id: string }>(
    `insert into workspaces (owner_id, title) values (gen_random_uuid(), 'e2e') returning id::text as id`,
  )
  return rows[0].id
}

async function relay(port?: number): Promise<RelayProcess> {
  const r = await startRelay(exe, port, { databaseUrl: dsn })
  cleanups.push(() => r.kill())
  return r
}

interface Client {
  ws: WorkspaceDoc
  sync: SyncHandle
  stop(): void
}
function client(url: string, room: string): Client {
  const ws = openWorkspaceDoc(room, { createPersistence: () => null })
  const sync = openSync(ws, { url, maxBackoffMs: 400, user: { name: 'e2e', color: 'blue' } })
  const stop = () => {
    sync.destroy()
    void ws.destroy()
  }
  cleanups.push(stop)
  return { ws, sync, stop }
}
const synced = (c: Client) => c.sync.getState().status === 'synced'

/** Everything the relay received has been confirmed by the database. */
async function waitSaved(r: RelayProcess, atLeast: number) {
  await waitFor(async () => {
    const h = await r.health()
    return h.persisted_updates >= atLeast && h.pending_updates === 0
  }, `relay saved >= ${atLeast} updates`)
}

describe.skipIf(!dsn)('persistence: real relay + real Postgres', () => {
  it('state survives everyone leaving AND the relay being killed (the M3 "eviction" limit is gone)', async () => {
    const ws = await newWorkspace()
    const first = await relay()
    const a = client(first.url, ws)
    await waitFor(() => synced(a), 'A synced')
    a.ws.notes.insert(0, 'persisted across a relay restart')
    addTask(a.ws.tasks, { title: 'saved task', column: 'todo' })
    await waitSaved(first, 2)

    a.stop()
    await waitFor(async () => (await first.health()).rooms === 0, 'room evicted once clean')
    const savedByFirst = (await first.health()).persisted_updates // read BEFORE killing it
    await first.kill()
    // The database holds exactly what the relay says it saved: no phantom or duplicate rows.
    const countRows = async () =>
      Number((await sql<{ n: string }>(`select count(*)::text as n from doc_updates where workspace_id = $1`, [ws]))[0].n)
    const rowsAfterFirst = await countRows()
    expect(rowsAfterFirst).toBe(savedByFirst)

    const second = await relay()
    const b = client(second.url, ws) // a brand-new client with an empty document
    await waitFor(() => synced(b), 'B synced')
    await waitFor(() => b.ws.notes.toString() === 'persisted across a relay restart', 'B sees the note')
    expect(listTasks(b.ws.tasks).map((t) => t.title)).toEqual(['saved task'])

    // KNOWN LIMITATION (bounded by M4c when -enable-compaction is on; see compaction.e2e.test.ts): the relay's Step1 asks every joining client for its WHOLE state,
    // and the relay logs that reply as one more row (it hashes differently from the original updates).
    // So log growth is O(joins x document size) until compaction exists. Characterized, not desired.
    await waitSaved(second, 1)
    expect(await countRows()).toBeGreaterThan(rowsAfterFirst)
  })

  it('edits made while the relay was down reach the database once it is back, and survive another restart', async () => {
    const ws = await newWorkspace()
    const port = await freePort()
    const first = await relay(port)
    const a = client(first.url, ws)
    await waitFor(() => synced(a), 'A synced')
    a.ws.notes.insert(0, 'before outage. ')
    await waitSaved(first, 1)

    await first.kill()
    await waitFor(() => !synced(a), 'A notices the outage')
    a.ws.notes.insert(a.ws.notes.length, 'during outage.')

    const second = await relay(port) // same port: A's provider reconnects by itself
    await waitFor(() => synced(a), 'A reconnected', 20_000)
    await waitSaved(second, 1)
    a.stop()
    await waitFor(async () => (await second.health()).rooms === 0, 'room evicted once clean')
    await second.kill()

    const third = await relay()
    const b = client(third.url, ws)
    await waitFor(() => b.ws.notes.toString() === 'before outage. during outage.', 'B sees both edits', 15_000)
  })

  it('refuses ids that are not UUIDs or do not exist, with ordinary HTTP errors', async () => {
    const r = await relay()
    expect((await fetch(`${r.httpUrl}/ws/local-workspace`)).status).toBe(400)
    expect((await fetch(`${r.httpUrl}/ws/00000000-0000-4000-8000-000000000000`)).status).toBe(404)
    const h = await r.health()
    expect(h.persistence).toBe('ok')
    expect(h.rooms).toBe(0)
  })

  it('a relay with no database still behaves like M3 (persistence off, any valid id)', async () => {
    const r = await startRelay(exe)
    cleanups.push(() => r.kill())
    expect((await r.health()).persistence).toBe('off')
    expect((await fetch(`${r.httpUrl}/ws/local-workspace`)).status).not.toBe(400)
  })
})
