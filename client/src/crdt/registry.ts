// Reference-counted registry so a workspace has exactly ONE Y.Doc + IndexedDB connection
// no matter how many components, re-renders or StrictMode double-mounts ask for it.
// Framework-free: the React layer calls acquire/release from an effect.
import { openWorkspaceDoc, type OpenOptions, type WorkspaceDoc } from './doc.ts'

/** Grace period before an unused doc is destroyed. React StrictMode runs
 *  mount -> cleanup -> mount in one tick; without this we would destroy and rebuild. */
export const DESTROY_GRACE_MS = 250

interface Entry {
  handle: WorkspaceDoc
  refs: number
  timer: ReturnType<typeof setTimeout> | null
}

const entries = new Map<string, Entry>()

export function acquireWorkspace(workspaceId: string, options?: OpenOptions): WorkspaceDoc {
  let entry = entries.get(workspaceId)
  if (!entry) {
    entry = { handle: openWorkspaceDoc(workspaceId, options), refs: 0, timer: null }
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
    void entry.handle.destroy()
  }, DESTROY_GRACE_MS)
}

/** For tests and hot-module reload. */
export async function destroyAllWorkspaces(): Promise<void> {
  const all = [...entries.values()]
  entries.clear()
  for (const entry of all) if (entry.timer) clearTimeout(entry.timer)
  await Promise.all(all.map((entry) => entry.handle.destroy()))
}
