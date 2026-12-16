// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, SessionExpiredError, type People, type Role, type WorkspaceApi } from '../api/workspaces.ts'
import { SharePanel } from './SharePanel.tsx'

afterEach(cleanup)

const PEOPLE: People = {
  members: [
    { userId: 'u-owner', email: 'owner@example.test', role: 'owner' },
    { userId: 'u-ed-0001', email: 'ed@example.test', role: 'editor' },
    { userId: 'u-no-email', email: null, role: 'viewer' },
  ],
  invites: [{ email: 'pending@example.test', role: 'viewer' }],
}

function fakeApi(over: Partial<WorkspaceApi> = {}) {
  const api = {
    list: vi.fn(),
    create: vi.fn(),
    people: vi.fn().mockResolvedValue(PEOPLE),
    invite: vi.fn().mockResolvedValue(undefined),
    withdrawInvite: vi.fn().mockResolvedValue(undefined),
    setRole: vi.fn().mockResolvedValue(undefined),
    removeMember: vi.fn().mockResolvedValue(undefined),
    ...over,
  } satisfies WorkspaceApi
  return api
}

function setup(role: Role, over: Partial<WorkspaceApi> = {}, userId = 'u-owner') {
  const api = fakeApi(over)
  const onSessionExpired = vi.fn()
  const onClose = vi.fn()
  render(<SharePanel api={api} workspaceId="w1" userId={userId} role={role} onClose={onClose} onSessionExpired={onSessionExpired} />)
  return { api, onSessionExpired, onClose }
}

