// End-to-end compaction: real Go relay + real Postgres + real y-websocket clients answering the
// relay's snapshot requests over real HTTP. Skipped without EDGESYNC_TEST_DATABASE_URL (see
// scripts/dev-db.ps1); EDGESYNC_REQUIRE_DB=1 turns a missing URL into a failure.
import { Client as PgClient } from 'pg'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { openWorkspaceDoc, type WorkspaceDoc } from '../crdt/doc.ts'
import { openSync, type SyncHandle } from '../crdt/sync.ts'
import { addTask, listTasks } from '../crdt/tasks.ts'
import { buildRelay, startRelay, waitFor, type RelayProcess } from './harness.ts'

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
  const rows = await sql<{ id: string }>(
    `insert into workspaces (owner_id, title) values (gen_random_uuid(), 'e2e-compaction') returning id::text as id`,
  )
  return rows[0].id
}

const COMPACTING = ['-enable-compaction', '-compact-min-updates', '5', '-compact-min-interval', '100ms']

async function relay(args: string[] = COMPACTING, port?: number): Promise<RelayProcess> {
  // The first relay on a fresh database applies the migrations; later ones find them in place.
  const r = await startRelay(exe, port, { databaseUrl: dsn, args })
  cleanups.push(() => r.kill())
  return r
}

interface Client {
  ws: WorkspaceDoc
  sync: SyncHandle
  stop(): void
  /** Go offline (close the socket) but keep the document. */
  disconnect(): void
  /** Open a new sync on the same document. */
  reconnect(): void
}
function client(url: string, room: string): Client {
  const ws = openWorkspaceDoc(room, { createPersistence: () => null })
  const open = () => openSync(ws, { url, maxBackoffMs: 400, user: { name: 'e2e', color: 'blue' } })
  const self: Client = {
    ws,
    sync: open(),
    stop() {
      self.sync.destroy()
      void ws.destroy()
    },
    disconnect() {
      self.sync.destroy()
    },
    reconnect() {
      self.sync = open()
    },
  }
  cleanups.push(() => self.stop())
  return self
}
const synced = (c: Client) => c.sync.getState().status === 'synced'

const liveRows = async (ws: string) =>
  Number(
    (
      await sql<{ n: string }>(
        `select count(*)::text as n from doc_updates where workspace_id = $1 and compacted_at is null`,
        [ws],
      )
    )[0].n,
  )
const appendedBytes = async (ws: string) =>
  Number(
    (
      await sql<{ n: string }>(
        `select coalesce(sum(octet_length(delta_blob)), 0)::text as n from doc_updates where workspace_id = $1`,
        [ws],
      )
    )[0].n,
  )
const liveBytes = async (ws: string) =>
  Number(
    (
      await sql<{ n: string }>(
        `select (coalesce((select sum(octet_length(delta_blob)) from doc_updates where workspace_id = $1 and compacted_at is null), 0)
               + coalesce((select octet_length(state_blob) from doc_snapshots where workspace_id = $1), 0))::text as n`,
        [ws],
      )
    )[0].n,
  )

async function quiet(r: RelayProcess) {
  await waitFor(async () => (await r.health()).pending_updates === 0, 'relay saved everything')
}

/** A few KB of document, so "the whole state" is clearly bigger than one small edit. */
function bulk(c: Client) {
  c.ws.notes.insert(0, 'lorem ipsum dolor sit amet '.repeat(100))
  for (let i = 0; i < 6; i++) addTask(c.ws.tasks, { title: `task ${i}`, column: 'todo' })
}

