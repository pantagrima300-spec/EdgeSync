// "What merged while you were away": a plain-language summary of the reconnect merge.
//
// A *window* is open whenever sync is not in the `synced` state (offline, connecting, or connected but waiting for
// the relay's state), and then stays open for a short *settling* period after `synced`: the other device may reconnect
// a moment later, and its offline edits then reach us as ordinary updates (a device that reconnects first would
// otherwise never see them). Changes from others during settling count; edits you make during settling do not (they
// are live edits, not offline ones). While the window is open we record, from Yjs events:
//   - changes that arrived from the network (transaction origin = the websocket provider)  -> "from others"
//   - changes made on this device                                                          -> "yours"
// Changes loaded from this device's own storage are neither. When sync reaches `synced`, the window closes and,
// if anything is worth saying, one summary is emitted. Live edits long after `synced` are NOT summarised: this is about
// the merge, not a change feed. (Someone typing within the settling period is indistinguishable from a late merge,
// so it is included.)
//
// "Edited on both sides" means the same field of the same task (or the notes) changed locally and remotely while
// the window was open. For a task field, Yjs keeps one value on every device and the other is overwritten; for
// notes, both edits are kept because text merges per character. The summary says exactly that.
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { COLUMN_LABELS } from './schema.ts'
import { isColumnId } from './tasks.ts'
import type { SyncHandle } from './sync.ts'
import type { WorkspaceDoc } from './doc.ts'

export interface RemoteCounts {
  added: number
  removed: number
  moved: number
  renamed: number
  notes: boolean
}

export interface BothItem {
  label: string
  detail: string
}

export interface MergeSummary {
  remote: RemoteCounts
  /** Number of distinct remote changes (a notes edit counts once). */
  remoteTotal: number
  /** Distinct things you changed while away (a task field, an added or removed task, the notes). */
  mine: number
  both: BothItem[]
}

export type IsRemote = (origin: unknown) => boolean

export interface WatchOptions {
  /** Test seam: which transaction origins are network updates. Default: the y-websocket provider. */
  isRemote?: IsRemote
  /** How long the window stays open for others' changes after sync completes. Default 3000 ms. */
  settleMs?: number
}

export const DEFAULT_SETTLE_MS = 3000
const isFromProvider: IsRemote = (origin) => origin instanceof WebsocketProvider

const TRACKED = new Set(['title', 'column'])

interface Window {
  remote: RemoteCounts
  remoteKeys: Set<string>
  mineKeys: Set<string>
}

const freshWindow = (): Window => ({
  remote: { added: 0, removed: 0, moved: 0, renamed: 0, notes: false },
  remoteKeys: new Set(),
  mineKeys: new Set(),
})

const remoteTotal = (r: RemoteCounts) => r.added + r.removed + r.moved + r.renamed + (r.notes ? 1 : 0)

