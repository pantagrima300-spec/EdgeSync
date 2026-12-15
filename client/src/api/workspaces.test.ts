import { describe, expect, it } from 'vitest'
import {
  apiBaseFromRelay,
  ApiError,
  createWorkspaceApi,
  loadCachedList,
  saveCachedList,
  SessionExpiredError,
  type WorkspaceInfo,
} from './workspaces.ts'

const json = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

interface Call { url: string; method: string; auth: string | null; body: string | null }

function harness(responses: Array<Response | Error>, tokens: { current: string | null }, refreshTo: string | null = 'fresh') {
  const calls: Call[] = []
  let refreshes = 0
  const fetchImpl = ((url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    calls.push({ url, method: init.method ?? 'GET', auth: headers.get('Authorization'), body: (init.body as string) ?? null })
    const next = responses.shift()
    if (!next) throw new Error('unexpected extra request')
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
  }) as typeof fetch
  const api = createWorkspaceApi({
    baseUrl: 'http://relay.test',
    getToken: () => tokens.current,
    refresh: () => {
      refreshes++
      if (refreshTo) tokens.current = refreshTo
      return Promise.resolve(refreshTo)
    },
    fetchImpl,
  })
  return { api, calls, refreshes: () => refreshes }
}

const WS = { id: '11111111-1111-4111-8111-111111111111', title: 'Team', role: 'editor' }

describe('apiBaseFromRelay', () => {
  it('maps the WebSocket URL to the HTTP base', () => {
    expect(apiBaseFromRelay('ws://127.0.0.1:8080/ws')).toBe('http://127.0.0.1:8080')
    expect(apiBaseFromRelay('wss://relay.example/ws/')).toBe('https://relay.example')
  })
})

describe('workspace REST client', () => {
  it('lists workspaces with the Bearer token and keeps only the fields the UI uses', async () => {
    const h = harness([json(200, { workspaces: [{ ...WS, created_at: '2026-01-01T00:00:00Z' }] })], { current: 'tok' })
    expect(await h.api.list()).toEqual([WS])
    expect(h.calls).toEqual([{ url: 'http://relay.test/api/workspaces', method: 'GET', auth: 'Bearer tok', body: null }])
  })

  it('creates a workspace with a JSON body', async () => {
    const h = harness([json(201, { ...WS, created_at: 'x' })], { current: 'tok' })
    expect(await h.api.create('Team')).toEqual(WS)
    expect(h.calls[0].method).toBe('POST')
    expect(JSON.parse(h.calls[0].body!)).toEqual({ title: 'Team' })
  })

  it('refreshes ONCE after a 401 and retries with the new token', async () => {
    const h = harness([json(401, 'no'), json(200, { workspaces: [] })], { current: 'stale' })
    expect(await h.api.list()).toEqual([])
    expect(h.refreshes()).toBe(1)
    expect(h.calls.map((c) => c.auth)).toEqual(['Bearer stale', 'Bearer fresh'])
  })

  it('gives up with SessionExpiredError when the retry is also 401 (no refresh loop)', async () => {
    const h = harness([json(401, 'no'), json(401, 'still no')], { current: 'stale' })
    await expect(h.api.list()).rejects.toBeInstanceOf(SessionExpiredError)
    expect(h.refreshes()).toBe(1)
    expect(h.calls).toHaveLength(2)
  })

  it('gives up when the refresh itself fails or returns nothing', async () => {
    const h = harness([json(401, 'no')], { current: 'stale' }, null)
    await expect(h.api.list()).rejects.toBeInstanceOf(SessionExpiredError)
    expect(h.calls).toHaveLength(1)
  })

  it('surfaces other statuses as ApiError with the relay\'s message, without refreshing', async () => {
    const h = harness([json(403, 'forbidden')], { current: 'tok' })
    const err = await h.api.list().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(403)
    expect((err as ApiError).message).toBe('forbidden')
    expect(h.refreshes()).toBe(0)
  })

  it('rejects malformed answers instead of passing junk to the UI', async () => {
    for (const body of [{ workspaces: [{ id: 1 }] }, { workspaces: [{ ...WS, role: 'admin' }] }, { nope: true }]) {
      const h = harness([json(200, body)], { current: 'tok' })
      await expect(h.api.list()).rejects.toBeInstanceOf(ApiError)
    }
  })

  it('lets network errors through unchanged (the picker falls back to its cache)', async () => {
    const h = harness([new TypeError('Failed to fetch')], { current: 'tok' })
    await expect(h.api.list()).rejects.toBeInstanceOf(TypeError)
  })
})

describe('offline list cache', () => {
  const memory = (): Storage => {
    const m = new Map<string, string>()
    return {
      getItem: (k) => m.get(k) ?? null,
      setItem: (k, v) => void m.set(k, v),
      removeItem: (k) => void m.delete(k),
      clear: () => m.clear(),
      key: () => null,
      get length() { return m.size },
    }
  }
  const list: WorkspaceInfo[] = [{ id: WS.id, title: WS.title, role: 'viewer' }]

  it('round-trips per user and never mixes users', () => {
    const s = memory()
    saveCachedList(list, 'alice', s)
    expect(loadCachedList('alice', s)).toEqual(list)
    expect(loadCachedList('bob', s)).toEqual([])
  })

  it('treats corrupt or foreign data as an empty cache', () => {
    const s = memory()
    s.setItem('edgesync.workspaces.alice', '{not json')
    expect(loadCachedList('alice', s)).toEqual([])
    s.setItem('edgesync.workspaces.alice', JSON.stringify([{ id: 5 }]))
    expect(loadCachedList('alice', s)).toEqual([])
  })

  it('does not throw when storage is full', () => {
    const s = memory()
    s.setItem = () => { throw new Error('quota') }
    expect(() => saveCachedList(list, 'alice', s)).not.toThrow()
  })
})
