// End-to-end sharing: real Go relay + real Postgres + real y-websocket clients, tokens signed locally (HS256).
// Proves invite -> claim -> role -> removal on the real stack. It does NOT prove that a real identity provider
// puts a verified `email` claim in its tokens (needs a real project; see docs/auth.md).
// Skipped without EDGESYNC_TEST_DATABASE_URL (scripts/dev-db.ps1).
import { createHmac, randomUUID } from 'node:crypto'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkspaceDoc, type WorkspaceDoc } from '../crdt/doc.ts'
import { addTask, listTasks } from '../crdt/tasks.ts'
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

async function relay(): Promise<RelayProcess> {
  const r = await startRelay(exe, undefined, { databaseUrl: dsn, args: ['-jwt-issuer', ISSUER], env: { EDGESYNC_JWT_SECRET: SECRET } })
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
function client(url: string, room: string, tok: string): Client {
  const ws = openWorkspaceDoc(room, { createPersistence: () => null })
  const sync = openSync(ws, { url, maxBackoffMs: 300, token: tok, user: { name: 'e2e', color: 'blue' } })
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
})
