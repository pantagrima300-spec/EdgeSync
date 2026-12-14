import { useSyncExternalStore } from 'react'
import { getSync } from '../crdt/registry.ts'
import type { SyncState } from '../crdt/sync.ts'

const noopSubscribe = () => () => {}
const LOCAL_ONLY: SyncState = { status: 'disabled', peers: 0, sizeRatio: 0 }

/**
 * Network sync state for a workspace. `handle` is only used to re-render once the workspace
 * is acquired (the registry owns the sync object); pass the value from useWorkspace.
 * Snapshots are the sync module's immutable state objects, replaced only on change.
 */
export function useSyncState(workspaceId: string, acquired: boolean): SyncState {
  const sync = acquired ? getSync(workspaceId) : null
  return useSyncExternalStore(
    sync ? sync.subscribe : noopSubscribe,
    sync ? sync.getState : () => LOCAL_ONLY,
  )
}
