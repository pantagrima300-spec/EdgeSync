// End-to-end sharing: real Go relay + real Postgres + real y-websocket clients, tokens signed locally (HS256).
// Proves invite -> claim -> role -> removal on the real stack. It does NOT prove that a real identity provider
// puts a verified `email` claim in its tokens (needs a real project; see docs/auth.md).
// Skipped without EDGESYNC_TEST_DATABASE_URL (scripts/dev-db.ps1).
import { createHmac, randomUUID } from 'node:crypto'
import { Client as PgClient } from 'pg'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkspaceDoc, type WorkspaceDoc } from '../crdt/doc.ts'
import { addTask, listTasks } from '../crdt/tasks.ts'
import { openSync, type AccessChange, type SyncHandle } from '../crdt/sync.ts'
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
  for (const c of cleanups.splice(0).reverse()) await c()
})

const b64u = (v: string | Buffer) => Buffer.from(v).toString('base64url')
function token(sub: string, email?: string, verified: boolean | 'omit' = true): string {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64u(
    JSON.stringify({
      sub,
      aud: 'authenticated',
      iss: ISSUER,
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...(email ? { email } : {}),
      ...(email && verified !== 'omit' ? { email_verified: verified } : {}),
    }),
  )
  return `${head}.${body}.${createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`
}

async function sql(text: string, params: unknown[] = []) {
  const c = new PgClient({ connectionString: dsn })
  await c.connect()
  try {
    return (await c.query(text, params)).rows
  } finally {
    await c.end()
  }
}

async function relay(extra: string[] = []): Promise<RelayProcess> {
  const r = await startRelay(exe, undefined, { databaseUrl: dsn, args: ['-jwt-issuer', ISSUER, ...extra], env: { EDGESYNC_JWT_SECRET: SECRET } })
  cleanups.push(() => r.kill())
  return r
}

