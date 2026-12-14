// The workspace document: a Y.Doc plus its local persistence.
//
// Rules for this file (and everything under src/crdt):
//   * No React imports. No network/WebSocket imports. M3 attaches a transport to
//     `handle.doc` from outside; this module never needs to change for that.
//   * Never write to the doc before `whenHydrated` resolves.
import * as Y from 'yjs'
import { IndexeddbPersistence } from 'y-indexeddb'
import { ROOT_NOTES, ROOT_TASKS, type TaskMap } from './schema.ts'

// ---------------------------------------------------------------- storage state

/**
 * What we can honestly say about local durability:
 *  hydrating   - still loading persisted data; do not edit yet
 *  unsaved     - hydrated, local edits exist that are not yet confirmed on disk
 *  saved       - confirmed: re-reading IndexedDB reproduces the live document
 *  memory-only - IndexedDB unavailable; edits will be LOST on refresh
 *  error       - storage failed to open, timed out, or a save could not be confirmed
 */
export type StorageStatus = 'hydrating' | 'unsaved' | 'saved' | 'memory-only' | 'error'

export interface StorageState {
  readonly status: StorageStatus
  readonly detail?: string
}

// ------------------------------------------------------------ persistence adapter

/** The small surface the doc needs from a persistence backend. Tests inject fakes. */
export interface PersistenceAdapter {
  /** Resolves once persisted state has been merged into the doc; rejects if storage failed. */
  readonly ready: Promise<void>
  /** Transaction origin of updates the adapter applies while loading (so we can ignore them). */
  readonly origin: unknown
  /** Reads every persisted update. Used only to verify saves. */
  readPersistedUpdates(): Promise<Uint8Array[]>
  destroy(): Promise<void>
}

/** Return null if persistence is unavailable; throw if it failed to start. */
export type PersistenceFactory = (name: string, doc: Y.Doc) => PersistenceAdapter | null

const OPEN_TIMEOUT_MS = 5000

export const createIndexedDbAdapter: PersistenceFactory = (name, doc) => {
  if (typeof indexedDB === 'undefined') return null

  // May throw synchronously (e.g. SecurityError when storage is blocked).
  const persistence = new IndexeddbPersistence(name, doc)
  let timer: ReturnType<typeof setTimeout> | undefined

  // y-indexeddb's own `whenSynced` NEVER rejects: if the database cannot be opened it
  // just never resolves. So we build our own `ready` with two failure paths:
  //  1. the (internal) `_db` open promise rejecting, 2. a timeout.
  const ready = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out opening local storage')), OPEN_TIMEOUT_MS)
    persistence.on('synced', () => {
      clearTimeout(timer)
      resolve()
    })
    const opening = (persistence as unknown as { _db?: Promise<unknown> })._db
    opening?.catch((err: unknown) => {
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error(String(err)))
    })
  })
  // The caller awaits `ready`, but if it is destroyed first nobody will; avoid a noisy
  // unhandled rejection from the timeout.
  ready.catch(() => {})

  return {
    ready,
    origin: persistence,
    readPersistedUpdates() {
      const db = persistence.db
      if (!db) return Promise.reject(new Error('Local database is not open'))
      return new Promise<Uint8Array[]>((resolve, reject) => {
        // Created AFTER the writes it must observe, on the same store: IndexedDB runs
        // overlapping transactions in creation order, so this read sees every earlier write.
        const request = db.transaction('updates', 'readonly').objectStore('updates').getAll()
        request.onsuccess = () => resolve(request.result as Uint8Array[])
        request.onerror = () => reject(request.error ?? new Error('Read failed'))
      })
    },
    destroy() {
      clearTimeout(timer)
      return persistence.destroy() // closes the DB; pending write transactions finish first
    },
  }
}

// ------------------------------------------------------------------ workspace doc

export interface WorkspaceDoc {
  readonly workspaceId: string
  readonly doc: Y.Doc
  readonly tasks: Y.Map<TaskMap>
  readonly notes: Y.Text
  /** Resolves (never rejects) when hydration finished OR failed OR the handle was destroyed.
   *  Check `getStorageState()` afterwards to learn which. */
  readonly whenHydrated: Promise<void>
  getStorageState(): StorageState
  /** Compatible with React's useSyncExternalStore. Returns an unsubscribe function. */
  subscribeStorage(listener: () => void): () => void
  /** Idempotent. Stops timers, detaches observers, closes IndexedDB, destroys the Y.Doc. */
  destroy(): Promise<void>
}

export interface OpenOptions {
  createPersistence?: PersistenceFactory
  /** Quiet period after the last edit before a save is verified. Default 300 ms. */
  verifyDelayMs?: number
}

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export function assertValidWorkspaceId(id: string): void {
  if (!WORKSPACE_ID_PATTERN.test(id)) {
    throw new Error('Invalid workspace id: use 1-64 letters, digits, "-" or "_"')
  }
}

