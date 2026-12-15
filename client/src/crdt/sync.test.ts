import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openWorkspaceDoc, type PersistenceAdapter, type WorkspaceDoc } from './doc.ts'
import * as Y from 'yjs'
import { openSync, snapshotUrlFor, type SyncHandle, type SyncOptions, type SyncStatus } from './sync.ts'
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

describe('compaction (answering a snapshot request from the relay)', () => {
  const token = new Uint8Array(16).map((_, i) => i + 1)

  /** Splits an upload body: token | varuint(len) | vector | state. */
  function parseBody(body: Uint8Array) {
    let pos = 16
    let len = 0
    let shift = 0
    for (;;) {
      const b = body[pos++]
      len |= (b & 127) << shift
      if (b < 128) break
      shift += 7
    }
    return { token: body.slice(0, 16), vector: body.slice(pos, pos + len), state: body.slice(pos + len) }
  }

  function recorder(behaviour: () => Promise<Response> = () => Promise.resolve(new Response('{}'))) {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = ((url: string, init: RequestInit) => {
      calls.push({ url, init })
      return behaviour()
    }) as typeof fetch
    return { calls, fetchImpl }
  }

  async function syncedClient(opts: SyncOptions) {
    const room = uniqueRoom()
    const c = client(room, opts)
    await waitFor(() => status(c) === 'synced', 'client synced')
    return { room, ...c }
  }

  it('uploads token, state vector and full state, taken from the live document', async () => {
    const rec = recorder()
    const { room, ws } = await syncedClient({ fetchImpl: rec.fetchImpl })
    ws.doc.getMap('m').set('k', 'v')

    relay.sendBarrier(room, token)
    await waitFor(() => rec.calls.length === 1, 'an upload')

    const call = rec.calls[0]
    expect(call.url).toBe(`${relay.url.replace('ws:', 'http:')}/api/workspaces/${room}/snapshot`)
    expect(call.init.method).toBe('POST')
    expect((call.init.headers as Record<string, string>)['Content-Type']).toBe('text/plain')
    const sent = parseBody(call.init.body as Uint8Array)
    expect(Array.from(sent.token)).toEqual(Array.from(token))
    expect(Array.from(sent.vector)).toEqual(Array.from(Y.encodeStateVector(ws.doc)))
    const fresh = new Y.Doc()
    Y.applyUpdate(fresh, sent.state)
    expect(fresh.getMap('m').get('k')).toBe('v') // the snapshot really contains the document
    // ...and the vector describes exactly that snapshot.
    expect(Array.from(Y.encodeStateVector(fresh))).toEqual(Array.from(sent.vector))
  })

  it('answers one request at a time and again after the upload finished', async () => {
    let finish!: () => void
    const rec = recorder(() => new Promise<Response>((resolve) => (finish = () => resolve(new Response('{}')))))
    const { room } = await syncedClient({ fetchImpl: rec.fetchImpl })

    relay.sendBarrier(room, token)
    await waitFor(() => rec.calls.length === 1, 'first upload')
    relay.sendBarrier(room, token)
    await new Promise((r) => setTimeout(r, 150))
    expect(rec.calls.length).toBe(1) // still in flight: the second request is ignored

    finish()
    await new Promise((r) => setTimeout(r, 50))
    relay.sendBarrier(room, token)
    await waitFor(() => rec.calls.length === 2, 'second upload after the first finished')
  })

  it('survives a failing upload and keeps syncing', async () => {
    const rec = recorder(() => Promise.reject(new TypeError('network down')))
    const { room, ws } = await syncedClient({ fetchImpl: rec.fetchImpl })
    relay.sendBarrier(room, token)
    await waitFor(() => rec.calls.length === 1, 'an attempt')
    await new Promise((r) => setTimeout(r, 50))

    ws.doc.getMap('m').set('after', 1)
    await waitFor(() => relay.doc(room).getMap('m').get('after') === 1, 'edit reaches the relay')
    relay.sendBarrier(room, token)
    await waitFor(() => rec.calls.length === 2, 'a retry on the next request')
  })

  it('ignores a request whose token is not 16 bytes, and everything when compaction is off', async () => {
    const rec = recorder()
    const a = await syncedClient({ fetchImpl: rec.fetchImpl })
    relay.sendBarrier(a.room, new Uint8Array(5))
    const off = recorder()
    const b = await syncedClient({ fetchImpl: off.fetchImpl, compaction: false })
    relay.sendBarrier(b.room, token)
    await new Promise((r) => setTimeout(r, 200))
    expect(rec.calls.length).toBe(0)
    expect(off.calls.length).toBe(0)
  })

  it('derives the upload URL from the relay URL', () => {
    expect(snapshotUrlFor('ws://127.0.0.1:8080/ws', 'abc')).toBe('http://127.0.0.1:8080/api/workspaces/abc/snapshot')
    expect(snapshotUrlFor('wss://relay.example/edge/ws/', 'a b')).toBe('https://relay.example/edge/api/workspaces/a%20b/snapshot')
  })
})

