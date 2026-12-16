import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { renderServiceWorker, shellFiles } from './render-sw.ts'

// These tests run the real worker source inside a fake worker scope (fake caches, fake fetch) and drive its event handlers.
const template = readFileSync(resolve(process.cwd(), 'src/pwa/sw.template.js'), 'utf8')
const FILES = ['/assets/index-abc.js', '/assets/index-abc.css', '/favicon.svg', '/icons/icon-192.png', '/index.html', '/manifest.webmanifest']

type Handler = (event: any) => void
function boot(opts: { buildId?: string; origin?: string; existingCaches?: Record<string, Map<string, string>>; online?: boolean; vary?: boolean } = {}) {
  const origin = opts.origin ?? 'https://app.test'
  const handlers: Record<string, Handler> = {}
  const stores = new Map<string, Map<string, string>>(Object.entries(opts.existingCaches ?? {}))
  const network: string[] = []
  let online = opts.online ?? true
  const vary = opts.vary ?? false
  const key = (r: Request | string) => new URL(typeof r === 'string' ? r : r.url, origin).pathname
  const cacheApi = {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map())
      const m = stores.get(name)!
      return {
        addAll: async (reqs: Array<Request | string>) => {
          for (const r of reqs) m.set(key(r), 'shell:' + key(r))
        },
        put: async (r: Request, res: Response) => void m.set(key(r), await res.text()),
      }
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (r: Request | string, o?: { ignoreVary?: boolean }) => {
      // like the real Cache API, a response that says `Vary: Origin` only matches a request with the same Origin header
      if (vary && !o?.ignoreVary) return undefined
      for (const m of stores.values()) if (m.has(key(r))) return new Response(m.get(key(r)))
      return undefined
    },
  }
  const clients = { claim: vi.fn(async () => {}) }
  const skipWaiting = vi.fn()
  const fetchFn = vi.fn(async (r: Request | string) => {
    network.push(key(r))
    if (!online) throw new TypeError('offline')
    return new Response('net:' + key(r))
  })
  // a real worker resolves relative URLs against its own location; Node's Request does not
  const RelativeRequest = class extends Request {
    constructor(u: string | Request, init?: RequestInit) {
      super(typeof u === 'string' ? new URL(u, origin).href : u, init)
    }
  }
  const self = { addEventListener: (t: string, h: Handler) => (handlers[t] = h), location: new URL(origin), clients, skipWaiting }
  const src = renderServiceWorker(template, opts.buildId ?? 'b1', FILES)
  new Function('self', 'caches', 'fetch', 'Request', 'URL', src)(self, cacheApi, fetchFn, RelativeRequest, URL)

  const waits: Promise<unknown>[] = []
  const lifecycle = async (type: string) => {
    handlers[type]!({ waitUntil: (p: Promise<unknown>) => waits.push(p) })
    await Promise.all(waits)
  }
  /** Returns the response body the worker produced, or null when it declined to handle the request. */
  const request = async (path: string, init: { method?: string; mode?: string; origin?: string } = {}) => {
    const req = new Request((init.origin ?? origin) + path, { method: init.method ?? 'GET' })
    Object.defineProperty(req, 'mode', { value: init.mode ?? 'no-cors' })
    let handled: Promise<Response> | null = null
    handlers.fetch!({ request: req, respondWith: (p: Promise<Response>) => (handled = Promise.resolve(p)) })
    if (!handled) return null
    try {
      return await (await (handled as Promise<Response>)).text()
    } catch {
      return 'ERROR'
    }
  }
  return { lifecycle, request, stores, network, clients, skipWaiting, handlers, goOffline: () => (online = false) }
}

describe('service worker template rendering', () => {
  it('fills both placeholders and refuses a template without them', () => {
    const out = renderServiceWorker("const BUILD_ID = '__BUILD_ID__'\nconst PRECACHE = '__PRECACHE__'", 'x1', ['/a'])
    expect(out).toBe('const BUILD_ID = "x1"\nconst PRECACHE = ["/a"]')
    expect(() => renderServiceWorker('nothing here', 'x', [])).toThrow()
  })
  it('lists shell files as URL paths, without the worker or sourcemaps', () => {
    expect(shellFiles(['sw.js', 'index.html', 'assets\\a.js', 'assets/a.js.map', 'icons/i.png'])).toEqual(['/assets/a.js', '/icons/i.png', '/index.html'])
  })
})

