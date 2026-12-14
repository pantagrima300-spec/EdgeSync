import { KanbanBoard } from './components/KanbanBoard.tsx'
import { NoteEditor } from './components/NoteEditor.tsx'
import { StatusBar } from './components/StatusBar.tsx'
import { useIsHydrated, useWorkspace } from './store/useWorkspace.ts'

// One workspace until sign-in and a workspace list arrive (M4e). Against a relay with a database the id
// must be a UUID of an existing workspace: set VITE_WORKSPACE_ID (see scripts/seed-workspace.ps1).
export const DEFAULT_WORKSPACE_ID: string =
  (import.meta.env?.VITE_WORKSPACE_ID as string | undefined)?.trim() || 'local-workspace'

export default function App() {
  const handle = useWorkspace(DEFAULT_WORKSPACE_ID)
  const hydrated = useIsHydrated(handle)

  return (
    <div className="app">
      <header className="topbar">
        <h1>EdgeSync</h1>
        <StatusBar handle={handle} workspaceId={DEFAULT_WORKSPACE_ID} />
      </header>
      {handle && hydrated ? (
        <main className="workspace">
          <KanbanBoard tasks={handle.tasks} />
          <NoteEditor notes={handle.notes} />
        </main>
      ) : (
        <p className="loading" role="status">Loading your workspace from this device…</p>
      )}
    </div>
  )
}
