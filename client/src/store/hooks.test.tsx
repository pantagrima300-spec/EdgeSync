// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { StrictMode, type ReactNode } from 'react'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { createReplica } from '../test/helpers.ts'
import { tick } from '../test/helpers.ts'
import { acquireWorkspace, DESTROY_GRACE_MS, destroyAllWorkspaces, releaseWorkspace } from '../crdt/registry.ts'
import type { Task } from '../crdt/schema.ts'
import { addTask, moveTask, updateTitle } from '../crdt/tasks.ts'
import { reuseUnchangedTasks, useTasks } from './useTasks.ts'
import { useYMap } from './useYMap.ts'
import { useYText } from './useYText.ts'
import { useIsHydrated, useStorageState, useWorkspace } from './useWorkspace.ts'

afterEach(async () => {
  cleanup()
  await destroyAllWorkspaces()
  vi.restoreAllMocks()
})

const StrictWrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>

describe('useYText', () => {
  it('shows the current text and follows changes', () => {
    const { notes } = createReplica()
    notes.insert(0, 'hello')
    const { result } = renderHook(() => useYText(notes))
    expect(result.current).toBe('hello')
    act(() => notes.insert(5, ' world'))
    expect(result.current).toBe('hello world')
  })

  it('does not re-render for changes to other shared types', () => {
    const { doc, notes, tasks } = createReplica()
    let renders = 0
    renderHook(() => {
      renders++
      return useYText(notes)
    })
    const before = renders
    act(() => {
      addTask(tasks, { title: 'unrelated', column: 'todo' })
      doc.getMap('other').set('k', 1)
    })
    expect(renders).toBe(before)
  })

  it('removes exactly the observer it added on unmount', () => {
    const { notes } = createReplica()
    const observe = vi.spyOn(notes, 'observe')
    const unobserve = vi.spyOn(notes, 'unobserve')
    const { unmount } = renderHook(() => useYText(notes))
    expect(observe).toHaveBeenCalledTimes(1)
    unmount()
    expect(unobserve).toHaveBeenCalledTimes(1)
    expect(unobserve.mock.calls[0][0]).toBe(observe.mock.calls[0][0])
  })

  it('returns an empty string while the text is not yet available', () => {
    const { result } = renderHook(() => useYText(null))
    expect(result.current).toBe('')
  })
})

describe('useYMap / useTasks', () => {
  it('re-renders when a NESTED task field changes (observeDeep), not just on add/remove', () => {
    const { tasks } = createReplica()
    const id = addTask(tasks, { title: 'old', column: 'todo' })
    const { result } = renderHook(() => useTasks(tasks))
    expect(result.current[0].title).toBe('old')
    act(() => updateTitle(tasks, id, 'new'))
    expect(result.current[0].title).toBe('new')
    act(() => moveTask(tasks, id, 'done'))
    expect(result.current[0].column).toBe('done')
  })

  it('keeps the object identity of unchanged tasks, so memoized cards skip rendering', () => {
    const { tasks } = createReplica()
    const a = addTask(tasks, { title: 'a', column: 'todo' })
    addTask(tasks, { title: 'b', column: 'todo' })
    const { result } = renderHook(() => useTasks(tasks))
    const [firstA, firstB] = result.current
    act(() => updateTitle(tasks, a, 'a2'))
    const [secondA, secondB] = result.current
    expect(secondA).not.toBe(firstA)
    expect(secondB).toBe(firstB)
  })

  it('returns the same array reference when re-rendered with no change', () => {
    const { tasks } = createReplica()
    addTask(tasks, { title: 'a', column: 'todo' })
    const { result, rerender } = renderHook(() => useTasks(tasks))
    const first = result.current
    rerender()
    expect(result.current).toBe(first)
  })

  it('unsubscribes its deep observer on unmount', () => {
    const { tasks } = createReplica()
    const observe = vi.spyOn(tasks, 'observeDeep')
    const unobserve = vi.spyOn(tasks, 'unobserveDeep')
    const { unmount } = renderHook(() => useTasks(tasks))
    unmount()
    expect(unobserve.mock.calls[0][0]).toBe(observe.mock.calls[0][0])
    expect(observe).toHaveBeenCalledTimes(1)
  })

  it('returns the empty fallback for a null map', () => {
    const EMPTY: number[] = []
    const { result } = renderHook(() => useYMap<unknown, number[]>(null, () => [1], EMPTY))
    expect(result.current).toBe(EMPTY)
  })

  it('reuseUnchangedTasks keeps previous references where equal', () => {
    const t = (id: string, title: string): Task => ({
      id, title, column: 'todo', order: 1, createdAt: 1, updatedAt: 1,
    })
    const prev = [t('a', 'x'), t('b', 'y')]
    expect(reuseUnchangedTasks(prev, [t('a', 'x'), t('b', 'y')])).toBe(prev)
    const next = reuseUnchangedTasks(prev, [t('a', 'x'), t('b', 'changed')])
    expect(next).not.toBe(prev)
    expect(next[0]).toBe(prev[0])
    expect(next[1]).not.toBe(prev[1])
  })
})

describe('useWorkspace lifecycle (React StrictMode)', () => {
  it('acquires one doc, hydrates, reports saved, and destroys after unmount', async () => {
    const { result, unmount } = renderHook(
      () => {
        const handle = useWorkspace('hook-ws')
        return { handle, hydrated: useIsHydrated(handle), storage: useStorageState(handle) }
      },
      { wrapper: StrictWrapper },
    )

    expect(result.current.hydrated).toBe(false) // first render: no doc yet
    await waitFor(() => expect(result.current.hydrated).toBe(true))
    await waitFor(() => expect(result.current.storage.status).toBe('saved'))

    const handle = result.current.handle!
    // StrictMode ran mount -> cleanup -> mount, but the registry handed back ONE doc.
    expect(acquireWorkspace('hook-ws')).toBe(handle)
    releaseWorkspace('hook-ws')

    unmount()
    await tick(DESTROY_GRACE_MS + 100)
    expect(handle.doc.isDestroyed).toBe(true)
  })

  it('switching workspace id releases the old doc and acquires the new one', async () => {
    const { result, rerender } = renderHook(({ id }) => useWorkspace(id), {
      initialProps: { id: 'ws-one' },
    })
    await waitFor(() => expect(result.current).not.toBeNull())
    const first = result.current!
    rerender({ id: 'ws-two' })
    await waitFor(() => expect(result.current?.workspaceId).toBe('ws-two'))
    await tick(DESTROY_GRACE_MS + 100)
    expect(first.doc.isDestroyed).toBe(true)
    expect(result.current!.doc.isDestroyed).toBe(false)
  })

  it('useIsHydrated stays stable (one flip) while storage flips unsaved/saved', async () => {
    let renders = 0
    const { result } = renderHook(() => {
      renders++
      const handle = useWorkspace('hook-ws-flip')
      return { handle, hydrated: useIsHydrated(handle) }
    })
    await waitFor(() => expect(result.current.hydrated).toBe(true))
    const handle = result.current.handle!
    const settled = renders
    const task = new Y.Map<unknown>()
    act(() => {
      handle.tasks.set('x', task) // flips storage to unsaved, later saved
    })
    await waitFor(() => expect(handle.getStorageState().status).toBe('saved'))
    // Status changed twice, but this component only listens to the boolean.
    expect(renders).toBe(settled)
  })
})
