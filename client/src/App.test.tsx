// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App.tsx'
import { destroyAllWorkspaces } from './crdt/registry.ts'

afterEach(async () => {
  cleanup()
  await destroyAllWorkspaces()
  vi.unstubAllGlobals()
})

describe('App (end-to-end, local-first, jsdom + fake-indexeddb)', () => {
  it('keeps tasks and notes after a full teardown and remount (simulated refresh)', async () => {
    // Fresh database for this test file run.
    indexedDB.deleteDatabase('edgesync:ws:local-workspace')

    render(<App />)
    const input = await screen.findByLabelText('Add task to To Do')
    fireEvent.change(input, { target: { value: 'Survive a refresh' } })
    fireEvent.submit(input.closest('form')!)
    fireEvent.change(screen.getByLabelText('Technical notes (Markdown)'), {
      target: { value: '# Offline notes' },
    })
    expect(screen.getByText('Saving…')).toBeTruthy()

    // The label flips to "Saved" only after doc.ts re-reads IndexedDB and matches it.
    await screen.findByText('Saved on this device', {}, { timeout: 3000 })

    // "Refresh": destroy every doc and connection, unmount the React tree.
    cleanup()
    await destroyAllWorkspaces()

    render(<App />)
    expect(await screen.findByText('Survive a refresh')).toBeTruthy()
    expect((screen.getByLabelText('Technical notes (Markdown)') as HTMLTextAreaElement).value).toBe('# Offline notes')
  })

  it('shows a loading state, then the workspace', async () => {
    render(<App />)
    expect(screen.getByText(/Loading your workspace/)).toBeTruthy()
    expect(await screen.findByLabelText('Kanban board')).toBeTruthy()
  })

  it('warns instead of claiming "saved" when IndexedDB is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined)
    render(<App />)
    await screen.findByLabelText('Add task to To Do')
    expect(screen.getByText('Not saved: storage unavailable')).toBeTruthy()
    expect(screen.getByText(/changes will be lost/)).toBeTruthy()
    expect(screen.queryByText('Saved on this device')).toBeNull()
  })
})