async function http(r: RelayProcess, method: string, path: string, tok: string, body?: unknown) {
  const res = await fetch(`${r.httpUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return { status: res.status, json: text.startsWith('{') ? JSON.parse(text) : null }
}

interface Client {
  ws: WorkspaceDoc
  sync: SyncHandle
}
function client(url: string, room: string, tok: string, onAccessChange?: (c: AccessChange) => void): Client {
  const ws = openWorkspaceDoc(room, { createPersistence: () => null })
  const sync = openSync(ws, { url, maxBackoffMs: 300, token: tok, user: { name: 'e2e', color: 'blue' }, onAccessChange })
  cleanups.push(() => {
    sync.destroy()
    void ws.destroy()
  })
  return { ws, sync }
}

describe.skipIf(!dsn)('sharing: real relay + real Postgres', () => {
  it('invite -> claim at sign-in -> editor writes reach the owner -> removal closes the door', async () => {
    const r = await relay()
    const owner = randomUUID()
    const guest = randomUUID()
    const email = `guest-${guest.slice(0, 8)}@example.test`
    const ownerTok = token(owner, 'owner@example.test')

    const made = await http(r, 'POST', '/api/workspaces', ownerTok, { title: 'shared e2e' })
    expect(made.status).toBe(201)
    const id = made.json.id as string

    // An editor-to-be: invited by email, with different letter case than the token will carry.
    expect((await http(r, 'POST', `/api/workspaces/${id}/invites`, ownerTok, { email: email.toUpperCase(), role: 'editor' })).status).toBe(201)

    // The same address WITHOUT verification gets nothing, and does not consume the invite.
    const attacker = randomUUID()
    const unverified = token(attacker, email, 'omit')
    expect((await http(r, 'GET', '/api/workspaces', unverified)).json.workspaces).toEqual([])
    expect((await fetch(`${r.httpUrl}/ws/${id}?token=${unverified}`)).status).toBe(403)
    expect((await http(r, 'GET', `/api/workspaces/${id}/members`, ownerTok)).json.invites).toHaveLength(1)

    // The verified holder lists their workspaces: the invite becomes a membership.
    const guestTok = token(guest, email)
    const listed = (await http(r, 'GET', '/api/workspaces', guestTok)).json.workspaces as Array<{ id: string; role: string }>
    expect(listed.map((w) => [w.id, w.role])).toEqual([[id, 'editor']])
    const people = (await http(r, 'GET', `/api/workspaces/${id}/members`, ownerTok)).json
    expect(people.invites).toEqual([])
    expect(people.members.map((m: { role: string; email?: string }) => [m.role, m.email ?? null])).toEqual([
      ['owner', null],
      ['editor', email],
    ])

    // The editor can see members but not manage them; the owner is untouchable.
    expect((await http(r, 'POST', `/api/workspaces/${id}/invites`, guestTok, { email: 'x@example.test', role: 'viewer' })).status).toBe(403)
    expect((await http(r, 'DELETE', `/api/workspaces/${id}/members/${owner}`, ownerTok)).status).toBe(409)

    // Real clients: the editor's task reaches the owner.
    const a = client(r.url, id, ownerTok)
    const g = client(r.url, id, guestTok)
    await waitFor(() => a.sync.getState().status === 'synced' && g.sync.getState().status === 'synced', 'both clients synced')
    addTask(g.ws.tasks, { title: 'from the guest', column: 'todo' })
    await waitFor(() => listTasks(a.ws.tasks).some((t) => t.title === 'from the guest'), "the guest's task reaches the owner")

    // Demoted to viewer: the owner's next edits still reach the guest, the guest's writes no longer reach the owner.
    expect((await http(r, 'PATCH', `/api/workspaces/${id}/members/${guest}`, ownerTok, { role: 'viewer' })).status).toBe(204)
    const g2 = client(r.url, id, guestTok)
    await waitFor(() => g2.sync.getState().status === 'synced', 'viewer connection synced')
    addTask(g2.ws.tasks, { title: 'viewer write', column: 'todo' })
    await new Promise((res) => setTimeout(res, 800))
    expect(listTasks(a.ws.tasks).some((t) => t.title === 'viewer write')).toBe(false)

    // Removed: the door is closed on the next connection.
    expect((await http(r, 'DELETE', `/api/workspaces/${id}/members/${guest}`, ownerTok)).status).toBe(204)
    expect((await fetch(`${r.httpUrl}/ws/${id}?token=${guestTok}`)).status).toBe(403)
    expect((await http(r, 'GET', '/api/workspaces', guestTok)).json.workspaces).toEqual([])
  }, 60_000)

  async function sharedWith(r: RelayProcess, role: 'editor' | 'viewer') {
    const owner = randomUUID()
    const guest = randomUUID()
    const email = `guest-${guest.slice(0, 8)}@example.test`
    const ownerTok = token(owner, 'owner@example.test')
    const guestTok = token(guest, email)
    const id = (await http(r, 'POST', '/api/workspaces', ownerTok, { title: 'live revocation' })).json.id as string
    await http(r, 'POST', `/api/workspaces/${id}/invites`, ownerTok, { email, role })
    await http(r, 'GET', '/api/workspaces', guestTok) // claim
    return { owner, guest, id, ownerTok, guestTok }
  }

  it('live revocation: removing a member closes their OPEN connection within seconds, with 4403, and the owner keeps working', async () => {
    const r = await relay()
    const s = await sharedWith(r, 'editor')
    const changes: AccessChange[] = []
    const o = client(r.url, s.id, s.ownerTok)
    const g = client(r.url, s.id, s.guestTok, (c) => changes.push(c))
    await waitFor(() => o.sync.getState().status === 'synced' && g.sync.getState().status === 'synced', 'both synced')

    const start = Date.now()
    expect((await http(r, 'DELETE', `/api/workspaces/${s.id}/members/${s.guest}`, s.ownerTok)).status).toBe(204)
    await waitFor(() => changes.length > 0, 'the guest is told it was removed', 5000)
    expect(changes).toEqual(['removed'])
    expect(Date.now() - start).toBeLessThan(3000) // not "at the next reconnect or token expiry (up to an hour)"
    expect(g.sync.getState().status).toBe('blocked')
    expect((await r.health()).kicks).toBe(0) // revocation is counted on its own, not as a slow-consumer kick
    expect((await r.health()).revoked_connections).toBe(1)

    // The owner is unaffected, and the removed guest cannot sneak back in.
    addTask(o.ws.tasks, { title: 'after removal', column: 'todo' })
    await new Promise((res) => setTimeout(res, 500))
    expect(o.sync.getState().status).toBe('synced')
    expect((await fetch(`${r.httpUrl}/ws/${s.id}?token=${s.guestTok}`)).status).toBe(403)
    expect(listTasks(g.ws.tasks).some((t) => t.title === 'after removal')).toBe(false)
  }, 60_000)

  it('live revocation: demoting an editor closes with 4402, and the new connection is read-only', async () => {
    const r = await relay()
    const s = await sharedWith(r, 'editor')
    const changes: AccessChange[] = []
    const o = client(r.url, s.id, s.ownerTok)
    const g = client(r.url, s.id, s.guestTok, (c) => changes.push(c))
    await waitFor(() => o.sync.getState().status === 'synced' && g.sync.getState().status === 'synced', 'both synced')

    expect((await http(r, 'PATCH', `/api/workspaces/${s.id}/members/${s.guest}`, s.ownerTok, { role: 'viewer' })).status).toBe(204)
    await waitFor(() => changes.length > 0, 'the guest is told its role changed', 5000)
    expect(changes).toEqual(['role-changed'])

    // What the app does next: reconnect. The relay now treats this person as a viewer.
    g.sync.retry()
    await waitFor(() => g.sync.getState().status === 'synced', 'reconnected')
    addTask(g.ws.tasks, { title: 'viewer write', column: 'todo' })
    await new Promise((res) => setTimeout(res, 800))
    expect(listTasks(o.ws.tasks).some((t) => t.title === 'viewer write')).toBe(false)
    expect((await r.health()).viewer_writes_dropped).toBeGreaterThan(0)
  }, 60_000)

  it('sweep: a removal made directly in the database (no API call) still closes the open connection', async () => {
    const r = await relay(['-revoke-sweep', '300ms'])
    const s = await sharedWith(r, 'editor')
    const changes: AccessChange[] = []
    const g = client(r.url, s.id, s.guestTok, (c) => changes.push(c))
    await waitFor(() => g.sync.getState().status === 'synced', 'guest synced')

    await sql('delete from workspace_members where workspace_id = $1 and user_id = $2', [s.id, s.guest])
    await waitFor(() => changes.length > 0, 'the sweep closes the connection', 8000)
    expect(changes).toEqual(['removed'])
  }, 60_000)

  it('sweep off: the same direct database removal changes nothing until the next connect', async () => {
    const r = await relay(['-revoke-sweep', '0'])
    const s = await sharedWith(r, 'editor')
    const changes: AccessChange[] = []
    const g = client(r.url, s.id, s.guestTok, (c) => changes.push(c))
    await waitFor(() => g.sync.getState().status === 'synced', 'guest synced')
    await sql('delete from workspace_members where workspace_id = $1 and user_id = $2', [s.id, s.guest])
    await new Promise((res) => setTimeout(res, 1500))
    expect(changes).toEqual([])
    expect(g.sync.getState().status).toBe('synced')
  }, 60_000)
})
