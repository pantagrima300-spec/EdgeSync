// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MergeSummary } from '../crdt/mergeDigest.ts'
import { MergeSummaryBanner } from './MergeSummaryBanner.tsx'

afterEach(cleanup)
const base: MergeSummary = { remote: { added: 0, removed: 0, moved: 0, renamed: 0, notes: false }, remoteTotal: 0, mine: 0, both: [] }
const region = () => screen.getByRole('status')

describe('MergeSummaryBanner', () => {
  it('lists what others changed, in plain words, and says nothing was overwritten when nothing clashed', () => {
    render(<MergeSummaryBanner onDismiss={() => {}} summary={{ ...base, remote: { added: 2, moved: 1, renamed: 1, removed: 1, notes: true }, remoteTotal: 6 }} />)
    expect(region().textContent).toContain('6 changes from others: 2 added, 1 moved, 1 renamed, 1 removed, notes edited.')
    expect(region().textContent).toContain('Nothing was changed on both sides, so nothing was overwritten.')
  })

  it('uses singular and plural correctly', () => {
    const { rerender } = render(<MergeSummaryBanner onDismiss={() => {}} summary={{ ...base, mine: 1 }} />)
    expect(region().textContent).toContain('Your 1 offline change was sent.')
    rerender(<MergeSummaryBanner onDismiss={() => {}} summary={{ ...base, mine: 3, remoteTotal: 1, remote: { ...base.remote, added: 1 } }} />)
    expect(region().textContent).toContain('Your 3 offline changes were sent.')
    expect(region().textContent).toContain('1 change from others: 1 added.')
  })

  it('lists changes on both sides and explains overwriting only when a field was overwritten', () => {
    const { rerender } = render(
      <MergeSummaryBanner onDismiss={() => {}} summary={{ ...base, mine: 1, both: [{ label: 'Task A', detail: 'Renamed on both sides. Everyone now sees “B”; the other name was overwritten.' }] }} />,
    )
    expect(region().textContent).toContain('Changed on both sides (1):')
    expect(region().textContent).toContain('Task A')
    expect(region().textContent).toContain('one value wins on every device')
    rerender(<MergeSummaryBanner onDismiss={() => {}} summary={{ ...base, mine: 1, both: [{ label: 'Notes', detail: 'Edited on both sides. Both edits are kept (text merges per character).' }] }} />)
    expect(region().textContent).not.toContain('one value wins')
  })

  it('renders task names and details as plain text, never as HTML', () => {
    render(<MergeSummaryBanner onDismiss={() => {}} summary={{ ...base, both: [{ label: '<img id="x" src=x>', detail: '<b id="y">hi</b>' }] }} />)
    expect(document.querySelector('#x')).toBeNull()
    expect(document.querySelector('#y')).toBeNull()
    expect(region().textContent).toContain('<img id="x" src=x>')
  })

  it('Dismiss calls back', () => {
    const onDismiss = vi.fn()
    render(<MergeSummaryBanner onDismiss={onDismiss} summary={{ ...base, mine: 1 }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})
