import type { StorageStatus, WorkspaceDoc } from '../crdt/doc.ts'
import { useOnlineStatus } from '../store/useOnlineStatus.ts'
import { useStorageState } from '../store/useWorkspace.ts'
import { useSyncState } from '../store/useSyncState.ts'
import { SIZE_WARN_RATIO, type SyncStatus } from '../crdt/sync.ts'
import { getSync } from '../crdt/registry.ts'

const SYNC_LABEL: Record<SyncStatus, string> = {
  idle: 'Sync: starting…',
  connecting: 'Sync: connecting…',
  connected: 'Sync: connected, waiting for relay',
  synced: 'Sync: in step with relay',
  disconnected: 'Sync: relay unreachable, retrying',
  blocked: 'Sync: stopped',
  disabled: 'Sync: off (local only)',
}

const STORAGE_LABEL: Record<StorageStatus, string> = {
  hydrating: 'Loading local data…',
  unsaved: 'Saving…',
  saved: 'Saved on this device',
  'memory-only': 'Not saved: storage unavailable',
  error: 'Local save problem',
}

/** The "saved" label is only ever shown when doc.ts has verified the write (see CRDT_DESIGN.md). */
export function StatusBar({ handle, workspaceId, readOnly = false }: {
  handle: WorkspaceDoc | null
  workspaceId: string
  readOnly?: boolean
}) {
  const sync = useSyncState(workspaceId, handle !== null)
  const storage = useStorageState(handle)
  const online = useOnlineStatus()
  const problem = storage.status === 'error' || storage.status === 'memory-only'

  return (
    <div className="status-bar">
      {readOnly && (
        <span className="pill pill-readonly" title="Your role is viewer: you can read and see who is here, but not edit.">
          Read only (viewer)
        </span>
      )}
      <span
        className={`pill pill-${storage.status}`}
        role="status"
        aria-live="polite"
        title={storage.detail}
      >
        <span className="dot" aria-hidden="true" />
        {STORAGE_LABEL[storage.status]}
      </span>
      <span className={`pill ${online ? 'pill-online' : 'pill-offline'}`}>
        <span className="dot" aria-hidden="true" />
        {online ? 'Online' : 'Offline: working locally'}
      </span>
      <span
        className={`pill pill-sync-${sync.status}`}
        role="status"
        aria-live="polite"
        title={sync.detail ?? "Synced = the relay completed its exchange with this tab. Whether the relay also saves to a database depends on how it was started."}
      >
        <span className="dot" aria-hidden="true" />
        {SYNC_LABEL[sync.status]}
        {sync.status === "synced" && sync.peers > 0 ? ` · ${sync.peers} other${sync.peers === 1 ? "" : "s"} here` : ""}
      </span>
      {sync.status === 'blocked' && (
        <>
          <span className="status-detail">{sync.detail}</span>
          <button type="button" className="btn-small" onClick={() => getSync(workspaceId)?.retry()}>
            Retry sync
          </button>
        </>
      )}
      {sync.status !== 'blocked' && sync.sizeRatio >= SIZE_WARN_RATIO && (
        <span className="pill pill-sync-connecting" title="Past the relay's frame limit, this workspace stops syncing (it stays safe on this device).">
          <span className="dot" aria-hidden="true" />
          Workspace is {Math.round(sync.sizeRatio * 100)}% of the sync size limit
        </span>
      )}
      {problem && storage.detail && <span className="status-detail">{storage.detail}</span>}
    </div>
  )
}