describe.skipIf(!dsn)('compaction: real relay + real Postgres', () => {
  it('compacts after enough updates: the log shrinks and a restarted relay still serves the whole document', async () => {
    const ws = await newWorkspace()
    const first = await relay()
    const a = client(first.url, ws)
    await waitFor(() => synced(a), 'A synced')
    bulk(a)
    await waitFor(async () => (await first.health()).compactions >= 1, 'a compaction happened', 15_000)
    await quiet(first)

    const snap = await sql<{ last_update_id: string; octet_length: string }>(
      `select last_update_id::text, octet_length(state_blob)::text from doc_snapshots where workspace_id = $1`,
      [ws],
    )
    expect(snap).toHaveLength(1)
    expect(Number(snap[0].last_update_id)).toBeGreaterThan(0)
    // Retired rows are kept (soft delete), not removed.
    const retired = Number(
      (await sql<{ n: string }>(`select count(*)::text as n from doc_updates where workspace_id = $1 and compacted_at is not null`, [ws]))[0].n,
    )
    expect(retired).toBeGreaterThan(0)

    const expectedNote = a.ws.notes.toString()
    const expectedTasks = listTasks(a.ws.tasks).map((t) => t.title)
    a.stop()
    await waitFor(async () => (await first.health()).rooms === 0, 'room evicted once clean')
    await first.kill()

    const second = await relay()
    const b = client(second.url, ws) // brand new client: everything must come from snapshot + tail
    await waitFor(() => synced(b), 'B synced')
    await waitFor(() => b.ws.notes.toString() === expectedNote, 'B sees the note')
    expect(listTasks(b.ws.tasks).map((t) => t.title)).toEqual(expectedTasks)
  })

  it('bounds log growth across joins; without compaction the same workload grows it every cycle', async () => {
    const CYCLES = 6
    const workload = async (args: string[]) => {
      const ws = await newWorkspace()
      const r = await relay(args)
      const a = client(r.url, ws)
      await waitFor(() => synced(a), 'A synced')
      bulk(a)
      await quiet(r)
      if (args.length > 0) await waitFor(async () => (await r.health()).compactions >= 1, 'first compaction', 15_000)
      for (let i = 0; i < CYCLES; i++) {
        a.ws.notes.insert(0, `edit ${i} `)
        await quiet(r)
        const b = client(r.url, ws) // a joiner that ends up with the full document...
        await waitFor(() => synced(b) && b.ws.notes.length === a.ws.notes.length, `joiner ${i} caught up`)
        await quiet(r) // ...and pushes whatever the relay's Step1 asked for
        b.stop()
      }
      await new Promise((res) => setTimeout(res, 400)) // let a final compaction, if any, finish
      await quiet(r)
      const stateBytes = Y.encodeStateAsUpdate(a.ws.doc).length
      return { bytes: await liveBytes(ws), appended: await appendedBytes(ws), rows: await liveRows(ws), stateBytes, health: await r.health() }
    }

    const without = await workload([])
    const withC = await workload(COMPACTING)
    console.log('without compaction', without.bytes, 'bytes in', without.rows, 'live rows; with', withC.bytes, 'bytes in', withC.rows)

    // Without compaction every join re-uploads (roughly) the whole document as a new row.
    expect(without.bytes).toBeGreaterThan(without.stateBytes * (CYCLES / 2))
    // With it, the live data stays near one copy of the document, not one copy per join.
    expect(withC.bytes).toBeLessThan(withC.stateBytes * 2.5)
    expect(withC.bytes).toBeLessThan(without.bytes / 2)
    // Later compactions could tidy up after a relay that kept asking for whole documents, so also bound what
    // was EVER written (retired rows included): with the snapshot vector in Step1 each joiner uploads only
    // what the snapshot lacks, not its whole document.
    expect(withC.appended).toBeLessThan(withC.stateBytes * 3)
    expect(without.appended).toBeGreaterThan(without.stateBytes * (CYCLES / 2))
  })

  it('offline edits made across a compaction are merged when the client reconnects (the snapshot vector asks only for what is missing)', async () => {
    const ws = await newWorkspace()
    const r = await relay()
    const a = client(r.url, ws)
    const c = client(r.url, ws)
    await waitFor(() => synced(a) && synced(c), 'both synced')
    a.ws.notes.insert(0, 'shared start. ')
    await waitFor(() => c.ws.notes.toString() === 'shared start. ', 'C has the start')

    c.disconnect()
    c.ws.notes.insert(c.ws.notes.length, 'offline edit from C.')

    bulk(a) // enough updates to compact while C is away
    await waitFor(async () => (await r.health()).compactions >= 1, 'compaction while C was offline', 15_000)
    await quiet(r)

    c.reconnect()
    await waitFor(() => synced(c), 'C back')
    await waitFor(() => a.ws.notes.toString().includes('offline edit from C.'), 'A receives the offline edit')
    await waitFor(() => c.ws.notes.toString() === a.ws.notes.toString(), 'A and C converge')
    await quiet(r)

    a.stop()
    c.stop()
    await waitFor(async () => (await r.health()).rooms === 0, 'room evicted once clean')
    await r.kill()
    const fresh = await relay()
    const d = client(fresh.url, ws)
    await waitFor(() => d.ws.notes.toString().includes('offline edit from C.') && d.ws.notes.toString().includes('lorem ipsum'), 'D sees everything from the database')
  })

  it('refuses uploads it did not ask for, and has no upload route unless compaction is enabled', async () => {
    const ws = await newWorkspace()
    const on = await relay()
    const a = client(on.url, ws)
    await waitFor(() => synced(a), 'A synced')
    const body = new Uint8Array(16 + 1 + 1 + 3)
    body[16] = 1
    body[17] = 7
    body.set([1, 2, 3], 18)
    const post = (base: string) =>
      fetch(`${base}/api/workspaces/${ws}/snapshot`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body })
    expect((await post(on.httpUrl)).status).toBe(409) // a guessed token, no request outstanding
    expect((await on.health()).compactions).toBe(0)

    const off = await relay([])
    expect([404, 405]).toContain((await post(off.httpUrl)).status)
  })
})