describe('service worker', () => {
  it('precaches the shell on install under a versioned cache name', async () => {
    const sw = boot({ buildId: 'v7' })
    await sw.lifecycle('install')
    expect([...sw.stores.keys()]).toEqual(['edgesync-shell-v7'])
    expect([...sw.stores.get('edgesync-shell-v7')!.keys()].sort()).toEqual([...FILES].sort())
  })

  it('does not take over by itself: no skipWaiting on install', async () => {
    const sw = boot()
    await sw.lifecycle('install')
    expect(sw.skipWaiting).not.toHaveBeenCalled()
  })

  it('skips waiting only when the page asks, and ignores other messages', () => {
    const sw = boot()
    sw.handlers.message!({ data: { type: 'HELLO' } })
    sw.handlers.message!({ data: null })
    expect(sw.skipWaiting).not.toHaveBeenCalled()
    sw.handlers.message!({ data: { type: 'SKIP_WAITING' } })
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1)
  })

  it('on activate deletes old shell caches, keeps the current one and unrelated caches, and claims clients', async () => {
    const sw = boot({ buildId: 'new', existingCaches: { 'edgesync-shell-old': new Map(), 'edgesync-shell-new': new Map(), 'someone-else': new Map() } })
    await sw.lifecycle('activate')
    expect([...sw.stores.keys()].sort()).toEqual(['edgesync-shell-new', 'someone-else'])
    expect(sw.clients.claim).toHaveBeenCalled()
  })

  it('never handles the relay or API paths, even same-origin, and never caches them', async () => {
    const sw = boot()
    await sw.lifecycle('install')
    for (const p of ['/api/workspaces', '/api/me', '/healthz', '/ws', '/ws/room-1', '/debug/vars', '/debug/pprof/heap']) {
      expect(await sw.request(p), p).toBeNull()
      expect(await sw.request(p, { mode: 'navigate' }), p + ' (navigate)').toBeNull()
    }
    expect(sw.network).toEqual([]) // the worker did not even fetch them: the browser does that itself
    for (const store of sw.stores.values()) expect([...store.keys()].some((k) => /^\/(api|healthz|ws|debug)/.test(k))).toBe(false)
  })

  it('does not treat look-alike paths as relay paths', async () => {
    const sw = boot()
    await sw.lifecycle('install')
    expect(await sw.request('/wsx', { mode: 'navigate' })).toBe('net:/wsx')
    expect(await sw.request('/apiary', { mode: 'navigate' })).toBe('net:/apiary')
  })

  it('ignores non-GET and cross-origin requests', async () => {
    const sw = boot()
    await sw.lifecycle('install')
    expect(await sw.request('/assets/index-abc.js', { method: 'POST' })).toBeNull()
    expect(await sw.request('/assets/index-abc.js', { origin: 'https://cdn.other' })).toBeNull()
  })

  it('serves navigations from the network when online and from the cached shell when offline', async () => {
    const sw = boot()
    await sw.lifecycle('install')
    expect(await sw.request('/', { mode: 'navigate' })).toBe('net:/')
    sw.goOffline()
    expect(await sw.request('/', { mode: 'navigate' })).toBe('shell:/index.html')
    expect(await sw.request('/some/deep/link', { mode: 'navigate' })).toBe('shell:/index.html')
    // the Android share sheet opens this URL; it must load the app even with no network
    expect(await sw.request('/share-target?text=hello&url=https%3A%2F%2Fa.test', { mode: 'navigate' })).toBe('shell:/index.html')
  })

  it('serves hashed assets and shell files from the cache first, even offline', async () => {
    const sw = boot()
    await sw.lifecycle('install')
    sw.goOffline()
    expect(await sw.request('/assets/index-abc.js')).toBe('shell:/assets/index-abc.js')
    expect(await sw.request('/icons/icon-192.png')).toBe('shell:/icons/icon-192.png')
    expect(await sw.request('/manifest.webmanifest')).toBe('shell:/manifest.webmanifest')
    expect(sw.network).toEqual([])
  })

  it('finds cached files even when the server sent Vary: Origin (module scripts and stylesheets send an Origin header)', async () => {
    const sw = boot({ vary: true })
    await sw.lifecycle('install')
    sw.goOffline()
    expect(await sw.request('/assets/index-abc.js')).toBe('shell:/assets/index-abc.js')
    expect(await sw.request('/', { mode: 'navigate' })).toBe('shell:/index.html')
  })

  it('passes through other same-origin GETs (not part of the shell)', async () => {
    const sw = boot()
    await sw.lifecycle('install')
    expect(await sw.request('/random.json')).toBeNull()
  })
})
