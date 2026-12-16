// @vitest-environment jsdom
// The signed-in app, driven through a fake auth provider (no network, no Supabase project) and a stub
// fetch standing in for the relay's REST API. Sockets are a stub that records the URL it was asked to open.
import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.tsx'
import { AuthError, type AuthProvider, type Session } from './auth/provider.ts'
import { ReadOnlyError } from './crdt/readonly.ts'
import { acquireWorkspace, destroyAllWorkspaces, getSync, releaseWorkspace } from './crdt/registry.ts'
import { addTask } from './crdt/tasks.ts'

class FakeWS {
  static urls: string[] = []
  static instances: FakeWS[] = []
  static OPEN = 1
  static CLOSED = 3
  static CONNECTING = 0
  static CLOSING = 2
  readyState = 0
  binaryType = 'blob'
  onopen: unknown = null
  onclose: unknown = null
  onerror: unknown = null
  onmessage: unknown = null
  constructor(url: string | URL) {
    FakeWS.urls.push(String(url))
    FakeWS.instances.push(this)
  }
  close() {}
  send() {}
}

const session = (token: string, userId = 'user-1'): Session => ({
  accessToken: token,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  userId,
  email: 'person@example.test',
})

function fakeAuth(initial: Session | null) {
  let current = initial
  const listeners = new Set<(s: Session | null) => void>()
  const emit = (s: Session | null) => {
    current = s
    for (const l of [...listeners]) l(s)
  }
  const provider: AuthProvider & {
    signIn: ReturnType<typeof vi.fn>
    signOut: ReturnType<typeof vi.fn>
    refresh: ReturnType<typeof vi.fn>
  } = {
    getSession: () => Promise.resolve(current),
    onChange: (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    signIn: vi.fn((_email: string, password: string) => {
      if (password !== 'right') return Promise.reject(new AuthError('Invalid login credentials'))
      emit(session('tok-1'))
      return Promise.resolve()
    }),
    signOut: vi.fn(() => {
      emit(null)
      return Promise.resolve()
    }),
    refresh: vi.fn(() => Promise.resolve(current)),
  }
  return { provider, emit }
}

const A = { id: '11111111-1111-4111-8111-aaaaaaaaaaaa', title: 'Team board', role: 'editor' }
const V = { id: '22222222-2222-4222-8222-bbbbbbbbbbbb', title: 'Shared read-only', role: 'viewer' }

type Handler = (req: { method: string; path: string; auth: string | null; body: string | null }) => Response | Promise<Response>
function stubFetch(handler: Handler) {
  const calls: Array<{ method: string; path: string; auth: string | null }> = []
  const impl = ((url: string, init: RequestInit = {}) => {
    const u = new URL(url)
    const req = {
      method: init.method ?? 'GET',
      path: u.pathname,
      auth: new Headers(init.headers).get('Authorization'),
      body: (init.body as string) ?? null,
    }
    calls.push({ method: req.method, path: req.path, auth: req.auth })
    return Promise.resolve(handler(req))
  }) as typeof fetch
  return { impl, calls }
}
const jsonRes = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const listOK: Handler = (req) =>
  req.method === 'GET' ? jsonRes(200, { workspaces: [A, V] }) : jsonRes(404, 'nope')

function mount(auth: AuthProvider | null, fetchImpl: typeof fetch) {
  return render(
    <App
      auth={auth}
      relayUrl="ws://relay.test/ws"
      fetchImpl={fetchImpl}
      syncOptions={{ WebSocketImpl: FakeWS as unknown as typeof WebSocket, maxBackoffMs: 50 }}
    />,
  )
}

beforeEach(() => {
  FakeWS.urls = []
  FakeWS.instances = []
  localStorage.clear()
})
afterEach(async () => {
  cleanup()
  await destroyAllWorkspaces()
})

describe('signed out', () => {
  it('shows sign-in, makes no network calls, and offers a device-only workspace', async () => {
    const { provider } = fakeAuth(null)
    const f = stubFetch(listOK)
    mount(provider, f.impl)

    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Continue without signing in/ }))

    expect(await screen.findByLabelText('Add task to To Do')).toBeTruthy()
    expect(screen.getByText('Sync: off (local only)')).toBeTruthy()
    expect(f.calls).toHaveLength(0)
    expect(FakeWS.urls).toHaveLength(0)
  })

  it('shows the provider\'s message for a failed sign-in, never the password, and keeps the form usable', async () => {
    const { provider } = fakeAuth(null)
    mount(provider, stubFetch(listOK).impl)
    await screen.findByRole('button', { name: 'Sign in' })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'person@example.test' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-pw-123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Invalid login credentials')
    expect(document.body.textContent).not.toContain('wrong-pw-123')
    expect((screen.getByRole('button', { name: 'Sign in' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('signs in, then lists workspaces with roles', async () => {
    const { provider } = fakeAuth(null)
    const f = stubFetch(listOK)
    mount(provider, f.impl)
    await screen.findByRole('button', { name: 'Sign in' })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'person@example.test' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'right' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByText('Team board')).toBeTruthy()
    expect(screen.getByText('Shared read-only')).toBeTruthy()
    expect(screen.getByText('Editor')).toBeTruthy()
    expect(screen.getByText('Viewer (read only)')).toBeTruthy()
    expect(f.calls[0]).toEqual({ method: 'GET', path: '/api/workspaces', auth: 'Bearer tok-1' })
    expect(FakeWS.urls).toHaveLength(0) // nothing connects until a workspace is opened
  })
})

describe('signed in', () => {
  it('opens an editable workspace, sends the token to the relay, and lets the person edit', async () => {
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch(listOK).impl)
    fireEvent.click(await screen.findByText('Team board'))

    const input = await screen.findByLabelText('Add task to To Do')
    expect((input as HTMLInputElement).disabled).toBe(false)
    await waitFor(() => expect(FakeWS.urls.length).toBeGreaterThan(0))
    const url = new URL(FakeWS.urls[0])
    expect(url.pathname).toBe(`/ws/${A.id}`)
    expect(url.searchParams.get('token')).toBe('tok-1')
    expect(screen.queryByText('Read only (viewer)')).toBeNull()

    fireEvent.change(input, { target: { value: 'Ship it' } })
    fireEvent.submit(input.closest('form')!)
    expect(await screen.findByText('Ship it')).toBeTruthy()
  })

  it('makes a viewer workspace read-only: disabled inputs, a visible badge, and the mutators refuse', async () => {
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch(listOK).impl)
    fireEvent.click(await screen.findByText('Shared read-only'))

    await screen.findByLabelText('Kanban board')
    expect(screen.getByText('Read only (viewer)')).toBeTruthy()
    expect((screen.getByLabelText('Add task to To Do') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('Technical notes (Markdown)') as HTMLTextAreaElement).disabled).toBe(true)

    // Second layer: even code that bypasses the disabled controls cannot write through the app's mutators.
    const handle = acquireWorkspace(V.id) // same ref-counted doc the screen uses
    try {
      expect(() => addTask(handle.tasks, { title: 'sneaky', column: 'todo' })).toThrow(ReadOnlyError)
    } finally {
      releaseWorkspace(V.id)
    }
  })

  it('hands a refreshed token to the live connection without rebuilding the workspace', async () => {
    const { provider, emit } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch(listOK).impl)
    fireEvent.click(await screen.findByText('Team board'))
    await screen.findByLabelText('Add task to To Do')
    await waitFor(() => expect(getSync(A.id)).not.toBeNull())
    const spy = vi.spyOn(getSync(A.id)!, 'setToken')
    const socketsBefore = FakeWS.urls.length

    act(() => emit(session('tok-2')))

    await waitFor(() => expect(spy).toHaveBeenCalledWith('tok-2'))
    expect(FakeWS.urls.length).toBe(socketsBefore) // no reconnect just because the token changed
    expect(screen.getByLabelText('Add task to To Do')).toBeTruthy() // still mounted
  })

  it('creates a workspace through the relay and opens it', async () => {
    const { provider } = fakeAuth(session('tok-1'))
    const made = { id: '33333333-3333-4333-8333-cccccccccccc', title: 'Fresh', role: 'owner' }
    const f = stubFetch((req) =>
      req.method === 'POST' ? jsonRes(201, made) : jsonRes(200, { workspaces: [] }),
    )
    mount(provider, f.impl)
    fireEvent.change(await screen.findByLabelText('New workspace title'), { target: { value: 'Fresh' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    expect(await screen.findByText('Fresh')).toBeTruthy() // the header title of the opened workspace
    await screen.findByLabelText('Add task to To Do')
    expect(f.calls.some((c) => c.method === 'POST' && c.auth === 'Bearer tok-1')).toBe(true)
  })

  it('goes back to the list and signs out', async () => {
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch(listOK).impl)
    fireEvent.click(await screen.findByText('Team board'))
    await screen.findByLabelText('Add task to To Do')
    fireEvent.click(screen.getByRole('button', { name: '← Workspaces' }))
    expect(await screen.findByText('Your workspaces')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy()
    expect(provider.signOut).toHaveBeenCalled()
  })
})

describe('when the relay is not happy', () => {
  it('asks for a new sign-in when a refresh does not fix a 401', async () => {
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch(() => jsonRes(401, 'no')).impl)
    expect((await screen.findByRole('alert')).textContent).toMatch(/no longer accepts your sign-in/i)
    expect(provider.refresh).toHaveBeenCalledTimes(1)
  })

  it('falls back to the last known list when the relay is unreachable (offline-first)', async () => {
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch(listOK).impl)
    await screen.findByText('Team board') // caches the list
    cleanup()

    const down = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch
    mount(provider, down)
    expect(await screen.findByText('Team board')).toBeTruthy()
    expect(screen.getByText(/list from your last visit/)).toBeTruthy()
    // and the viewer role survives offline, so the UI stays read-only
    fireEvent.click(screen.getByText('Shared read-only'))
    await screen.findByLabelText('Kanban board')
    expect(screen.getByText('Read only (viewer)')).toBeTruthy()
  })

  it('shows an error with a retry when the relay is down and nothing is cached', async () => {
    const { provider } = fakeAuth(session('tok-1'))
    const down = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch
    mount(provider, down)
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not reach the relay/)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('never mixes one person\'s cached list into another\'s', async () => {
    const one = fakeAuth(session('tok-1', 'user-1'))
    mount(one.provider, stubFetch(listOK).impl)
    await screen.findByText('Team board')
    cleanup()

    const two = fakeAuth(session('tok-9', 'user-2'))
    mount(two.provider, (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch)
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not reach the relay/)
    expect(screen.queryByText('Team board')).toBeNull()
  })
})

describe('sharing from the app', () => {
  const O = { id: '33333333-3333-4333-8333-cccccccccccc', title: 'Mine', role: 'owner' }

  it('lets an owner open People, invite someone with the session token, and close the panel', async () => {
    const { provider } = fakeAuth(session('tok-1', 'u-owner'))
    const f = stubFetch((req) => {
      if (req.path === '/api/workspaces') return jsonRes(200, { workspaces: [O] })
      if (req.path === `/api/workspaces/${O.id}/members`) {
        return jsonRes(200, { members: [{ user_id: 'u-owner', email: 'person@example.test', role: 'owner' }], invites: [] })
      }
      if (req.path === `/api/workspaces/${O.id}/invites` && req.method === 'POST') return jsonRes(201, { email: 'x', role: 'viewer' })
      return jsonRes(404, 'nope')
    })
    mount(provider, f.impl)
    fireEvent.click(await screen.findByText('Mine'))
    fireEvent.click(await screen.findByRole('button', { name: 'People' }))

    await screen.findByRole('list', { name: 'Members' })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'friend@example.test' } })
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'viewer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }))
    await waitFor(() => expect(f.calls.some((c) => c.method === 'POST' && c.path === `/api/workspaces/${O.id}/invites`)).toBe(true))
    expect(f.calls.find((c) => c.method === 'POST')!.auth).toBe('Bearer tok-1')

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows an editor the member list without any way to change it', async () => {
    const { provider } = fakeAuth(session('tok-1', 'u-ed'))
    const f = stubFetch((req) =>
      req.path === '/api/workspaces'
        ? jsonRes(200, { workspaces: [A] })
        : jsonRes(200, { members: [{ user_id: 'u-ed', role: 'editor' }, { user_id: 'u-o', email: 'o@example.test', role: 'owner' }], invites: [] }),
    )
    mount(provider, f.impl)
    fireEvent.click(await screen.findByText('Team board'))
    fireEvent.click(await screen.findByRole('button', { name: 'People' }))
    await screen.findByRole('list', { name: 'Members' })
    expect(screen.queryByRole('button', { name: 'Invite' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })
})

describe('when the relay changes our access while a workspace is open', () => {
  const closeLatest = (code: number) => {
    const ws = FakeWS.instances[FakeWS.instances.length - 1]
    act(() => {
      ;(ws.onclose as (e: { code: number; reason: string; wasClean: boolean }) => void)({ code, reason: 'x', wasClean: true })
    })
  }

  it('re-reads the workspace list quietly when the token changes (an invite may now be claimable), without a loading flash', async () => {
    let list: unknown[] = [V]
    const { provider, emit } = fakeAuth(session('tok-1'))
    const f = stubFetch((req) => (req.path === '/api/workspaces' ? jsonRes(200, { workspaces: list }) : jsonRes(404, 'nope')))
    mount(provider, f.impl)
    await screen.findByText('Shared read-only')
    expect(screen.queryByText('Team board')).toBeNull()
    const before = f.calls.length

    list = [V, A] // the invite got claimed on the relay
    act(() => emit(session('tok-1'))) // the same token again: nothing to re-read
    await new Promise((r) => setTimeout(r, 30))
    expect(f.calls.length).toBe(before)

    act(() => emit(session('tok-2')))
    expect(screen.queryByText(/Loading your workspaces/)).toBeNull() // quiet: the list stays on screen
    await screen.findByText('Team board')
    expect(f.calls.at(-1)?.auth).toBe('Bearer tok-2')
  })

  it('keeps the list on screen when a quiet re-read fails', async () => {
    let fail = false
    const { provider, emit } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch((req) => (fail ? jsonRes(503, 'down') : req.path === '/api/workspaces' ? jsonRes(200, { workspaces: [A, V] }) : jsonRes(404, 'nope'))).impl)
    await screen.findByText('Team board')
    fail = true
    act(() => emit(session('tok-2')))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByText('Team board')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('ignores a slow, older re-read that finishes after a newer one (no stale list)', async () => {
    let release: (r: Response) => void = () => {}
    const slow = new Promise<Response>((res) => (release = res))
    const { provider, emit } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch((req) => {
      if (req.path !== '/api/workspaces') return jsonRes(404, 'nope')
      if (req.auth === 'Bearer tok-2') return slow // the older read: still in flight
      if (req.auth === 'Bearer tok-3') return jsonRes(200, { workspaces: [V, A] }) // the newer read: already answered
      return jsonRes(200, { workspaces: [V] })
    }).impl)
    await screen.findByText('Shared read-only')

    act(() => emit(session('tok-2')))
    act(() => emit(session('tok-3')))
    await screen.findByText('Team board') // the newer answer is on screen
    release(jsonRes(200, { workspaces: [V] })) // now the older, outdated answer arrives
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByText('Team board')).toBeTruthy() // and does not overwrite it
  })

  it('re-reads the list when the tab regains focus (the owner may have invited or removed us meanwhile)', async () => {
    let list: unknown[] = [V]
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch((req) => (req.path === '/api/workspaces' ? jsonRes(200, { workspaces: list }) : jsonRes(404, 'nope'))).impl)
    await screen.findByText('Shared read-only')
    list = [V, A]
    act(() => { window.dispatchEvent(new Event('focus')) })
    await screen.findByText('Team board')
  })

  it('starts the signed-in view afresh when a different person signs in (no old notice or open workspace)', async () => {
    let list: unknown[] = [A, V]
    const { provider, emit } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch((req) => (req.path === '/api/workspaces' ? jsonRes(200, { workspaces: list }) : jsonRes(404, 'nope'))).impl)
    fireEvent.click(await screen.findByText('Team board'))
    await screen.findByLabelText('Add task to To Do')
    await waitFor(() => expect(FakeWS.instances.length).toBeGreaterThan(0))
    list = [V]
    closeLatest(4403)
    await screen.findByText(/Your access to "Team board" was removed/)

    list = [{ id: '33333333-3333-4333-8333-cccccccccccc', title: 'Carol\'s own', role: 'owner' }]
    act(() => emit(session('tok-c', 'user-2')))
    await screen.findByText("Carol's own")
    expect(screen.queryByText(/was removed/)).toBeNull() // the first person's notice is gone
  })

  it('does not carry an open workspace over to a different person', async () => {
    const { provider, emit } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch(listOK).impl)
    fireEvent.click(await screen.findByText('Team board'))
    await screen.findByLabelText('Add task to To Do')
    act(() => emit(session('tok-c', 'user-2')))
    await screen.findByText('Shared read-only') // back on the picker, not still inside user-1's workspace
    expect(screen.queryByLabelText('Add task to To Do')).toBeNull()
  })

  it('leaves the workspace with a clear notice when the owner removes us (4403), and stops offering it', async () => {
    let list: unknown[] = [A, V]
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch((req) => (req.path === '/api/workspaces' ? jsonRes(200, { workspaces: list }) : jsonRes(404, 'nope'))).impl)
    fireEvent.click(await screen.findByText('Team board'))
    await screen.findByLabelText('Add task to To Do')
    await waitFor(() => expect(FakeWS.instances.length).toBeGreaterThan(0))

    list = [V] // what the relay now says
    closeLatest(4403)
    await screen.findByText(/Your access to "Team board" was removed/)
    await screen.findByText('Shared read-only') // back on the picker
    expect(screen.queryByText('Team board')).toBeNull()
    expect(JSON.parse(localStorage.getItem('edgesync.workspaces.user-1') ?? '[]').map((w: { id: string }) => w.id)).not.toContain(A.id)

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText(/was removed/)).toBeNull()
  })

  it('does not offer a removed workspace from the offline cache when the relay cannot be reached afterwards', async () => {
    let down = false
    const { provider } = fakeAuth(session('tok-1'))
    mount(
      provider,
      stubFetch((req) => {
        if (down) throw new TypeError('Failed to fetch')
        return req.path === '/api/workspaces' ? jsonRes(200, { workspaces: [A, V] }) : jsonRes(404, 'nope')
      }).impl,
    )
    fireEvent.click(await screen.findByText('Team board'))
    await screen.findByLabelText('Add task to To Do')
    await waitFor(() => expect(FakeWS.instances.length).toBeGreaterThan(0))

    down = true
    closeLatest(4403)
    await screen.findByText(/Your access to "Team board" was removed/)
    await screen.findByText('Shared read-only') // still listed from the cache
    expect(screen.queryByText('Team board', { selector: '.picker-item *, .picker-item' })).toBeNull()
  })

  it('re-reads the role after a role change (4402) and reopens the workspace read-only on a new connection', async () => {
    let role = 'editor'
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch((req) => (req.path === '/api/workspaces' ? jsonRes(200, { workspaces: [{ ...A, role }] }) : jsonRes(404, 'nope'))).impl)
    fireEvent.click(await screen.findByText('Team board'))
    const input = await screen.findByLabelText('Add task to To Do')
    expect((input as HTMLInputElement).disabled).toBe(false)
    await waitFor(() => expect(FakeWS.instances.length).toBeGreaterThan(0))
    const before = FakeWS.instances.length

    role = 'viewer'
    closeLatest(4402)
    await waitFor(() => expect((screen.getByLabelText('Add task to To Do') as HTMLInputElement).disabled).toBe(true))
    expect(screen.getByText('Read only (viewer)')).toBeTruthy()
    await waitFor(() => expect(FakeWS.instances.length).toBeGreaterThan(before)) // a fresh connection under the new role
  })

  it('goes back to the list with a notice when the role changed but the relay cannot be asked', async () => {
    let offline = false
    const { provider } = fakeAuth(session('tok-1'))
    mount(
      provider,
      stubFetch((req) => {
        if (offline) throw new TypeError('Failed to fetch')
        return req.path === '/api/workspaces' ? jsonRes(200, { workspaces: [A] }) : jsonRes(404, 'nope')
      }).impl,
    )
    fireEvent.click(await screen.findByText('Team board'))
    await screen.findByLabelText('Add task to To Do')
    await waitFor(() => expect(FakeWS.instances.length).toBeGreaterThan(0))
    offline = true
    closeLatest(4402)
    await screen.findByText(/Your role in "Team board" changed/)
  })

  it('ignores an access change that arrives after the person already left the workspace', async () => {
    const { provider } = fakeAuth(session('tok-1'))
    mount(provider, stubFetch(listOK).impl)
    fireEvent.click(await screen.findByText('Team board'))
    await screen.findByLabelText('Add task to To Do')
    await waitFor(() => expect(FakeWS.instances.length).toBeGreaterThan(0))
    const ws = FakeWS.instances[FakeWS.instances.length - 1]
    fireEvent.click(screen.getByRole('button', { name: /Workspaces/ }))
    await screen.findByText('Shared read-only')
    act(() => {
      ;(ws.onclose as (e: { code: number; reason: string; wasClean: boolean }) => void)?.({ code: 4403, reason: 'x', wasClean: true })
    })
    expect(screen.queryByText(/was removed/)).toBeNull()
  })
})
