import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { StorageState, WorkspaceDoc } from '../crdt/doc.ts'
import { acquireWorkspace, releaseWorkspace } from '../crdt/registry.ts'

const noopSubscribe = () => () => {}
const HYDRATING: StorageState = { status: 'hydrating' }

/**
 * Acquire the workspace's doc for as long as the calling component is mounted.
 * Returns null on the first render and until the effect has run: the doc is created
 * OUTSIDE rendering (in an effect, through the ref-counted registry), so re-renders never
 * create documents and StrictMode's mount/cleanup/mount reuses the same one.
 * The workspace id must already be valid (assertValidWorkspaceId); an invalid id throws.
 */
export function useWorkspace(workspaceId: string): WorkspaceDoc | null {
  const [handle, setHandle] = useState<WorkspaceDoc | null>(null)
  useEffect(() => {
    setHandle(acquireWorkspace(workspaceId, { sync: {} }))
    return () => {
      releaseWorkspace(workspaceId)
      setHandle(null)
    }
  }, [workspaceId])
  return handle
}

/** Full storage state, for the status bar. Re-renders on every status change. */
export function useStorageState(handle: WorkspaceDoc | null): StorageState {
  return useSyncExternalStore(
    handle ? handle.subscribeStorage : noopSubscribe,
    handle ? handle.getStorageState : () => HYDRATING,
  )
}

/**
 * True once hydration has finished (successfully or not). The snapshot is a BOOLEAN, so
 * components using this re-render once, not on every unsaved/saved flip. Gate editing and
 * any initialization logic on it.
 */
export function useIsHydrated(handle: WorkspaceDoc | null): boolean {
  const getSnapshot = useCallback(
    () => (handle ? handle.getStorageState().status !== 'hydrating' : false),
    [handle],
  )
  return useSyncExternalStore(handle ? handle.subscribeStorage : noopSubscribe, getSnapshot)
}
