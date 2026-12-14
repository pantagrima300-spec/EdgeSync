import * as Y from 'yjs'
import type { StorageState, WorkspaceDoc } from '../crdt/doc.ts'
import { ROOT_NOTES, ROOT_TASKS, type TaskMap } from '../crdt/schema.ts'

/** An in-memory replica (no persistence): simulates one peer for merge tests. */
export function createReplica() {
  const doc = new Y.Doc()
  return { doc, tasks: doc.getMap<TaskMap>(ROOT_TASKS), notes: doc.getText(ROOT_NOTES) }
}
export type Replica = ReturnType<typeof createReplica>

/** Exchange full state both ways, as two peers reconnecting after being offline. */
export function syncReplicas(a: Replica, b: Replica): void {
  const fromA = Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc))
  const fromB = Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc))
  Y.applyUpdate(b.doc, fromA)
  Y.applyUpdate(a.doc, fromB)
}

/** Resolves when the handle's storage state satisfies `predicate`; rejects on timeout. */
export function waitForStorage(
  handle: WorkspaceDoc,
  predicate: (state: StorageState) => boolean,
  timeoutMs = 3000,
): Promise<StorageState> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const state = handle.getStorageState()
      if (!predicate(state)) return false
      clearTimeout(timer)
      unsubscribe()
      resolve(state)
      return true
    }
    const timer = setTimeout(() => {
      unsubscribe()
      reject(new Error(`Timed out; last storage state: ${JSON.stringify(handle.getStorageState())}`))
    }, timeoutMs)
    const unsubscribe = handle.subscribeStorage(check)
    check()
  })
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
