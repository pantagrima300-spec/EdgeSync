import type { StorageStatus, WorkspaceDoc } from '../crdt/doc.ts'
import { useOnlineStatus } from '../store/useOnlineStatus.ts'
import { useStorageState } from '../store/useWorkspace.ts'

const STORAGE_LABEL: Record<StorageStatus, string> = {
  hydrating: 'Loading local data…',
  unsaved: 'Saving…',
  saved: 'Saved on this device',
  'memory-only': 'Not saved: storage unavailable',
  error: 'Local save problem',
}

/** The "saved" label is only ever shown when doc.ts has verified the write (see CRDT_DESIGN.md). */
export function StatusBar({ handle }: { handle: WorkspaceDoc | null }) {
  const storage = useStorageState(handle)
  const online = useOnlineStatus()
  const problem = storage.status === 'error' || storage.status === 'memory-only'

  return (
    <div className="status-bar">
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
      <span className="pill pill-muted" title="Real-time sync arrives in milestone 3">
        Sync: not connected
      </span>
      {problem && storage.detail && <span className="status-detail">{storage.detail}</span>}
    </div>
  )
}
