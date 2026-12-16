import type { ReactNode } from 'react'
import type { SyncOptions } from '../crdt/sync.ts'
import { useIsHydrated, useWorkspace } from '../store/useWorkspace.ts'
import { KanbanBoard } from './KanbanBoard.tsx'
import { NoteEditor } from './NoteEditor.tsx'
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
