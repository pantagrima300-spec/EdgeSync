import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  openWorkspaceDoc,
  type PersistenceAdapter,
  type StorageStatus,
  type WorkspaceDoc,
} from './doc.ts'
import { tick, waitForStorage } from '../test/helpers.ts'

const open: WorkspaceDoc[] = []
const track = (handle: WorkspaceDoc) => (open.push(handle), handle)
const openTracked = (id: string, verifyDelayMs = 10) => track(openWorkspaceDoc(id, { verifyDelayMs }))
let counter = 0
const uniqueId = () => `ws-${Date.now()}-${counter++}`

afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.destroy()))
})

/** Test-only task write; the real API lives in tasks.ts. */
function putTask(handle: WorkspaceDoc, id: string, title: string) {
  const task = new Y.Map<unknown>()
  task.set('title', title)
  handle.tasks.set(id, task)
}

describe('persistence lifecycle', () => {
  it('restores tasks and notes after destroy + reopen, and only after hydration', async () => {
    const id = uniqueId()
    const first = openTracked(id)
    await first.whenHydrated
    putTask(first, 't1', 'write docs')
    first.notes.insert(0, 'hello offline')
    await waitForStorage(first, (s) => s.status === 'saved')
    await first.destroy()

    const second = openTracked(id)
    // Hydration is asynchronous: before it resolves the doc is still empty. This is why
    // initialization logic must wait; writing now would not see persisted data.
    expect(second.tasks.size).toBe(0)
    await second.whenHydrated

    expect(second.getStorageState().status).toBe('saved')
    expect(second.tasks.get('t1')?.get('title')).toBe('write docs')
    expect(second.notes.toString()).toBe('hello offline')
  })

  it('isolates workspaces from each other', async () => {
    const a = openTracked(uniqueId())
    const b = openTracked(uniqueId())
    await Promise.all([a.whenHydrated, b.whenHydrated])
    putTask(a, 't1', 'only in A')
    a.notes.insert(0, 'A notes')
    await waitForStorage(a, (s) => s.status === 'saved')

    const idB = b.workspaceId
    await b.destroy()
    const bAgain = openTracked(idB)
    await bAgain.whenHydrated
    expect(bAgain.tasks.size).toBe(0)
    expect(bAgain.notes.toString()).toBe('')
    expect(a.tasks.size).toBe(1)
  })

  it('rejects malformed workspace ids', () => {
    expect(() => openWorkspaceDoc('')).toThrow(/Invalid workspace id/)
    expect(() => openWorkspaceDoc('../evil')).toThrow(/Invalid workspace id/)
    expect(() => openWorkspaceDoc('a'.repeat(65))).toThrow(/Invalid workspace id/)
  })

  it('destroy is idempotent and releases a handle that never hydrated', async () => {
    const stuck: PersistenceAdapter = {
      ready: new Promise<void>(() => {}), // never settles
      origin: {},
      readPersistedUpdates: async () => [],
      destroy: async () => {},
    }
    const handle = track(openWorkspaceDoc(uniqueId(), { createPersistence: () => stuck }))
    await Promise.all([handle.destroy(), handle.destroy()])
    await expect(handle.whenHydrated).resolves.toBeUndefined() // must not hang
  })
})

describe('storage failure handling', () => {
  it('reports memory-only when persistence is unavailable, and the doc still works', async () => {
    const handle = track(openWorkspaceDoc(uniqueId(), { createPersistence: () => null }))
    await handle.whenHydrated
    expect(handle.getStorageState().status).toBe('memory-only')
    putTask(handle, 't1', 'volatile')
    await tick(30)
    expect(handle.getStorageState().status).toBe('memory-only') // never upgraded to saved
    expect(handle.tasks.size).toBe(1)
  })

  it('reports error when persistence throws on startup', async () => {
    const handle = track(
      openWorkspaceDoc(uniqueId(), {
        createPersistence: () => {
          throw new Error('SecurityError: storage blocked')
        },
      }),
    )
    await handle.whenHydrated
    const state = handle.getStorageState()
    expect(state.status).toBe('error')
    expect(state.detail).toMatch(/storage blocked/)
  })

  it('reports error when the database fails to open', async () => {
    const failing: PersistenceAdapter = {
      ready: Promise.reject(new Error('open failed')),
      origin: {},
      readPersistedUpdates: async () => [],
      destroy: async () => {},
    }
    failing.ready.catch(() => {})
    const handle = track(openWorkspaceDoc(uniqueId(), { createPersistence: () => failing }))
    await handle.whenHydrated
    expect(handle.getStorageState().status).toBe('error')
  })

  it('never reports saved when writes are silently lost', async () => {
    const lossy: PersistenceAdapter = {
      ready: Promise.resolve(),
      origin: {},
      readPersistedUpdates: async () => [], // nothing ever reaches "disk"
      destroy: async () => {},
    }
    const handle = track(
      openWorkspaceDoc(uniqueId(), { createPersistence: () => lossy, verifyDelayMs: 5 }),
    )
    await handle.whenHydrated
    const seen: StorageStatus[] = []
    handle.subscribeStorage(() => seen.push(handle.getStorageState().status))

    putTask(handle, 't1', 'will be lost')
    await waitForStorage(handle, (s) => s.status === 'error')

    expect(seen).toContain('unsaved')
    expect(seen).not.toContain('saved')
    expect(handle.getStorageState().detail).toMatch(/could not be confirmed/)
  })
})
