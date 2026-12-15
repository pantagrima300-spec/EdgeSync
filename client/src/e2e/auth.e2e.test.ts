// End-to-end authentication: real Go relay + real Postgres + real y-websocket clients, with access
// tokens signed locally (HS256). That proves the relay's checks and the client's token handling; it does
// NOT prove that a token issued by a real Supabase project verifies (needs a project; see docs).
// Skipped without EDGESYNC_TEST_DATABASE_URL (scripts/dev-db.ps1).
import { createHmac, randomUUID } from 'node:crypto'
import { Client as PgClient } from 'pg'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkspaceDoc, type WorkspaceDoc } from '../crdt/doc.ts'
import { openSync, type SyncHandle } from '../crdt/sync.ts'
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
function token(sub: string, opts: { expiresInSec?: number; secret?: string; iss?: string } = {}): string {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64u(
    JSON.stringify({
      sub,
      aud: 'authenticated',
      iss: opts.iss ?? ISSUER,
      exp: Math.floor(Date.now() / 1000) + (opts.expiresInSec ?? 3600),
    }),
  )
  const sig = createHmac('sha256', opts.secret ?? SECRET).update(`${head}.${body}`).digest('base64url')
  return `${head}.${body}.${sig}`
}

const COMPACTING = ['-enable-compaction', '-compact-min-updates', '5', '-compact-min-interval', '100ms']

async function relay(extra: string[] = []): Promise<RelayProcess> {
  const r = await startRelay(exe, undefined, {
    databaseUrl: dsn,
    args: ['-jwt-issuer', ISSUER, ...extra],
    env: { EDGESYNC_JWT_SECRET: SECRET },
  })
  cleanups.push(() => r.kill())
  return r
}

interface Users {
  owner: string
  editor: string
  viewer: string
  stranger: string
}
const newUsers = (): Users => ({ owner: randomUUID(), editor: randomUUID(), viewer: randomUUID(), stranger: randomUUID() })

