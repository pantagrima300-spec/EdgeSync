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

export interface Member {
  readonly userId: string
  /** Shown when the relay knows it; otherwise the UI falls back to a short id. */
  readonly email: string | null
  readonly role: Role
}

export interface Invite {
  readonly email: string
  readonly role: Exclude<Role, 'owner'>
}

export interface People {
  readonly members: Member[]
  /** Only the owner receives pending invites; everyone else gets an empty list. */
  readonly invites: Invite[]
}

export const MAX_TITLE = 200
const isRole = (v: unknown): v is Role => v === 'owner' || v === 'editor' || v === 'viewer'

function parsePeople(v: unknown): People {
  const o = v as { members?: unknown; invites?: unknown } | null
  const bad = () => new ApiError(502, 'The relay sent the member list in an unexpected format')
  if (!o || !Array.isArray(o.members) || !Array.isArray(o.invites)) throw bad()
  const members = o.members.map((m: { user_id?: unknown; email?: unknown; role?: unknown }) => {
    if (typeof m?.user_id !== 'string' || !isRole(m.role)) throw bad()
    return { userId: m.user_id, email: typeof m.email === 'string' && m.email ? m.email : null, role: m.role }
  })
  const invites = o.invites.map((i: { email?: unknown; role?: unknown }): Invite => {
    if (typeof i?.email !== 'string' || (i.role !== 'editor' && i.role !== 'viewer')) throw bad()
    return { email: i.email, role: i.role }
  })
  return { members, invites }
}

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
  /** Everyone with access (and, for the owner, the pending invites). */
  people(workspaceId: string): Promise<People>
  /** Owner only. The person gets access when they sign in with that (verified) email. */
  invite(workspaceId: string, email: string, role: Invite['role']): Promise<void>
  withdrawInvite(workspaceId: string, email: string): Promise<void>
  setRole(workspaceId: string, userId: string, role: Invite['role']): Promise<void>
  removeMember(workspaceId: string, userId: string): Promise<void>
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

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
    async people(id) {
      return parsePeople(await (await call(`/api/workspaces/${encodeURIComponent(id)}/members`)).json())
    },
    async invite(id, email, role) {
      await call(`/api/workspaces/${encodeURIComponent(id)}/invites`, json('POST', { email, role }))
    },
    async withdrawInvite(id, email) {
      await call(`/api/workspaces/${encodeURIComponent(id)}/invites/${encodeURIComponent(email)}`, { method: 'DELETE' })
    },
    async setRole(id, userId, role) {
      await call(`/api/workspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, json('PATCH', { role }))
    },
    async removeMember(id, userId) {
      await call(`/api/workspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' })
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
