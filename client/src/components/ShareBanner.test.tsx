// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { destroyAllWorkspaces } from '../crdt/registry.ts'
import { PENDING_SHARE_KEY, readPendingShare } from '../share/shareTarget.ts'
import { WorkspaceView } from './WorkspaceView.tsx'

let n = 0
let WS = ''
const setShare = (title: string, shortened = false) => sessionStorage.setItem(PENDING_SHARE_KEY, JSON.stringify({ title, shortened }))

beforeEach(() => {
  sessionStorage.clear()
  WS = `22222222-2222-4222-8222-${String(++n).padStart(12, '0')}` // a fresh workspace per test: fake IndexedDB persists between tests
})
afterEach(async () => {
  cleanup()
  await destroyAllWorkspaces()
  sessionStorage.clear()
})

describe('Shared to EdgeSync banner in a workspace', () => {
  it('shows nothing when nothing was shared', async () => {
    render(<WorkspaceView workspaceId={WS} sync={false} />)
    await screen.findByLabelText('Add task to To Do')
    expect(screen.queryByLabelText('Shared to EdgeSync')).toBeNull()
  })

  it('shows the shared text, writes nothing until "Add", then adds it to To Do and clears the share', async () => {
    setShare('Read this https://a.test/x')
    render(<WorkspaceView workspaceId={WS} sync={false} />)
    const banner = await screen.findByLabelText('Shared to EdgeSync')
    expect(banner.textContent).toContain('Read this https://a.test/x')
    expect(screen.getAllByText('No tasks yet')).toHaveLength(3) // not added yet
    fireEvent.click(screen.getByRole('button', { name: 'Add to To Do' }))
    const card = await screen.findByText('Read this https://a.test/x', { selector: '.card *, .card' })
    expect(card.closest('.column')?.querySelector('h2')?.textContent).toMatch(/To Do/) // lands in To Do, not another column
    expect(screen.queryByLabelText('Shared to EdgeSync')).toBeNull()
    expect(readPendingShare()).toBeNull()
  })

  it('Dismiss removes the banner and the stored share without adding anything', async () => {
    setShare('Not wanted')
    render(<WorkspaceView workspaceId={WS} sync={false} />)
    await screen.findByLabelText('Shared to EdgeSync')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByLabelText('Shared to EdgeSync')).toBeNull()
    expect(readPendingShare()).toBeNull()
    expect(screen.getAllByText('No tasks yet')).toHaveLength(3)
  })

  it('in a read-only workspace there is no Add button and nothing can be written', async () => {
    setShare('Viewer share')
    render(<WorkspaceView workspaceId={WS} sync={false} readOnly />)
    const banner = await screen.findByLabelText('Shared to EdgeSync')
    expect(banner.textContent).toMatch(/read-only/)
    expect(screen.queryByRole('button', { name: 'Add to To Do' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy()
  })

  it('renders shared markup as plain text', async () => {
    setShare('<b id="x">bold</b>')
    render(<WorkspaceView workspaceId={WS} sync={false} />)
    const banner = await screen.findByLabelText('Shared to EdgeSync')
    expect(banner.querySelector('#x')).toBeNull()
    expect(banner.textContent).toContain('<b id="x">bold</b>')
  })

  it('mentions when the text was shortened', async () => {
    setShare('abc…', true)
    render(<WorkspaceView workspaceId={WS} sync={false} />)
    expect((await screen.findByLabelText('Shared to EdgeSync')).textContent).toMatch(/shortened/)
  })
})