/** Creates a workspace through the real REST API as `owner`, then adds an editor and a viewer. */
async function workspaceFor(r: RelayProcess, u: Users): Promise<string> {
  const res = await fetch(`${r.httpUrl}/api/workspaces`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token(u.owner)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'auth e2e' }),
  })
  expect(res.status).toBe(201)
  const { id } = (await res.json()) as { id: string }
  await sql(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'editor'), ($1, $3, 'viewer')`, [
    id,
    u.editor,
    u.viewer,
  ])
  return id
}

interface Client {
  ws: WorkspaceDoc
  sync: SyncHandle
}
function client(url: string, room: string, tok: string | null): Client {
  const ws = openWorkspaceDoc(room, { createPersistence: () => null })
  const sync = openSync(ws, { url, maxBackoffMs: 300, token: tok, user: { name: 'e2e', color: 'blue' } })
  cleanups.push(() => {
    sync.destroy()
    void ws.destroy()
  })
  return { ws, sync }
}
const synced = (c: Client) => c.sync.getState().status === 'synced'

describe.skipIf(!dsn)('authentication: real relay + real Postgres', () => {
  it('creates and lists workspaces through the REST API, and refuses callers without a valid token', async () => {
    const r = await relay()
    const u = newUsers()
    expect((await fetch(`${r.httpUrl}/api/workspaces`)).status).toBe(401)
    expect((await fetch(`${r.httpUrl}/api/workspaces`, { headers: { Authorization: `Bearer ${token(u.owner, { secret: 'a-completely-different-secret-value' })}` } })).status).toBe(401)
    expect((await fetch(`${r.httpUrl}/api/workspaces`, { headers: { Authorization: `Bearer ${token(u.owner, { iss: 'https://evil.example' })}` } })).status).toBe(401)

    const id = await workspaceFor(r, u)
    const list = async (sub: string) =>
      ((await (await fetch(`${r.httpUrl}/api/workspaces`, { headers: { Authorization: `Bearer ${token(sub)}` } })).json()) as {
        workspaces: Array<{ id: string; role: string }>
      }).workspaces
    expect((await list(u.owner)).map((w) => [w.id, w.role])).toEqual([[id, 'owner']])
    expect((await list(u.viewer)).map((w) => [w.id, w.role])).toEqual([[id, 'viewer']])
    expect(await list(u.stranger)).toEqual([])
  })

  it('refuses connections without a token, with a forged one, from a non-member, and to an unknown workspace', async () => {
    const r = await relay()
    const u = newUsers()
    const id = await workspaceFor(r, u)
    const status = async (room: string, tok: string | null) =>
      (await fetch(`${r.httpUrl}/ws/${room}${tok ? `?token=${tok}` : ''}`)).status
    expect(await status(id, null)).toBe(401)
    expect(await status(id, token(u.owner, { secret: 'a-completely-different-secret-value' }))).toBe(401)
    expect(await status(id, token(u.stranger))).toBe(403)
    expect(await status(randomUUID(), token(u.owner))).toBe(404)
    expect(await status(id, token(u.owner))).toBe(426) // authorized: reaches the WebSocket upgrade (a plain GET cannot complete it)

    // A real client with a stranger's token never syncs and never occupies a room.
    const bad = client(r.url, id, token(u.stranger))
    await new Promise((res) => setTimeout(res, 1200))
    expect(synced(bad)).toBe(false)
    const h = await r.health()
    expect(h.peers).toBe(0)
    expect(h.rooms).toBe(0)
    expect(h.auth).toBe('on')
  })

  it('an owner and an editor converge; a viewer receives their edits, but the viewer\'s own edits reach nobody', async () => {
    const r = await relay()
    const u = newUsers()
    const id = await workspaceFor(r, u)
    const owner = client(r.url, id, token(u.owner))
    const editor = client(r.url, id, token(u.editor))
    const viewer = client(r.url, id, token(u.viewer))
    await waitFor(() => synced(owner) && synced(editor) && synced(viewer), 'all synced')

    owner.ws.notes.insert(0, 'from owner. ')
    editor.ws.notes.insert(editor.ws.notes.length, 'from editor.')
    await waitFor(() => owner.ws.notes.toString() === editor.ws.notes.toString() && owner.ws.notes.length > 12, 'owner and editor converge')
    await waitFor(() => viewer.ws.notes.toString() === owner.ws.notes.toString(), 'the viewer reads everything')

    viewer.ws.notes.insert(0, 'VIEWER SNEAK ')
    await waitFor(async () => (await r.health()).viewer_writes_dropped >= 1, 'the relay dropped the viewer write')
    await new Promise((res) => setTimeout(res, 300))
    expect(owner.ws.notes.toString()).not.toContain('VIEWER SNEAK')
    expect(editor.ws.notes.toString()).not.toContain('VIEWER SNEAK')
    await waitFor(async () => (await r.health()).pending_updates === 0, 'saved')

    // The database never saw it either: a brand-new owner client loads from Postgres after a relay restart.
    owner.sync.destroy()
    editor.sync.destroy()
    viewer.sync.destroy()
    await waitFor(async () => (await r.health()).rooms === 0, 'room evicted once clean')
    await r.kill()
    const second = await relay()
    const fresh = client(second.url, id, token(u.owner))
    await waitFor(() => synced(fresh) && fresh.ws.notes.length > 12, 'fresh client loads from the database')
    expect(fresh.ws.notes.toString()).toContain('from owner.')
    expect(fresh.ws.notes.toString()).not.toContain('VIEWER SNEAK')
  })

  it('closes a live socket when its token expires; setToken + retry brings it back', async () => {
    const r = await relay()
    const u = newUsers()
    const id = await workspaceFor(r, u)
    const c = client(r.url, id, token(u.editor, { expiresInSec: 2 }))
    await waitFor(() => synced(c), 'synced')
    await waitFor(() => c.sync.getState().status === 'blocked', 'blocked once the token expired', 8000)
    expect(c.sync.getState().detail).toMatch(/sign-in expired/i)

    c.sync.setToken(token(u.editor))
    c.sync.retry()
    await waitFor(() => synced(c), 'synced again with a fresh token')
  })

  it('compaction needs an editor or owner: a viewer or stranger cannot upload a snapshot, and an owner\'s client still compacts', async () => {
    const r = await relay(COMPACTING)
    const u = newUsers()
    const id = await workspaceFor(r, u)
    const post = (tok: string | null) => {
      const body = new Uint8Array(16 + 1 + 1 + 3)
      body[16] = 1
      body[17] = 7
      body.set([1, 2, 3], 18)
      return fetch(`${r.httpUrl}/api/workspaces/${id}/snapshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
        body,
      })
    }
    expect((await post(null)).status).toBe(401)
    expect((await post(token(u.stranger))).status).toBe(403)
    expect((await post(token(u.viewer))).status).toBe(403)
    expect((await post(token(u.editor))).status).toBe(409) // authorized, but no request is outstanding

    const owner = client(r.url, id, token(u.owner))
    const viewer = client(r.url, id, token(u.viewer))
    await waitFor(() => synced(owner) && synced(viewer), 'both synced')
    for (let i = 0; i < 8; i++) owner.ws.notes.insert(0, `line ${i}\n`)
    await waitFor(async () => (await r.health()).compactions >= 1, 'the owner\'s client compacted', 15_000)
    const snaps = await sql(`select last_update_id from doc_snapshots where workspace_id = $1`, [id])
    expect(snaps).toHaveLength(1)
  })

  it('never writes tokens or the secret to the relay log', async () => {
    const r = await relay()
    const u = newUsers()
    const id = await workspaceFor(r, u)
    const good = token(u.owner)
    const bad = token(u.stranger)
    const expired = token(u.owner, { expiresInSec: -60 })
    const a = client(r.url, id, good)
    client(r.url, id, bad)
    client(r.url, id, expired) // refused as unauthenticated: the log line for that must not carry the token either
    await waitFor(() => synced(a), 'synced')
    await new Promise((res) => setTimeout(res, 600))
    const logs = r.logs()
    expect(logs).not.toContain(good)
    expect(logs).not.toContain(bad)
    expect(logs).not.toContain(expired)
    expect(logs).not.toContain(SECRET)
    expect(logs).not.toContain(good.split('.')[1])
    expect(logs).toContain('authentication enabled')
  })
})
