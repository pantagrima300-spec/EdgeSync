// End-to-end: real Go relay binary + real y-websocket clients (via crdt/sync.ts).
// These answer the questions the unit tests could not: does a stock client work with the
// strict Go parser, does the relay's join preamble make offline edits flow, and what happens
// on crash, eviction and isolation boundaries.
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { openWorkspaceDoc, type WorkspaceDoc } from '../crdt/doc.ts'
import { openSync, type SyncHandle } from '../crdt/sync.ts'
import { addTask, listTasks } from '../crdt/tasks.ts'
import {
  buildRelay,
  startProxy,
  startRelay,
  waitFor,
  type Proxy,
  type RelayProcess,
} from './harness.ts'

let exe: string
beforeAll(() => {
  exe = buildRelay()
})

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function relay(port?: number): Promise<RelayProcess> {
  const r = await startRelay(exe, port)
  cleanups.push(() => r.kill())
  return r
}
async function proxyTo(r: RelayProcess): Promise<Proxy> {
  const p = await startProxy(r.port)
  cleanups.push(() => p.close())
  return p
}

interface Client {
  ws: WorkspaceDoc
  sync: SyncHandle
  stop(): void
}
let n = 0
/** One simulated tab. No persistence, so clients in one process never share storage. */
function client(url: string, room: string): Client {
  const ws = openWorkspaceDoc(room, { createPersistence: () => null })
  const sync = openSync(ws, { url, maxBackoffMs: 400, user: { name: `c${++n}`, color: 'blue' } })
  const stop = () => {
    sync.destroy()
    void ws.destroy()
  }
  cleanups.push(stop)
  return { ws, sync, stop }
}

const synced = (c: Client) => c.sync.getState().status === 'synced'
const sameState = (a: Client, b: Client) =>
  Buffer.from(Y.encodeStateVector(a.ws.doc)).equals(Buffer.from(Y.encodeStateVector(b.ws.doc)))
const snapshotOf = (c: Client) => ({
  notes: c.ws.notes.toString(),
  tasks: listTasks(c.ws.tasks).map((t) => `${t.id}:${t.title}:${t.column}`).sort(),
})

/** The strict Go relay kicked nobody and refused no join. */
async function expectCleanRelay(r: RelayProcess) {
  const h = await r.health()
  expect(h.kicks, `kicks; relay log:\n${r.logs()}`).toBe(0)
  expect(h.rejected, `rejected; relay log:\n${r.logs()}`).toBe(0)
}