describe('access tokens', () => {
  const tokenOf = (url: string) => new URLSearchParams(url.split('?')[1] ?? '').get('token')

  it('sends the token as a query parameter and sends none when no token is configured', async () => {
    const withToken = client(uniqueRoom(), { token: 'tok-1' })
    await waitFor(() => status(withToken) === 'synced', 'synced with a token')
    expect(tokenOf(relay.urls[0])).toBe('tok-1')

    const before = relay.urls.length
    const plain = client(uniqueRoom())
    await waitFor(() => status(plain) === 'synced', 'synced without a token')
    expect(relay.urls[before]).not.toContain('token=')
  })

  it('uses a replaced token on the next reconnect', async () => {
    const c = client(uniqueRoom(), { token: 'old' })
    await waitFor(() => status(c) === 'synced', 'synced')
    c.sync.setToken('fresh')
    relay.dropAll()
    await waitFor(() => relay.urls.length >= 2, 'a reconnect')
    expect(tokenOf(relay.urls[relay.urls.length - 1])).toBe('fresh')
  })

  it('treats close 4401 (token expired) as terminal: blocked with a sign-in message, then resumes after setToken + retry', async () => {
    const c = client(uniqueRoom(), { token: 'expiring' })
    await waitFor(() => status(c) === 'synced', 'synced')
    const accepted = relay.accepted()

    relay.closeAll(4401, 'token expired')
    await waitFor(() => status(c) === 'blocked', 'blocked after 4401')
    expect(c.sync.getState().detail).toMatch(/sign-in expired/i)
    await new Promise((r) => setTimeout(r, 700)) // longer than the test backoff: it must not reconnect by itself
    expect(relay.accepted()).toBe(accepted)

    c.sync.setToken('renewed')
    c.sync.retry()
    await waitFor(() => status(c) === 'synced', 'synced again')
    expect(tokenOf(relay.urls[relay.urls.length - 1])).toBe('renewed')
  })

  it('treats close 4403 (access removed) as terminal, says so, tells the app once, and never reconnects by itself', async () => {
    const changes: string[] = []
    const c = client(uniqueRoom(), { token: 't', onAccessChange: (x) => changes.push(x) })
    await waitFor(() => status(c) === 'synced', 'synced')
    const accepted = relay.accepted()

    relay.closeAll(4403, 'access removed')
    await waitFor(() => status(c) === 'blocked', 'blocked after 4403')
    expect(c.sync.getState().detail).toMatch(/access .* was removed/i)
    expect(changes).toEqual(['removed'])
    await new Promise((r) => setTimeout(r, 700)) // longer than the test backoff
    expect(relay.accepted()).toBe(accepted)
  })

  it('treats close 4402 (role changed) as terminal and hands the decision to the app', async () => {
    const changes: string[] = []
    const c = client(uniqueRoom(), { token: 't', onAccessChange: (x) => changes.push(x) })
    await waitFor(() => status(c) === 'synced', 'synced')
    const accepted = relay.accepted()

    relay.closeAll(4402, 'role changed')
    await waitFor(() => status(c) === 'blocked', 'blocked after 4402')
    expect(changes).toEqual(['role-changed'])
    await new Promise((r) => setTimeout(r, 700))
    expect(relay.accepted()).toBe(accepted) // the app, not the socket, decides to reconnect
  })

  it('does not call onAccessChange for ordinary closes or after destroy', async () => {
    const changes: string[] = []
    const c = client(uniqueRoom(), { token: 't', onAccessChange: (x) => changes.push(x) })
    await waitFor(() => status(c) === 'synced', 'synced')
    relay.dropAll()
    await waitFor(() => relay.urls.length >= 2, 'a reconnect')
    c.sync.destroy()
    expect(changes).toEqual([])
  })

  it('puts the current token on snapshot uploads as a Bearer header', async () => {
    const calls: Array<{ headers: Record<string, string> }> = []
    const fetchImpl = ((_url: string, init: RequestInit) => {
      calls.push({ headers: init.headers as Record<string, string> })
      return Promise.resolve(new Response('{}'))
    }) as typeof fetch
    const room = uniqueRoom()
    const c = client(room, { token: 'first', fetchImpl })
    await waitFor(() => status(c) === 'synced', 'synced')
    c.sync.setToken('second')
    relay.sendBarrier(room, new Uint8Array(16).fill(7))
    await waitFor(() => calls.length === 1, 'an upload')
    expect(calls[0].headers.Authorization).toBe('Bearer second')

    const none = client(uniqueRoom(), { fetchImpl })
    await waitFor(() => status(none) === 'synced', 'synced')
    relay.sendBarrier(none.ws.workspaceId, new Uint8Array(16).fill(7))
    await waitFor(() => calls.length === 2, 'an unauthenticated upload')
    expect(calls[1].headers.Authorization).toBeUndefined()
  })
})

