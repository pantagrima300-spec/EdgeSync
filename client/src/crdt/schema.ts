// Document schema constants and types. No runtime dependencies, no React.
//
// Root shared types are addressed BY NAME. Every peer (every tab, and in M3 every
// remote client) must use exactly these names, or their data lands in different,
// unrelated structures. Treat renames as a data migration.
import type * as Y from 'yjs'

export const ROOT_TASKS = 'tasks'
export const ROOT_NOTES = 'notes'

/** Columns are constants in code, NOT data in the document: nothing has to be
 *  "seeded" into a fresh doc, so there is no init write that could race with
 *  persisted or remote state. */
export const COLUMNS = ['todo', 'in-progress', 'done'] as const
export type ColumnId = (typeof COLUMNS)[number]

export const COLUMN_LABELS: Record<ColumnId, string> = {
  todo: 'To Do',
  'in-progress': 'In Progress',
  done: 'Done',
}

/** Upper bound on note length (UTF-16 units): keeps updates and persistence checks bounded. */
export const MAX_NOTES_LENGTH = 100_000

/** Plain-object view of a task, produced by reading a task Y.Map. */
export interface Task {
  id: string
  title: string
  column: ColumnId
  /** Fractional position within a column; see tasks.ts for ordering rules. */
  order: number
  createdAt: number
  updatedAt: number
}

/** One task = one independent Y.Map stored under tasks[taskId]. */
export type TaskMap = Y.Map<unknown>
