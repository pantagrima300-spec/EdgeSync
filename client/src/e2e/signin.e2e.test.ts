// M4e end to end: the client's REST layer, role handling and token refresh against the REAL Go relay and
// REAL Postgres. Tokens are signed locally (HS256): this proves our client works with the relay's checks, not
// that a token issued by a real Supabase project verifies (needs a project; see docs/auth.md).
// Skipped without EDGESYNC_TEST_DATABASE_URL (scripts/dev-db.ps1).
import { createHmac, randomUUID } from 'node:crypto'
import { Client as PgClient } from 'pg'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createWorkspaceApi, SessionExpiredError, type WorkspaceApi } from '../api/workspaces.ts'
import { openWorkspaceDoc, type WorkspaceDoc } from '../crdt/doc.ts'
import { ReadOnlyError, setDocReadOnly } from '../crdt/readonly.ts'
import { openSync, type SyncHandle, type SyncStatus } from '../crdt/sync.ts'
import { buildRelay, startRelay, waitFor, type RelayProcess } from './harness.ts'

const dsn = process.env.EDGESYNC_TEST_DATABASE_URL
if (!dsn && process.env.EDGESYNC_REQUIRE_DB === '1') {
  throw new Error('EDGESYNC_TEST_DATABASE_URL is not set but EDGESYNC_REQUIRE_DB=1')
}

const SECRET = 'e2e-jwt-secret-0123456789abcdefghij'
const ISSUER = 'https://e2e.test/auth/v1'

let exe: string
beforeAll(() => {
  if (dsn) exe = buildRelay()
})
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function sql(text: string, params: unknown[] = []) {
  const c = new PgClient({ connectionString: dsn })
  await c.connect()
  try {
    return (await c.query(text, params)).rows
  } finally {
    await c.end()
  }
}

const b64u = (v: string | Buffer) => Buffer.from(v).toString('base64url')
function token(sub: string, expiresInSec = 3600): string {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64u(
    JSON.stringify({ sub, aud: 'authenticated', iss: ISSUER, exp: Math.floor(Date.now() / 1000) + expiresInSec }),
  )
  return `${head}.${body}.${createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`
}

async function relay(): Promise<RelayProcess> {
  const r = await startRelay(exe, undefined, {
    databaseUrl: dsn,
    args: ['-jwt-issuer', ISSUER],
    env: { EDGESYNC_JWT_SECRET: SECRET },
  })
  cleanups.push(() => r.kill())
  return r
}

/** The same REST client the app uses, with a mutable "current session token", like App.tsx's ref. */
function apiFor(r: RelayProcess, current: { token: string }, refreshTo?: () => string | null): WorkspaceApi {
  return createWorkspaceApi({
    baseUrl: r.httpUrl,
    getToken: () => current.token,
    refresh: () => {
      const next = refreshTo?.() ?? null
      if (next) current.token = next
      return Promise.resolve(next)
    },
  })
}

interface Client {
  ws: WorkspaceDoc
  sync: SyncHandle
  seen: SyncStatus[]
}
function client(r: RelayProcess, room: string, tok: string, readOnly = false): Client {
  const ws = openWorkspaceDoc(room, { createPersistence: () => null })
  setDocReadOnly(ws.doc, readOnly)
  const sync = openSync(ws, { url: r.url, maxBackoffMs: 300, token: tok, user: { name: 'e2e', color: 'blue' } })
  const seen: SyncStatus[] = []
  sync.subscribe(() => seen.push(sync.getState().status))
  cleanups.push(() => {
    sync.destroy()
    void ws.destroy()
  })
  return { ws, sync, seen }
}
const synced = (c: Client) => c.sync.getState().status === 'synced'