/** One IndexedDB database per workspace: this is what isolates workspaces on disk. */
export const storageNameFor = (workspaceId: string) => `edgesync:ws:${workspaceId}`

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function openWorkspaceDoc(workspaceId: string, options: OpenOptions = {}): WorkspaceDoc {
  assertValidWorkspaceId(workspaceId)
  const { createPersistence = createIndexedDbAdapter, verifyDelayMs = 300 } = options

  const doc = new Y.Doc()
  // Declaring root types is not a write: it creates nothing in the update stream.
  const tasks = doc.getMap<TaskMap>(ROOT_TASKS)
  const notes = doc.getText(ROOT_NOTES)

  // ---- observable storage state (immutable object, replaced on change)
  let state: StorageState = { status: 'hydrating' }
  const listeners = new Set<() => void>()
  const setState = (next: StorageState) => {
    if (next.status === state.status && next.detail === state.detail) return
    state = next
    for (const listener of [...listeners]) listener()
  }

  let destroyed = false
  let hydrated = false
  let localChanges = 0 // counts non-persistence updates; used to detect stale verifications
  let verifyTimer: ReturnType<typeof setTimeout> | undefined

  // ---- persistence
  let adapter: PersistenceAdapter | null = null
  let startupFailure: string | null = null
  try {
    adapter = createPersistence(storageNameFor(workspaceId), doc)
  } catch (err) {
    startupFailure = `Local storage failed to start: ${errorMessage(err)}`
  }

  // ---- save verification: the ONLY path to status 'saved' after an edit
  const verify = async (attempt: number): Promise<void> => {
    if (destroyed || !adapter) return
    const seen = localChanges
    try {
      const updates = await adapter.readPersistedUpdates()
      if (destroyed || seen !== localChanges) return // stale; the newer edit scheduled its own check
      const persisted = new Y.Doc()
      let matches: boolean
      try {
        for (const update of updates) Y.applyUpdate(persisted, update)
        matches = Y.equalSnapshots(Y.snapshot(doc), Y.snapshot(persisted))
      } finally {
        persisted.destroy()
      }
      if (matches) setState({ status: 'saved' })
      else if (attempt < 1) verifyTimer = setTimeout(() => void verify(attempt + 1), verifyDelayMs)
      else setState({ status: 'error', detail: 'Local save could not be confirmed' })
    } catch (err) {
      if (!destroyed) setState({ status: 'error', detail: `Local save check failed: ${errorMessage(err)}` })
    }
  }
  const scheduleVerify = () => {
    clearTimeout(verifyTimer)
    verifyTimer = setTimeout(() => void verify(0), verifyDelayMs)
  }

  const onUpdate = (_update: Uint8Array, origin: unknown) => {
    if (adapter && origin === adapter.origin) return // loading from disk, not a user edit
    localChanges++
    if (hydrated && state.status !== 'error') {
      setState({ status: 'unsaved' })
      scheduleVerify()
    }
  }
  doc.on('update', onUpdate)

  // ---- hydration
  let signalDestroyed: () => void = () => {}
  const destroyedSignal = new Promise<void>((resolve) => (signalDestroyed = resolve))

  const hydrate = async (): Promise<void> => {
    if (startupFailure) return setState({ status: 'error', detail: startupFailure })
    if (!adapter) {
      return setState({
        status: 'memory-only',
        detail: 'IndexedDB is unavailable: changes will be lost when this tab closes',
      })
    }
    try {
      await adapter.ready
    } catch (err) {
      if (!destroyed) setState({ status: 'error', detail: `Local storage unavailable: ${errorMessage(err)}` })
      return
    }
    if (destroyed) return
    hydrated = true
    // Edits made before hydration were persisted by y-indexeddb on load, but we have not
    // confirmed them; only a clean load can be called saved without a check.
    if (localChanges > 0) {
      setState({ status: 'unsaved' })
      scheduleVerify()
    } else {
      setState({ status: 'saved' })
    }
  }
  const whenHydrated = Promise.race([hydrate(), destroyedSignal])

  let destroyPromise: Promise<void> | undefined
  const destroy = () =>
    (destroyPromise ??= (async () => {
      destroyed = true
      clearTimeout(verifyTimer)
      doc.off('update', onUpdate)
      listeners.clear()
      signalDestroyed()
      try {
        await adapter?.destroy()
      } finally {
        doc.destroy()
      }
    })())

  return {
    workspaceId,
    doc,
    tasks,
    notes,
    whenHydrated,
    getStorageState: () => state,
    subscribeStorage(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    destroy,
  }
}
