import { useState, type ReactNode } from 'react'
import { addTask } from '../crdt/tasks.ts'
import type { SyncOptions } from '../crdt/sync.ts'
import { clearPendingShare, readPendingShare } from '../share/shareTarget.ts'
import { useMergeSummary } from '../store/useMergeSummary.ts'
import { useIsHydrated, useWorkspace } from '../store/useWorkspace.ts'
import { KanbanBoard } from './KanbanBoard.tsx'
import { MergeSummaryBanner } from './MergeSummaryBanner.tsx'
import { NoteEditor } from './NoteEditor.tsx'
import { ShareBanner } from './ShareBanner.tsx'
import { StatusBar } from './StatusBar.tsx'
import { ThemeSwitcher } from './ThemeSwitcher.tsx'

interface Props {
  workspaceId: string
  /** false = this device only. */
  sync: SyncOptions | false
  token?: string | null
  /** Viewer: nothing can be edited and the mutators refuse (crdt/readonly.ts). */
  readOnly?: boolean
  /** Left of the status bar, e.g. a back button and the workspace title. */
  leading?: ReactNode
  /** Right side of the header, e.g. the account and sign-out. */
  trailing?: ReactNode
  /** Rendered under the header, e.g. the sharing panel. */
  panel?: ReactNode
}

export function WorkspaceView({ workspaceId, sync, token = null, readOnly = false, leading, trailing, panel }: Props) {
  const handle = useWorkspace(workspaceId, { sync, token, readOnly })
  const hydrated = useIsHydrated(handle)
  const [merge, dismissMerge] = useMergeSummary(workspaceId, handle)
  const [share, setShare] = useState(() => readPendingShare())
  const finishShare = () => {
    clearPendingShare()
    setShare(null)
  }
  const addShared = (title: string): string | null => {
    if (!handle) return 'The workspace is still loading.'
    try {
      addTask(handle.tasks, { title, column: 'todo' })
    } catch (err) {
      return err instanceof Error ? err.message : 'Could not add the task.'
    }
    finishShare()
    return null
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-left">
          <h1>EdgeSync</h1>
          {leading}
        </div>
        <StatusBar handle={handle} workspaceId={workspaceId} readOnly={readOnly} />
        <div className="topbar-right"><ThemeSwitcher />{trailing}</div>
      </header>
      {panel}
      {merge && <MergeSummaryBanner summary={merge} onDismiss={dismissMerge} />}
      {share && handle && hydrated && <ShareBanner share={share} canAdd={!readOnly} onAdd={addShared} onDismiss={finishShare} />}
      {handle && hydrated ? (
        <main className="workspace">
          <KanbanBoard tasks={handle.tasks} disabled={readOnly} />
          <NoteEditor notes={handle.notes} disabled={readOnly} />
        </main>
      ) : (
        <p className="loading" role="status">Loading your workspace from this device…</p>
      )}
    </div>
  )
}
