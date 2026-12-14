import type * as Y from 'yjs'
import type { Task, TaskMap } from '../crdt/schema.ts'
import { listTasks } from '../crdt/tasks.ts'
import { useYMap } from './useYMap.ts'

const EMPTY: Task[] = []

const sameTask = (a: Task, b: Task) =>
  a.title === b.title &&
  a.column === b.column &&
  a.order === b.order &&
  a.createdAt === b.createdAt &&
  a.updatedAt === b.updatedAt

/**
 * Keep the previous array if nothing changed, and keep the previous OBJECT for every task
 * that did not change. Editing one card then re-renders one card (given React.memo).
 */
export function reuseUnchangedTasks(prev: Task[], next: Task[]): Task[] {
  const previousById = new Map(prev.map((task) => [task.id, task]))
  let identical = prev.length === next.length
  const merged = next.map((task, index) => {
    const before = previousById.get(task.id)
    const kept = before && sameTask(before, task) ? before : task
    if (kept !== prev[index]) identical = false
    return kept
  })
  return identical ? prev : merged
}

/** All tasks, sorted (order, then id). Pass `handle.tasks`, or null before hydration. */
export function useTasks(tasks: Y.Map<TaskMap> | null): Task[] {
  return useYMap(tasks, listTasks, EMPTY, reuseUnchangedTasks)
}
