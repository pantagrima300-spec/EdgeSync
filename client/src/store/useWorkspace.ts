import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { StorageState, WorkspaceDoc } from '../crdt/doc.ts'
import { setDocReadOnly } from '../crdt/readonly.ts'
import { acquireWorkspace, getSync, releaseWorkspace } from '../crdt/registry.ts'
import type { SyncOptions } from '../crdt/sync.ts'

const noopSubscribe = () => () => {}
const HYDRATING: StorageState = { status: 'hydrating' }

export interface UseWorkspaceOptions {
  /** Sync options (relay URL, injected WebSocket in tests, ...), or false for a local-only workspace.
   *  Read when the workspace is acquired; later changes do not reconnect. Default: {} (env relay, no token). */
  sync?: SyncOptions | false
  /** Access token for the relay. Changes are pushed to the live sync with setToken (no re-acquire). */
  token?: string | null
  /** Viewer role: the mutators refuse to write (see crdt/readonly.ts). Applies before the first render of the doc. */
  readOnly?: boolean
}

/**
 * Acquire the workspace's doc for as long as the calling component is mounted.
 * Returns null on the first render and until the effect has run: the doc is created
 * OUTSIDE rendering (in an effect, through the ref-counted registry), so re-renders never
 * create documents and StrictMode's mount/cleanup/mount reuses the same one.
 * The workspace id must already be valid (assertValidWorkspaceId); an invalid id throws.
 *
 * Token and read-only changes do NOT rebuild the doc: they are applied in place, so a token refresh
 * never interrupts typing or drops the connection.
 */
export function useWorkspace(workspaceId: string, options: UseWorkspaceOptions = {}): WorkspaceDoc | null {
  const [handle, setHandle] = useState<WorkspaceDoc | null>(null)
  const { sync = {}, token = null, readOnly = false } = options
  const syncRef = useRef(sync)
  const tokenRef = useRef(token)
  const readOnlyRef = useRef(readOnly)
  // Layout effects run before every passive effect, so the acquire effect below reads current values.
  useLayoutEffect(() => {
    syncRef.current = sync
    tokenRef.current = token
    readOnlyRef.current = readOnly
  })
  const syncOn = sync !== false

  useEffect(() => {
    const cfg = syncRef.current
    const h = acquireWorkspace(workspaceId, {
      sync: cfg === false ? false : { ...cfg, token: tokenRef.current ?? cfg.token ?? null },
    })
    setDocReadOnly(h.doc, readOnlyRef.current)
    setHandle(h)
    return () => {
      releaseWorkspace(workspaceId)
      setHandle(null)
    }
  }, [workspaceId, syncOn])

  useEffect(() => {
    if (handle) setDocReadOnly(handle.doc, readOnly)
  }, [handle, readOnly])

  useEffect(() => {
    if (handle) getSync(workspaceId)?.setToken(token)
  }, [handle, workspaceId, token])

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
