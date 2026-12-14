// Reference-counted registry so a workspace has exactly ONE Y.Doc + IndexedDB connection
// no matter how many components, re-renders or StrictMode double-mounts ask for it.
// Framework-free: the React layer calls acquire/release from an effect.
import { openWorkspaceDoc, type OpenOptions, type WorkspaceDoc } from './doc.ts'
import { openSync, type SyncHandle, type SyncOptions } from './sync.ts'

export interface AcquireOptions extends OpenOptions {
  /** Attach network sync. Omitted/false = local-only (the default, so tests never open sockets). */
  sync?: SyncOptions | false
}

/** Grace period before an unused doc is destroyed. React StrictMode runs
 *  mount -> cleanup -> mount in one tick; without this we would destroy and rebuild. */
export const DESTROY_GRACE_MS = 250

interface Entry {
  handle: WorkspaceDoc
  sync: SyncHandle | null
  refs: number
  timer: ReturnType<typeof setTimeout> | null
}

const entries = new Map<string, Entry>()

export function acquireWorkspace(workspaceId: string, options: AcquireOptions = {}): WorkspaceDoc {
  let entry = entries.get(workspaceId)
  if (!entry) {
    const { sync, ...docOptions } = options
    const handle = openWorkspaceDoc(workspaceId, docOptions)
    entry = { handle, sync: sync ? openSync(handle, sync) : null, refs: 0, timer: null }
    entries.set(workspaceId, entry)
  }
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
  entry.refs++
  return entry.handle
}

export function releaseWorkspace(workspaceId: string): void {
  const entry = entries.get(workspaceId)
  if (!entry || entry.refs === 0) return
  entry.refs--
  if (entry.refs > 0 || entry.timer) return
  entry.timer = setTimeout(() => {
    // Remove from the map first so a late acquire builds a fresh doc instead of
    // receiving one that is mid-destroy.
    if (entries.get(workspaceId) === entry) entries.delete(workspaceId)
    entry.sync?.destroy() // stop the network before the doc it reads from goes away
    void entry.handle.destroy()
  }, DESTROY_GRACE_MS)
}

/** The sync handle for a workspace acquired with sync enabled, else null. */
export function getSync(workspaceId: string): SyncHandle | null {
  return entries.get(workspaceId)?.sync ?? null
}

/** For tests and hot-module reload. */
export async function destroyAllWorkspaces(): Promise<void> {
  const all = [...entries.values()]
  entries.clear()
  for (const entry of all) if (entry.timer) clearTimeout(entry.timer)
  for (const entry of all) entry.sync?.destroy()
  await Promise.all(all.map((entry) => entry.handle.destroy()))
}
