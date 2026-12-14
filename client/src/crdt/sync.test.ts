import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openWorkspaceDoc, type PersistenceAdapter, type WorkspaceDoc } from './doc.ts'
import { openSync, type SyncHandle, type SyncOptions, type SyncStatus } from './sync.ts'
import { startFakeRelay, type FakeRelay } from '../test/fakeRelay.ts'

async function waitFor(check: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

let relay: FakeRelay
const cleanups: Array<() => void | Promise<void>> = []
let counter = 0
const uniqueRoom = () => `sync-room-${++counter}-${Math.random().toString(36).slice(2, 8)}`

beforeEach(async () => {
  relay = await startFakeRelay()
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await relay.stop()
})

/** One "browser tab": a workspace doc plus its sync. */
function client(room: string, opts: SyncOptions = {}, handle?: WorkspaceDoc) {
  const ws = handle ?? openWorkspaceDoc(room)
  const sync: SyncHandle = openSync(ws, {
    url: relay.url,
    maxBackoffMs: 250,
    user: { name: 'tester', color: 'red' },
    ...opts,
  })
  cleanups.push(() => sync.destroy(), () => ws.destroy())
  return { ws, sync }
}
const status = (c: { sync: SyncHandle }): SyncStatus => c.sync.getState().status

describe('openSync', () => {
  it('does not open a socket until local hydration has finished', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const adapter: PersistenceAdapter = {
      ready: gate,
      origin: 'gate',
      readPersistedUpdates: () => Promise.resolve([]),
      destroy: () => Promise.resolve(),
    }
    const room = uniqueRoom()
    const ws = openWorkspaceDoc(room, { createPersistence: () => adapter })
    const c = client(room, {}, ws)

    await new Promise((r) => setTimeout(r, 200))
    expect(relay.accepted()).toBe(0)
    expect(status(c)).toBe('idle')

    release()
    await waitFor(() => relay.accepted() === 1, 'socket after hydration')
  })

  it('propagates edits between two clients through the relay (and only through it)', async () => {
    const room = uniqueRoom()
    const a = client(room)
    const b = client(room)
    await waitFor(() => status(a) === 'synced' && status(b) === 'synced', 'both synced')

    a.ws.notes.insert(0, 'hello from A')
    await waitFor(() => b.ws.notes.toString() === 'hello from A', 'B sees A edit')
    b.ws.notes.insert(b.ws.notes.length, '!')
    await waitFor(() => a.ws.notes.toString() === 'hello from A!', 'A sees B edit')
    expect(relay.doc(room).getText('notes').toString()).toBe('hello from A!')
  })

  it('pushes edits made while disconnected once the relay is reachable again', async () => {
    const room = uniqueRoom()
    const a = client(room)
    const b = client(room)
    await waitFor(() => status(a) === 'synced' && status(b) === 'synced', 'both synced')

    relay.refuseNew = true
    relay.dropAll()
    await waitFor(() => status(a) !== 'synced', 'A notices the drop')
    expect(['connecting', 'disconnected']).toContain(status(a))

    a.ws.notes.insert(0, 'written offline')
    await new Promise((r) => setTimeout(r, 150))
    expect(b.ws.notes.toString()).toBe('')

    relay.refuseNew = false
    await waitFor(() => b.ws.notes.toString() === 'written offline', 'offline edit reaches B')
    await waitFor(() => status(a) === 'synced', 'A synced again')
  })

  it('reports "synced" only after the relay answers, and flags a relay that never does', async () => {
    relay.mute = true
    const a = client(uniqueRoom(), { syncStallMs: 120 })
    await waitFor(() => status(a) === 'connected', 'socket open')
    expect(a.sync.getState().detail).toBeUndefined()
    await waitFor(() => a.sync.getState().detail !== undefined, 'stall detail')
    expect(status(a)).toBe('connected') // never "synced" without SyncStep2
  })

  it('counts other clients as peers', async () => {
    const room = uniqueRoom()
    const a = client(room)
    const b = client(room)
    await waitFor(() => a.sync.getState().peers === 1 && b.sync.getState().peers === 1, 'peers seen')
  })

  it('destroy closes the socket, is idempotent, and ends in "disabled"', async () => {
    const a = client(uniqueRoom())
    await waitFor(() => status(a) === 'synced', 'synced')
    a.sync.destroy()
    a.sync.destroy()
    expect(status(a)).toBe('disabled')
    await waitFor(() => relay.connections() === 0, 'server sees socket closed')
    const accepted = relay.accepted()
    await new Promise((r) => setTimeout(r, 400)) // would reconnect by now if it were still alive
    expect(relay.accepted()).toBe(accepted)
  })

  it('url: null disables sync without opening anything', async () => {
    const a = client(uniqueRoom(), { url: null })
    await new Promise((r) => setTimeout(r, 100))
    expect(status(a)).toBe('disabled')
    expect(relay.accepted()).toBe(0)
  })

  it('keeps local editing working when the relay is down', async () => {
    const dead = await startFakeRelay()
    const url = dead.url
    await dead.stop()
    const a = client(uniqueRoom(), { url })
    await a.ws.whenHydrated
    a.ws.notes.insert(0, 'still works')
    expect(a.ws.notes.toString()).toBe('still works')
    await waitFor(() => ['connecting', 'disconnected'].includes(status(a)), 'retrying')
  })
})