describe('token refresh (M4e)', () => {
  const tokenOf = (url: string) => new URLSearchParams(url.split('?')[1] ?? '').get('token')

  it('reconnects at once with the fresh token when the old socket is ended at its expiry', async () => {
    const c = client(uniqueRoom(), { token: 'old' })
    await waitFor(() => status(c) === 'synced', 'synced')
    const before = relay.accepted()

    c.sync.setToken('fresh') // the app refreshed early; the open socket still carries the old token
    expect(relay.accepted()).toBe(before) // setToken alone does not interrupt a healthy connection
    relay.closeAll(4401, 'token expired') // the relay ends the socket at the OLD token's exp

    await waitFor(() => relay.accepted() === before + 1, 'an automatic reconnect')
    await waitFor(() => status(c) === 'synced', 'synced again')
    expect(tokenOf(relay.urls[relay.urls.length - 1])).toBe('fresh')
  })

  it('stays blocked after 4401 when no newer token exists, and a later setToken alone resumes (no retry needed)', async () => {
    const c = client(uniqueRoom(), { token: 'only' })
    await waitFor(() => status(c) === 'synced', 'synced')
    const before = relay.accepted()

    relay.closeAll(4401, 'token expired')
    await waitFor(() => status(c) === 'blocked', 'blocked')
    await new Promise((r) => setTimeout(r, 600))
    expect(relay.accepted()).toBe(before)

    c.sync.setToken('renewed')
    await waitFor(() => status(c) === 'synced', 'resumed by setToken alone')
    expect(tokenOf(relay.urls[relay.urls.length - 1])).toBe('renewed')
  })

  it('does not let a token refresh override a size block', async () => {
    const c = client(uniqueRoom(), { token: 't', maxFrameBytes: 64 })
    await waitFor(() => status(c) === 'synced', 'synced while tiny')
    c.ws.tasks.doc!.transact(() => c.ws.notes.insert(0, 'x'.repeat(500)))
    relay.closeAll(4401, 'token expired')
    await waitFor(() => status(c) === 'blocked', 'blocked')
    c.sync.setToken('fresh')
    await new Promise((r) => setTimeout(r, 300))
    expect(status(c)).toBe('blocked')
    expect(c.sync.getState().detail).toMatch(/too large/i)
  })
})