describe('real relay + real y-websocket clients', () => {
  it('three clients editing concurrently converge to the same state', async () => {
    const r = await relay()
    const clients = [1, 2, 3].map(() => client(r.url, 'conv'))
    await waitFor(() => clients.every(synced), 'all synced')

    // Interleaved edits from all three, without waiting for each other.
    for (let i = 0; i < 15; i++) {
      clients.forEach((c, idx) => {
        c.ws.notes.insert(0, `[${idx}:${i}]`)
        if (i % 5 === 0) addTask(c.ws.tasks, { title: `task ${idx}-${i}`, column: 'todo' })
      })
      await new Promise((res) => setTimeout(res, 5))
    }

    await waitFor(() => sameState(clients[0], clients[1]) && sameState(clients[1], clients[2]), 'converged')
    const [a, b, c] = clients.map(snapshotOf)
    expect(b).toEqual(a)
    expect(c).toEqual(a)
    expect(a.tasks).toHaveLength(9)
    expect(a.notes.length).toBeGreaterThan(0)
    await expectCleanRelay(r)
  })

  it('offline edits on both sides merge after the network returns (relay Step1 triggers the push)', async () => {
    const r = await relay()
    const proxy = await proxyTo(r)
    const a = client(proxy.url, 'offline')
    const b = client(r.url, 'offline')
    await waitFor(() => synced(a) && synced(b), 'both synced')
    a.ws.notes.insert(0, 'base ')
    await waitFor(() => b.ws.notes.toString() === 'base ', 'base reaches B')

    proxy.sever()
    await waitFor(() => !synced(a), 'A notices the outage')
    a.ws.notes.insert(a.ws.notes.length, 'A-offline ')
    addTask(a.ws.tasks, { title: 'from A offline', column: 'todo' })
    b.ws.notes.insert(0, 'B-online ')
    await waitFor(() => b.ws.notes.toString() === 'B-online base ', 'B local edit applied')
    await new Promise((res) => setTimeout(res, 300))
    expect(a.ws.notes.toString()).toBe('base A-offline ') // nothing leaked through the severed proxy

    proxy.restore()
    await waitFor(() => synced(a) && sameState(a, b), 'merged after restore', 15_000)
    expect(snapshotOf(a)).toEqual(snapshotOf(b))
    expect(snapshotOf(a).tasks).toHaveLength(1)
    expect(a.ws.notes.toString()).toContain('A-offline')
    expect(a.ws.notes.toString()).toContain('B-online')
    await expectCleanRelay(r)
  })

  it('a relay crash loses its memory, but connected clients repair it on restart', async () => {
    const first = await relay()
    const port = first.port
    const a = client(first.url, 'crash')
    const b = client(first.url, 'crash')
    await waitFor(() => synced(a) && synced(b), 'both synced')
    a.ws.notes.insert(0, 'before crash. ')
    await waitFor(() => b.ws.notes.toString() === 'before crash. ', 'B has it')

    await first.kill()
    await waitFor(() => !synced(a) && !synced(b), 'clients notice the crash')
    a.ws.notes.insert(a.ws.notes.length, 'A during outage. ')
    b.ws.notes.insert(0, 'B during outage. ')

    const second = await relay(port) // brand-new process: empty in-memory log
    await waitFor(() => synced(a) && synced(b) && sameState(a, b), 'repaired after restart', 20_000)
    expect(snapshotOf(a)).toEqual(snapshotOf(b))

    // A fresh client now receives everything, because the others re-pushed their state.
    const late = client(second.url, 'crash')
    await waitFor(() => synced(late) && sameState(late, a), 'late joiner has full state')
    expect(late.ws.notes.toString()).toContain('before crash. ')
    expect(late.ws.notes.toString()).toContain('A during outage. ')
    await expectCleanRelay(second)
  })

  it('an empty room is evicted: its history is gone until a client with it reconnects (M3 limit)', async () => {
    const r = await relay()
    const a = client(r.url, 'evict')
    await waitFor(() => synced(a), 'synced')
    a.ws.notes.insert(0, 'only A ever had this')
    await waitFor(async () => (await r.health()).frames_in >= 2, 'relay received the edit')
    a.stop()
    await waitFor(async () => (await r.health()).rooms === 0, 'room evicted')

    const b = client(r.url, 'evict')
    await waitFor(() => synced(b), 'B synced')
    await new Promise((res) => setTimeout(res, 300))
    expect(b.ws.notes.toString()).toBe('') // nothing persisted server-side yet: M4 changes this
  })

  it('a late joiner receives the full history while another client stays connected', async () => {
    const r = await relay()
    const a = client(r.url, 'late')
    await waitFor(() => synced(a), 'A synced')
    a.ws.notes.insert(0, 'history line one. ')
    addTask(a.ws.tasks, { title: 'one', column: 'todo' })
    addTask(a.ws.tasks, { title: 'two', column: 'done' })
    a.ws.notes.insert(a.ws.notes.length, 'history line two.')
    await new Promise((res) => setTimeout(res, 100))

    const b = client(r.url, 'late')
    await waitFor(() => synced(b) && sameState(a, b), 'B caught up')
    expect(snapshotOf(b)).toEqual(snapshotOf(a))
    expect(snapshotOf(b).tasks).toHaveLength(2)
    await expectCleanRelay(r)
  })

  it('workspaces are isolated, and an invalid workspace id is refused before any upgrade', async () => {
    const r = await relay()
    const a1 = client(r.url, 'iso-1')
    const b1 = client(r.url, 'iso-1')
    const a2 = client(r.url, 'iso-2')
    await waitFor(() => synced(a1) && synced(b1) && synced(a2), 'all synced')
    expect((await r.health()).rooms).toBe(2)

    a1.ws.notes.insert(0, 'secret of room 1')
    a2.ws.notes.insert(0, 'secret of room 2')
    await waitFor(() => b1.ws.notes.toString() === 'secret of room 1', 'room 1 propagates')
    await new Promise((res) => setTimeout(res, 300))
    expect(a2.ws.notes.toString()).toBe('secret of room 2')
    expect(b1.ws.notes.toString()).not.toContain('room 2')

    const res = await fetch(`${r.httpUrl}/ws/bad%20id`)
    expect(res.status).toBe(400)
    await expectCleanRelay(r)
  })

  it('presence: each client sees the other through the relay awareness cache', async () => {
    const r = await relay()
    const a = client(r.url, 'presence')
    await waitFor(() => synced(a), 'A synced')
    const b = client(r.url, 'presence') // joins second: must be served A's cached awareness
    await waitFor(
      () => a.sync.getState().peers === 1 && b.sync.getState().peers === 1,
      'peers seen on both sides',
    )
    await expectCleanRelay(r)
  })
  it('size limit: 500 KB edits flow; an oversize edit blocks that client cleanly, without a reconnect loop', async () => {
    const r = await relay() // default MaxFrameBytes = 1 MiB
    const a = client(r.url, 'big')
    const b = client(r.url, 'big')
    await waitFor(() => synced(a) && synced(b), 'both synced')

    a.ws.notes.insert(0, 'x'.repeat(500_000))
    await waitFor(() => b.ws.notes.length === 500_000, '500 KB reaches B')

    // One live update over the relay's 1 MiB frame limit: the relay closes A with 1009.
    // Before the fix A reconnected forever (each reconnect resent the oversize state).
    let connectAttempts = 0
    a.sync.subscribe(() => {
      if (a.sync.getState().status === 'connecting') connectAttempts++
    })
    a.ws.notes.insert(0, 'y'.repeat(1_300_000))
    await waitFor(() => a.sync.getState().status === 'blocked', 'A blocked')
    expect(a.sync.getState().detail).toMatch(/too large to sync/)
    await new Promise((res) => setTimeout(res, 2000)) // several backoff periods
    expect(a.sync.getState().status).toBe('blocked')
    expect(connectAttempts).toBe(0)
    expect(b.ws.notes.length).toBe(500_000) // the oversize data never reached B
    expect(a.ws.notes.length).toBe(1_800_000) // and A's local data is intact
    expect((await r.health()).peers).toBe(1) // only B is still connected
  })

  it('a workspace already over the limit never opens a socket', async () => {
    const r = await relay()
    const room = 'preexisting-big'
    const ws = openWorkspaceDoc(room, { createPersistence: () => null })
    await ws.whenHydrated
    ws.notes.insert(0, 'q'.repeat(1_200_000))
    const sync = openSync(ws, { url: r.url, maxBackoffMs: 400 })
    cleanups.push(() => sync.destroy(), () => void ws.destroy())
    await waitFor(() => sync.getState().status === 'blocked', 'blocked before connecting')
    await new Promise((res) => setTimeout(res, 500))
    // A peer that connected and was dropped would already be evicted from /healthz, so look at
    // the relay's own log: it must never have seen a connection.
    expect(r.logs()).not.toContain('peer connected')
    expect((await r.health()).peers).toBe(0)
  })
})