describe('size limit', () => {
  it('does not connect at all when the whole state cannot fit in one frame', async () => {
    const room = uniqueRoom()
    const ws = openWorkspaceDoc(room)
    await ws.whenHydrated
    ws.notes.insert(0, 'x'.repeat(3000))
    const c = client(room, { maxFrameBytes: 1000 }, ws)
    await waitFor(() => status(c) === 'blocked', 'blocked')
    expect(c.sync.getState().detail).toMatch(/too large to sync/)
    await new Promise((r) => setTimeout(r, 300))
    expect(relay.accepted()).toBe(0)
    expect(ws.notes.toString()).toHaveLength(3000) // local data untouched
  })

  it('a refusal for size (close 1009) is terminal: no reconnect loop', async () => {
    relay.setMaxFrame(4000) // the relay is stricter than the client believes (client limit 1 MiB)
    const a = client(uniqueRoom())
    await waitFor(() => status(a) === 'synced', 'synced')
    expect(relay.accepted()).toBe(1)

    a.ws.notes.insert(0, 'y'.repeat(20_000)) // one live update over the relay's limit
    await waitFor(() => status(a) === 'blocked', 'blocked after 1009')
    expect(a.sync.getState().detail).toMatch(/too large to sync/)
    await new Promise((r) => setTimeout(r, 800)) // several backoff periods
    expect(relay.accepted()).toBe(1)
    expect(status(a)).toBe('blocked')
  })

  it('retry() leaves the blocked state and syncs once the relay accepts the size', async () => {
    relay.setMaxFrame(4000)
    const room = uniqueRoom()
    const a = client(room)
    const b = client(room)
    await waitFor(() => status(a) === 'synced' && status(b) === 'synced', 'both synced')
    a.ws.notes.insert(0, 'z'.repeat(20_000))
    await waitFor(() => status(a) === 'blocked', 'blocked')
    expect(b.ws.notes.length).toBe(0)

    relay.setMaxFrame(1 << 20)
    a.sync.retry()
    await waitFor(() => status(a) === 'synced', 'synced again')
    await waitFor(() => b.ws.notes.length === 20_000, 'B receives the data')
  })

  it('retry() stays blocked if the state still does not fit', async () => {
    const room = uniqueRoom()
    const ws = openWorkspaceDoc(room)
    await ws.whenHydrated
    ws.notes.insert(0, 'x'.repeat(3000))
    const c = client(room, { maxFrameBytes: 1000 }, ws)
    await waitFor(() => status(c) === 'blocked', 'blocked')
    c.sync.retry()
    expect(status(c)).toBe('blocked')
    expect(relay.accepted()).toBe(0)
  })

  it('reports the size ratio so the UI can warn before the limit', async () => {
    const room = uniqueRoom()
    const ws = openWorkspaceDoc(room)
    await ws.whenHydrated
    const c = client(room, { maxFrameBytes: 10_000 }, ws)
    await waitFor(() => status(c) === 'synced', 'synced')
    expect(c.sync.getState().sizeRatio).toBeLessThan(0.1)
    ws.notes.insert(0, 'w'.repeat(8000))
    await waitFor(() => c.sync.getState().sizeRatio >= 0.75, 'ratio >= 0.75', 3000)
    expect(status(c)).toBe('synced') // a warning, not a block
  })
})
