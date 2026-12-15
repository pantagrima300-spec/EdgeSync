// REST client for the relay's /api/workspaces (docs/protocol.md "Authentication and roles").
//
// Why the app asks REST BEFORE opening a socket: a browser cannot see the HTTP status of a refused
// WebSocket upgrade (it only sees a failed connection), so 401/403/404 would look like "relay down".
// REST gives the real answer, and the role that decides whether the UI is read-only.
//
// No React. The token comes from `getToken` on every call, so a refreshed token is used immediately.
export type Role = 'owner' | 'editor' | 'viewer'

export interface WorkspaceInfo {
  readonly id: string
  readonly title: string
  readonly role: Role
}

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

/** The token was refused and a refresh did not help: the person must sign in again. */
export class SessionExpiredError extends Error {
  constructor() {
    super('Your sign-in expired. Sign in again.')
    this.name = 'SessionExpiredError'
  }
}

/** ws://host/ws -> http://host (wss -> https). */
export function apiBaseFromRelay(relayUrl: string): string {
  return relayUrl.replace(/^ws(s?):/, 'http$1:').replace(/\/ws\/?$/, '').replace(/\/+$/, '')
}

export const MAX_TITLE = 200
const isRole = (v: unknown): v is Role => v === 'owner' || v === 'editor' || v === 'viewer'

function parseWorkspace(v: unknown): WorkspaceInfo {
  const o = v as { id?: unknown; title?: unknown; role?: unknown } | null
  if (!o || typeof o.id !== 'string' || typeof o.title !== 'string' || !isRole(o.role)) {
    throw new ApiError(502, 'The relay sent a workspace in an unexpected format')
  }
  return { id: o.id, title: o.title, role: o.role }
}

export interface WorkspaceApiOptions {
  baseUrl: string
  /** Current access token, or null when signed out. */
  getToken: () => string | null
  /** Refresh the session and return the new token (null = cannot). Called at most once per request. */
  refresh: () => Promise<string | null>
  fetchImpl?: typeof fetch
}

export interface WorkspaceApi {
  list(): Promise<WorkspaceInfo[]>
  create(title: string): Promise<WorkspaceInfo>
}

export function createWorkspaceApi(opts: WorkspaceApiOptions): WorkspaceApi {
  const doFetch = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a))

  async function call(path: string, init: RequestInit = {}): Promise<Response> {
    const attempt = (token: string | null) =>
      doFetch(`${opts.baseUrl}${path}`, {
        ...init,
        headers: { ...(init.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      })
    let res = await attempt(opts.getToken())
    if (res.status === 401) {
      const fresh = await opts.refresh().catch(() => null)
      if (!fresh) throw new SessionExpiredError()
      res = await attempt(fresh)
      if (res.status === 401) throw new SessionExpiredError()
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).trim().slice(0, 200)
      throw new ApiError(res.status, text || `The relay answered ${res.status}`)
    }
    return res
  }

  return {
    async list() {
      const body = (await (await call('/api/workspaces')).json()) as { workspaces?: unknown }
      if (!Array.isArray(body.workspaces)) throw new ApiError(502, 'The relay sent an unexpected list')
      return body.workspaces.map(parseWorkspace)
    },
    async create(title) {
      const res = await call('/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      })
      return parseWorkspace(await res.json())
    },
  }
}

// ---------------------------------------------------------------- offline list cache
// Offline-first means the person can still open a workspace they used before when the relay is unreachable.
// We cache the last list (ids, titles, roles) per user. Not secret, but also not trusted for permissions:
// the relay re-checks on every connect, and a cached "editor" only decides what the UI offers while offline.
const cacheKey = (userId: string) => `edgesync.workspaces.${userId}`

export function saveCachedList(list: readonly WorkspaceInfo[], userId: string, storage: Storage = localStorage): void {
  try {
    storage.setItem(cacheKey(userId), JSON.stringify(list))
  } catch {
    /* storage full or unavailable: the cache is a convenience */
  }
}

export function loadCachedList(userId: string, storage: Storage = localStorage): WorkspaceInfo[] {
  try {
    const raw = storage.getItem(cacheKey(userId))
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.map(parseWorkspace) : []
  } catch {
    return []
  }
}
