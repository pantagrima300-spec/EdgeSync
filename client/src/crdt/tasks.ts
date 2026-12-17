// Task operations over the shared `tasks` Y.Map. Pure functions: no React, no transport.
//
// Data model: tasks[id] is its own Y.Map {id, title, column, order, createdAt, updatedAt}.
// Because each FIELD is a separate Yjs map key, two people editing different fields of
// the same task never overwrite each other (field-level merge, not whole-task LWW).
//
// Every public mutator runs in ONE transaction => one Yjs update => one atomic frame for
// IndexedDB and (in M3) the network. Peers never observe a half-created task.
import * as Y from 'yjs'
import { assertWritable } from './readonly.ts'
import { COLUMNS, type ColumnId, type Task, type TaskMap } from './schema.ts'

export const MAX_TITLE_LENGTH = 200
/** Below this gap between neighbours, fractional ordering is rebalanced. */
const MIN_ORDER_GAP = 1e-9

export class TaskValidationError extends Error {}

const COLUMN_SET: ReadonlySet<string> = new Set(COLUMNS)
export const isColumnId = (value: unknown): value is ColumnId =>
  typeof value === 'string' && COLUMN_SET.has(value)

export function validateTitle(raw: string): string {
  const title = raw.trim()
  if (title.length === 0) throw new TaskValidationError('Title cannot be empty')
  if (title.length > MAX_TITLE_LENGTH) {
    throw new TaskValidationError(`Title cannot exceed ${MAX_TITLE_LENGTH} characters`)
  }
  return title
}

// ------------------------------------------------------------------------- reading

/** Defensive read. Remote data (M3) is untrusted, so malformed tasks yield null, not a crash. */
export function readTask(id: string, map: TaskMap): Task | null {
  const title = map.get('title')
  const column = map.get('column')
  const order = map.get('order')
  const createdAt = map.get('createdAt')
  const updatedAt = map.get('updatedAt')
  if (typeof title !== 'string' || !isColumnId(column)) return null
  if (typeof order !== 'number' || !Number.isFinite(order)) return null
  if (typeof createdAt !== 'number' || typeof updatedAt !== 'number') return null
  return { id, title, column, order, createdAt, updatedAt }
}

/** Total order: `order` first, then task id. The id tie-break makes the result identical
 *  on every replica even when two tasks received the same `order` concurrently. */
export function compareTasks(a: Task, b: Task): number {
  if (a.order !== b.order) return a.order - b.order
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function listTasks(tasks: Y.Map<TaskMap>): Task[] {
  const out: Task[] = []
  tasks.forEach((map, id) => {
    const task = readTask(id, map)
    if (task) out.push(task)
  })
  return out.sort(compareTasks)
}

export function groupByColumn(list: readonly Task[]): Record<ColumnId, Task[]> {
  const grouped: Record<ColumnId, Task[]> = { todo: [], 'in-progress': [], done: [] }
  for (const task of list) grouped[task.column].push(task) // list is already sorted
  return grouped
}

// ----------------------------------------------------------------------- mutations

function docOf(tasks: Y.Map<TaskMap>): Y.Doc {
  if (!tasks.doc) throw new Error('tasks map is not attached to a Y.Doc')
  return tasks.doc
}

function requireTask(tasks: Y.Map<TaskMap>, id: string): TaskMap {
  const map = tasks.get(id)
  if (!map) throw new TaskValidationError(`Task not found: ${id}`)
  return map
}

/**
 * A random UUID (v4). crypto.randomUUID exists only on secure pages (https, localhost): on plain http, for example
 * the web app opened through a LAN address, it is missing and adding a task would crash. getRandomValues exists everywhere.
 */
export function newTaskId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40 // version 4
  b[8] = (b[8] & 0x3f) | 0x80 // RFC 4122 variant
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export function addTask(
  tasks: Y.Map<TaskMap>,
  input: { title: string; column: ColumnId },
): string {
  assertWritable(tasks.doc)
  const title = validateTitle(input.title)
  if (!isColumnId(input.column)) throw new TaskValidationError(`Unknown column: ${input.column}`)
  const id = newTaskId()
  docOf(tasks).transact(() => {
    const inColumn = listTasks(tasks).filter((t) => t.column === input.column)
    const order = inColumn.length === 0 ? 1 : inColumn[inColumn.length - 1].order + 1
    const now = Date.now()
    const map: TaskMap = new Y.Map()
    tasks.set(id, map)
    map.set('id', id)
    map.set('title', title)
    map.set('column', input.column)
    map.set('order', order)
    map.set('createdAt', now)
    map.set('updatedAt', now)
  })
  return id
}

export function updateTitle(tasks: Y.Map<TaskMap>, id: string, rawTitle: string): void {
  assertWritable(tasks.doc)
  const title = validateTitle(rawTitle)
  const map = requireTask(tasks, id)
  if (map.get('title') === title) return
  docOf(tasks).transact(() => {
    map.set('title', title)
    map.set('updatedAt', Date.now())
  })
}

/**
 * Move a task to `column`, placed immediately before `beforeId` (or at the end if omitted
 * or not found in that column). Position is a fractional `order` between the neighbours.
 */
export function moveTask(
  tasks: Y.Map<TaskMap>,
  id: string,
  column: ColumnId,
  beforeId?: string | null,
): void {
  assertWritable(tasks.doc)
  if (!isColumnId(column)) throw new TaskValidationError(`Unknown column: ${column}`)
  const map = requireTask(tasks, id)
  docOf(tasks).transact(() => {
    let siblings = listTasks(tasks).filter((t) => t.column === column && t.id !== id)
    let index = beforeId ? siblings.findIndex((t) => t.id === beforeId) : -1
    if (index === -1) index = siblings.length

    let prev = siblings[index - 1]?.order
    let next = siblings[index]?.order
    if (prev !== undefined && next !== undefined && next - prev < MIN_ORDER_GAP) {
      // Fractional ordering ran out of precision (or two tasks tie): renumber this
      // column. NOTE: this rewrites `order` on many tasks, which can conflict with a
      // concurrent move on another replica. Rare, and the result still converges.
      siblings.forEach((t, i) => tasks.get(t.id)?.set('order', i + 1))
      siblings = siblings.map((t, i) => ({ ...t, order: i + 1 }))
      prev = siblings[index - 1]?.order
      next = siblings[index]?.order
    }

    const order =
      prev === undefined && next === undefined
        ? 1
        : prev === undefined
          ? (next as number) - 1
          : next === undefined
            ? prev + 1
            : (prev + next) / 2

    // Column and order are separate keys, so a concurrent move of the same task can be
    // resolved per key (see CRDT_DESIGN.md "tearing"). Skip no-op writes.
    if (map.get('column') !== column) map.set('column', column)
    map.set('order', order)
    map.set('updatedAt', Date.now())
  })
}

export function deleteTask(tasks: Y.Map<TaskMap>, id: string): void {
  assertWritable(tasks.doc)
  if (!tasks.has(id)) return
  docOf(tasks).transact(() => tasks.delete(id))
}
