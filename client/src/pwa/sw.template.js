/* EdgeSync service worker (template). The build (pwa-plugin.ts) fills in BUILD_ID and PRECACHE and writes dist/sw.js.
 *
 * What it does: keeps the app shell (HTML, JS, CSS, icons, manifest) so the app opens with no network.
 * What it never does: touch /api, /healthz, /ws or /debug, other origins, or anything that is not a GET.
 * Workspace data lives in IndexedDB (Yjs) and syncs over a WebSocket; this file has nothing to do with either.
 * A new version waits until the page sends {type:'SKIP_WAITING'}, so an open tab is never swapped underneath the user. */
const BUILD_ID = '__BUILD_ID__'
const PRECACHE = '__PRECACHE__'
const CACHE_PREFIX = 'edgesync-shell-'
const CACHE = CACHE_PREFIX + BUILD_ID
const SHELL_PAGE = '/index.html'
// Cached copies are matched by URL only: some servers (e.g. vite preview) send `Vary: Origin`, and module scripts and
// stylesheets send an Origin header the precache request did not, so a strict match would miss and fail offline.
const MATCH = { ignoreVary: true }
const NEVER_HANDLE = ['/api/', '/healthz', '/ws', '/debug/']

function isNeverHandled(pathname) {
  return NEVER_HANDLE.some((p) => (p.endsWith('/') ? pathname.startsWith(p) : pathname === p || pathname.startsWith(p + '/')))
}

self.addEventListener('install', (event) => {
  // cache: 'reload' skips the browser's HTTP cache so a half-old shell is never stored.
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' })))))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting()
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (isNeverHandled(url.pathname)) return

  if (request.mode === 'navigate') {
    // Network first so a deploy shows up on the next visit; offline, fall back to the cached shell.
    event.respondWith(fetch(request).catch(() => caches.match(SHELL_PAGE, MATCH)))
    return
  }
  if (url.pathname.startsWith('/assets/') || PRECACHE.includes(url.pathname)) {
    // Hashed assets never change under the same name, so the cache can answer first.
    event.respondWith(
      caches.match(request, MATCH).then(
        (hit) =>
          hit ||
          fetch(request).then((res) => {
            if (res.ok && url.pathname.startsWith('/assets/')) {
              const copy = res.clone()
              caches.open(CACHE).then((c) => c.put(request, copy))
            }
            return res
          }),
      ),
    )
  }
})