/** Starts watching. Returns a function that stops. `onSummary` is called at most once per reconnect. */
export function watchMerges(
  handle: Pick<WorkspaceDoc, 'tasks' | 'notes'>,
  sync: Pick<SyncHandle, 'getState' | 'subscribe'>,
  onSummary: (s: MergeSummary) => void,
  options: WatchOptions = {},
): () => void {
  const isRemote = options.isRemote ?? isFromProvider
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
  const { tasks, notes } = handle
  const labels = new Map<string, string>()
  const rememberLabel = (id: string, map: unknown) => {
    if (map instanceof Y.Map) {
      const t = map.get('title')
      if (typeof t === 'string') labels.set(id, t)
    }
  }
  tasks.forEach((m, id) => rememberLabel(id, m))

  const isAway = () => {
    const s = sync.getState().status
    return s !== 'synced' && s !== 'disabled'
  }
  // closed: not collecting. away: not synced. settling: synced, still collecting others' changes for settleMs.
  let phase: 'closed' | 'away' | 'settling' = isAway() ? 'away' : 'closed'
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let win = freshWindow()

  /** Others' changes count in the whole window; yours only while actually not synced. */
  const collects = (kind: 'remote' | 'mine' | null): kind is 'remote' | 'mine' =>
    kind === 'remote' ? phase !== 'closed' : kind === 'mine' ? phase === 'away' : false

  const record = (kind: 'remote' | 'mine', key: string, apply?: (r: RemoteCounts) => void) => {
    if (kind === 'remote') {
      win.remoteKeys.add(key)
      apply?.(win.remote)
    } else {
      win.mineKeys.add(key)
    }
  }

  const onTasks = (events: Y.YEvent<any>[]) => {
    for (const event of events) {
      const tr = event.transaction
      const kind: 'remote' | 'mine' | null = tr.local ? 'mine' : isRemote(tr.origin) ? 'remote' : null
      if (event.target === tasks) {
        for (const [id, change] of event.changes.keys) {
          if (change.action === 'add') rememberLabel(id, tasks.get(id))
          if (change.action === 'delete') rememberLabel(id, change.oldValue)
          if (!collects(kind)) continue
          if (change.action === 'add') record(kind, `${id}:added`, (r) => void r.added++)
          else if (change.action === 'delete') record(kind, `${id}:deleted`, (r) => void r.removed++)
        }
        continue
      }
      const map = event.target
      if (!(map instanceof Y.Map)) continue
      const id = map.get('id')
      if (typeof id !== 'string') continue
      const changed = (event as Y.YMapEvent<unknown>).keysChanged
      if (changed.has('title')) rememberLabel(id, map)
      if (!collects(kind)) continue
      for (const key of changed) {
        if (!TRACKED.has(key)) continue
        record(kind, `${id}:${key}`, (r) => {
          if (key === 'title') r.renamed++
          else r.moved++
        })
      }
    }
  }
  const onNotes = (event: Y.YTextEvent) => {
    const tr = event.transaction
    const kind: 'remote' | 'mine' | null = tr.local ? 'mine' : isRemote(tr.origin) ? 'remote' : null
    if (collects(kind)) record(kind, 'notes', (r) => void (r.notes = true))
  }
  tasks.observeDeep(onTasks)
  notes.observe(onNotes)

  const labelOf = (id: string) => labels.get(id) ?? 'a task'

  const bothItems = (w: Window): BothItem[] => {
    const out: BothItem[] = []
    for (const key of w.mineKeys) {
      if (!w.remoteKeys.has(key)) continue
      if (key === 'notes') {
        out.push({ label: 'Notes', detail: 'Edited on both sides. Both edits are kept (text merges per character).' })
        continue
      }
      const [id, field] = key.split(':') as [string, string]
      const now = tasks.get(id)
      if (field === 'title') {
        const t = now?.get('title')
        out.push({ label: labelOf(id), detail: `Renamed on both sides. Everyone now sees “${typeof t === 'string' ? t : labelOf(id)}”; the other name was overwritten.` })
      } else if (field === 'column') {
        const c = now?.get('column')
        out.push({ label: labelOf(id), detail: `Moved on both sides. Everyone now sees it in ${typeof c === 'string' && isColumnId(c) ? COLUMN_LABELS[c] : 'one column'}.` })
      } else if (field === 'deleted') {
        out.push({ label: labelOf(id), detail: 'Removed on both sides.' })
      }
    }
    // Someone else removed a task you edited. (The reverse, you removed a task someone else edited, cannot be seen:
    // Yjs emits no event for edits to a task that is already deleted here.)
    for (const key of w.remoteKeys) {
      const [id, field] = key.split(':') as [string, string]
      if (field === 'deleted' && (w.mineKeys.has(`${id}:title`) || w.mineKeys.has(`${id}:column`))) {
        out.push({ label: labelOf(id), detail: 'Someone removed it while you edited it. It stays removed.' })
      }
    }
    return out
  }

  const finish = () => {
    const w = win
    win = freshWindow()
    const total = remoteTotal(w.remote)
    const tasksBefore = tasks.size - w.remote.added + w.remote.removed
    // First open on a device that had nothing: everything "arriving" is just the workspace loading, not a merge.
    const hadContent = tasksBefore > 0 || w.mineKeys.size > 0 || (notes.length > 0 && !w.remote.notes)
    const both = bothItems(w)
    const summary: MergeSummary = { remote: w.remote, remoteTotal: total, mine: w.mineKeys.size, both }
    if ((total > 0 && hadContent) || w.mineKeys.size > 0) onSummary(summary)
  }

  const closeWindow = () => {
    clearTimeout(settleTimer)
    settleTimer = undefined
    phase = 'closed'
    win = freshWindow()
  }
  const onSyncChange = () => {
    const status = sync.getState().status
    if (status === 'disabled') {
      closeWindow() // nothing to summarise
    } else if (status === 'synced') {
      if (phase === 'away') {
        phase = 'settling'
        settleTimer = setTimeout(() => {
          settleTimer = undefined
          phase = 'closed'
          finish() // resets the window
        }, settleMs)
      }
    } else if (phase === 'closed') {
      phase = 'away'
      win = freshWindow()
    } else if (phase === 'settling') {
      clearTimeout(settleTimer) // dropped again before it settled: it is the same merge, keep collecting
      settleTimer = undefined
      phase = 'away'
    }
  }
  const unsubscribe = sync.subscribe(onSyncChange)

  return () => {
    unsubscribe()
    clearTimeout(settleTimer)
    tasks.unobserveDeep(onTasks)
    notes.unobserve(onNotes)
  }
}