describe.skipIf(!dsn)('M4e: sign-in plumbing against the real relay', () => {
  it('lists exactly what each person may open, with the right role, via the app\'s REST client', async () => {
    const r = await relay()
    const owner = randomUUID()
    const viewer = randomUUID()
    const stranger = randomUUID()
    const ownerApi = apiFor(r, { token: token(owner) })

    const made = await ownerApi.create('Roadmap')
    expect(made.role).toBe('owner')
    expect(made.title).toBe('Roadmap')
    await sql(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'viewer')`, [made.id, viewer])

    expect((await ownerApi.list()).map((w) => [w.id, w.role])).toEqual([[made.id, 'owner']])
    expect((await apiFor(r, { token: token(viewer) }).list()).map((w) => [w.id, w.role])).toEqual([[made.id, 'viewer']])
    expect(await apiFor(r, { token: token(stranger) }).list()).toEqual([])
    await expect(ownerApi.create('')).rejects.toMatchObject({ status: 400 })
  })

  it('recovers from an expired token by refreshing once, and gives up cleanly when the refresh cannot help', async () => {
    const r = await relay()
    const user = randomUUID()
    const stale = { token: token(user, -60) } // already expired: the relay answers 401

    const recovered = apiFor(r, stale, () => token(user))
    expect(await recovered.list()).toEqual([])
    expect(stale.token).not.toBe(token(user, -60)) // the refreshed token is now the current one

    const hopeless = apiFor(r, { token: token(user, -60) }, () => token(user, -30))
    await expect(hopeless.list()).rejects.toBeInstanceOf(SessionExpiredError)
  })

  it('survives the relay ending a socket at its OLD token\'s expiry: the refreshed token reconnects by itself, and edits keep flowing', async () => {
    const r = await relay()
    const owner = randomUUID()
    const editor = randomUUID()
    const api = apiFor(r, { token: token(owner) })
    const { id } = await api.create('refresh e2e')
    await sql(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'editor')`, [id, editor])

    const short = token(editor, 3) // the relay will close this socket with 4401 in about 3 seconds
    const a = client(r, id, token(owner))
    const b = client(r, id, short)
    await waitFor(() => synced(a) && synced(b), 'both synced')
    b.sync.setToken(token(editor)) // what the app does when the SDK refreshes early

    // Wait out the old token. The relay closes b with 4401; b must come back WITHOUT any call from the app.
    const before = b.seen.length
    await waitFor(() => b.seen.slice(before).some((st) => st === 'disconnected' || st === 'connecting'), 'the relay ended b\'s socket at the old expiry', 8000)
    await waitFor(() => synced(b), 'b synced again with the fresh token', 8000)
    expect(b.seen).not.toContain('blocked')

    a.ws.notes.insert(0, 'after the refresh')
    await waitFor(() => b.ws.notes.toString() === 'after the refresh', 'b still receives edits')
    b.ws.notes.insert(b.ws.notes.length, '!')
    await waitFor(() => a.ws.notes.toString() === 'after the refresh!', 'b can still write')
  })

  it('a viewer reads everything and the read-only guard stops their writes before they exist', async () => {
    const r = await relay()
    const owner = randomUUID()
    const viewer = randomUUID()
    const { id } = await apiFor(r, { token: token(owner) }).create('viewer e2e')
    await sql(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'viewer')`, [id, viewer])

    const a = client(r, id, token(owner))
    const v = client(r, id, token(viewer), true) // the app marks the doc read-only for role=viewer
    await waitFor(() => synced(a) && synced(v), 'synced')

    a.ws.notes.insert(0, 'owner text')
    await waitFor(() => v.ws.notes.toString() === 'owner text', 'the viewer receives edits (remote updates are not blocked)')

    expect(() => v.ws.notes.insert(0, 'x')).not.toThrow() // raw Yjs is not guarded; the app's mutators are:
    const { syncTextToYText } = await import('../crdt/text-diff.ts')
    expect(() => syncTextToYText(v.ws.notes, 'owner text, edited')).toThrow(ReadOnlyError)
  })
})
