import { KanbanBoard } from './components/KanbanBoard.tsx'
import { NoteEditor } from './components/NoteEditor.tsx'
import { StatusBar } from './components/StatusBar.tsx'
import { useIsHydrated, useWorkspace } from './store/useWorkspace.ts'

// M2 has exactly one workspace. A workspace list arrives with auth and sync.
export const DEFAULT_WORKSPACE_ID = 'local-workspace'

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