describe('SharePanel', () => {
  it('lets the owner see invites, change roles and remove, but never offers to touch the owner row', async () => {
    setup('owner')
    const members = within(await screen.findByRole('list', { name: 'Members' }))
    expect(members.getByText('owner@example.test')).toBeTruthy()
    expect(members.getByText('(you)')).toBeTruthy()
    expect(members.getByText('u-no-ema…')).toBeTruthy() // no email known: a short id, not a blank
    expect(members.getAllByRole('button', { name: 'Remove' })).toHaveLength(2) // not for the owner row
    expect(screen.getByText('pending@example.test')).toBeTruthy()
  })

  it('shows an editor the member list only: no invites, no controls, no form', async () => {
    setup('editor', {}, 'u-ed-0001')
    await screen.findByRole('list', { name: 'Members' })
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Invite' })).toBeNull()
    expect(screen.queryByText('Pending invites')).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('sends an invite with the chosen role, clears the field and reloads', async () => {
    const { api } = setup('owner')
    await screen.findByRole('button', { name: 'Invite' })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: ' new@example.test ' } })
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'viewer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }))
    await waitFor(() => expect(api.invite).toHaveBeenCalledWith('w1', 'new@example.test', 'viewer'))
    await waitFor(() => expect(api.people).toHaveBeenCalledTimes(2))
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('')
  })

  it('does not send an empty invite', async () => {
    const { api } = setup('owner')
    const btn = await screen.findByRole('button', { name: 'Invite' })
    expect((btn as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(btn.closest('form')!)
    expect(api.invite).not.toHaveBeenCalled()
  })

  it('changes a role, removes a member and withdraws an invite through the API', async () => {
    const { api } = setup('owner')
    const select = await screen.findByLabelText('Role of ed@example.test')
    fireEvent.change(select, { target: { value: 'viewer' } })
    await waitFor(() => expect(api.setRole).toHaveBeenCalledWith('w1', 'u-ed-0001', 'viewer'))
    fireEvent.click(within(screen.getByRole('list', { name: 'Members' })).getAllByRole('button', { name: 'Remove' })[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, remove' }))
    await waitFor(() => expect(api.removeMember).toHaveBeenCalledWith('w1', 'u-ed-0001'))
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
    await waitFor(() => expect(api.withdrawInvite).toHaveBeenCalledWith('w1', 'pending@example.test'))
  })

  it('shows the relay\'s refusal and stays usable', async () => {
    const { api } = setup('owner', { invite: vi.fn().mockRejectedValue(new ApiError(409, 'that person already has access')) })
    await screen.findByRole('button', { name: 'Invite' })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'dup@example.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }))
    expect((await screen.findByRole('alert')).textContent).toBe('that person already has access')
    expect(api.invite).toHaveBeenCalledTimes(1)
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('dup@example.test') // not lost
  })

  it('says a connection is needed when the relay cannot be reached', async () => {
    setup('owner', { people: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) })
    expect((await screen.findByRole('alert')).textContent).toMatch(/connection/)
  })

  it('hands an expired session to the app instead of showing an error', async () => {
    const { onSessionExpired } = setup('owner', { people: vi.fn().mockRejectedValue(new SessionExpiredError()) })
    await waitFor(() => expect(onSessionExpired).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('picks up a change made while the panel is open (an invite claimed by someone else) without being reopened', async () => {
    const claimed: People = {
      members: [...PEOPLE.members, { userId: 'u-new-0001', email: 'pending@example.test', role: 'viewer' }],
      invites: [],
    }
    const people = vi.fn().mockResolvedValueOnce(PEOPLE).mockResolvedValue(claimed)
    const api = fakeApi({ people })
    render(<SharePanel api={api} workspaceId="w1" userId="u-owner" role="owner" onClose={vi.fn()} onSessionExpired={vi.fn()} refreshMs={20} />)
    expect(await screen.findByText('Pending invites')).toBeTruthy()
    // the invite was claimed by someone else: the row moves from "pending" to the member list on its own
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Members' })).getByText('pending@example.test')).toBeTruthy())
    expect(screen.queryByRole('list', { name: 'Pending invites' })).toBeNull()
  })

  it('keeps the list on screen and shows no error when a quiet refresh fails', async () => {
    const people = vi.fn().mockResolvedValueOnce(PEOPLE).mockRejectedValue(new Error('offline'))
    render(<SharePanel api={fakeApi({ people })} workspaceId="w1" userId="u-owner" role="owner" onClose={vi.fn()} onSessionExpired={vi.fn()} refreshMs={20} />)
    await screen.findByText('pending@example.test')
    await waitFor(() => expect(people.mock.calls.length).toBeGreaterThan(2))
    expect(screen.getByText('pending@example.test')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('hands an expired session to the app when a quiet refresh finds it expired', async () => {
    const people = vi.fn().mockResolvedValueOnce(PEOPLE).mockRejectedValue(new SessionExpiredError())
    const onSessionExpired = vi.fn()
    render(<SharePanel api={fakeApi({ people })} workspaceId="w1" userId="u-owner" role="owner" onClose={vi.fn()} onSessionExpired={onSessionExpired} refreshMs={20} />)
    await waitFor(() => expect(onSessionExpired).toHaveBeenCalled())
  })

  it('does not refresh while an action is running, and stops refreshing when closed', async () => {
    let release: () => void = () => {}
    const removeMember = vi.fn().mockReturnValue(new Promise<void>((res) => (release = res)))
    const people = vi.fn().mockResolvedValue(PEOPLE)
    const { unmount } = render(<SharePanel api={fakeApi({ people, removeMember })} workspaceId="w1" userId="u-owner" role="owner" onClose={vi.fn()} onSessionExpired={vi.fn()} refreshMs={20} />)
    const members = within(await screen.findByRole('list', { name: 'Members' }))
    fireEvent.click(members.getAllByRole('button', { name: 'Remove' })[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, remove' }))
    await waitFor(() => expect(removeMember).toHaveBeenCalled())
    const during = people.mock.calls.length
    await new Promise((r) => setTimeout(r, 120))
    expect(people.mock.calls.length).toBe(during) // paused while the removal is in flight
    release()
    await waitFor(() => expect(people.mock.calls.length).toBeGreaterThan(during))
    unmount()
    const after = people.mock.calls.length
    await new Promise((r) => setTimeout(r, 120))
    expect(people.mock.calls.length).toBe(after) // no timer left behind
  })

  it('does not claim that removal waits for a reconnect (it ends the open connection)', async () => {
    setup('owner')
    await screen.findByRole('button', { name: 'Invite' })
    expect(document.body.textContent).not.toMatch(/next restarts|not instantly/)
    expect(document.body.textContent).toMatch(/ends their open connection within a few seconds/)
  })

  it('asks before removing someone: one click only asks, Cancel and Escape back out, a second click removes', async () => {
    const { api } = setup('owner')
    const rows = () => within(screen.getByRole('list', { name: 'Members' }))
    await screen.findByRole('list', { name: 'Members' })

    fireEvent.click(rows().getAllByRole('button', { name: 'Remove' })[0])
    expect(screen.getByText('Remove them?')).toBeTruthy()
    expect(api.removeMember).not.toHaveBeenCalled() // the first click only asks

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Remove them?')).toBeNull()
    expect(rows().getAllByRole('button', { name: 'Remove' })).toHaveLength(2) // back to normal

    fireEvent.click(rows().getAllByRole('button', { name: 'Remove' })[0])
    fireEvent.keyDown(screen.getByRole('group', { name: /Confirm removing/ }), { key: 'Escape' })
    expect(screen.queryByText('Remove them?')).toBeNull()
    expect(api.removeMember).not.toHaveBeenCalled()

    fireEvent.click(rows().getAllByRole('button', { name: 'Remove' })[1])
    expect(screen.getByRole('group', { name: 'Confirm removing u-no-ema…' })).toBeTruthy() // names who is being removed
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove' }))
    await waitFor(() => expect(api.removeMember).toHaveBeenCalledWith('w1', 'u-no-email'))
    expect(api.removeMember).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByText('Remove them?')).toBeNull())
  })

  it('asks about one person at a time', async () => {
    setup('owner')
    const rows = within(await screen.findByRole('list', { name: 'Members' }))
    fireEvent.click(rows.getAllByRole('button', { name: 'Remove' })[0])
    fireEvent.click(rows.getAllByRole('button', { name: 'Remove' })[0]) // the other person's Remove (the first is now the confirm group)
    expect(screen.getAllByText('Remove them?')).toHaveLength(1)
  })

  it('shows the signed-in person their own email on their own row (the owner row has none), not other people\'s', async () => {
    const people = vi.fn().mockResolvedValue({
      members: [
        { userId: 'u-owner', email: null, role: 'owner' },
        { userId: 'u-ed-0001', email: null, role: 'editor' },
      ],
      invites: [],
    })
    render(<SharePanel api={fakeApi({ people })} workspaceId="w1" userId="u-owner" email="me@example.test" role="owner" onClose={vi.fn()} onSessionExpired={vi.fn()} />)
    const members = within(await screen.findByRole('list', { name: 'Members' }))
    expect(members.getByText('me@example.test')).toBeTruthy()
    expect(members.getByText('(you)')).toBeTruthy()
    expect(members.getByText('u-ed-000…')).toBeTruthy() // someone else with no email stays a short id
    expect(members.getByLabelText('Role of u-ed-000…')).toBeTruthy()
  })

  it('prefers the relay\'s email over the session email, and falls back to the short id without either', async () => {
    const people = vi.fn().mockResolvedValue({ members: [{ userId: 'u-owner', email: 'stored@example.test', role: 'owner' }], invites: [] })
    const { unmount } = render(<SharePanel api={fakeApi({ people })} workspaceId="w1" userId="u-owner" email="me@example.test" role="owner" onClose={vi.fn()} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('stored@example.test')).toBeTruthy()
    unmount()
    render(<SharePanel api={fakeApi({ people: vi.fn().mockResolvedValue({ members: [{ userId: 'u-owner', email: null, role: 'owner' }], invites: [] }) })} workspaceId="w1" userId="u-owner" email={null} role="owner" onClose={vi.fn()} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('u-owner…')).toBeTruthy()
  })

  it('closes', async () => {
    const { onClose } = setup('owner')
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })
})
