import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { createReplica, syncReplicas } from '../test/helpers.ts'
import type { TaskMap } from './schema.ts'
import {
  addTask,
  deleteTask,
  groupByColumn,
  listTasks,
  moveTask,
  newTaskId,
  readTask,
  TaskValidationError,
  updateTitle,
} from './tasks.ts'

const snapshot = (r: ReturnType<typeof createReplica>) => JSON.stringify(listTasks(r.tasks))

describe('task ids on a page that is not a secure context (plain http)', () => {
  const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  afterEach(() => vi.unstubAllGlobals())

  it('still adds a task when crypto.randomUUID is missing', () => {
    vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) })
    const { tasks } = createReplica()
    const id = addTask(tasks, { title: 'on http', column: 'todo' })
    expect(id).toMatch(V4)
    expect(readTask(id, tasks.get(id)!)!.title).toBe('on http')
  })

  it('makes well-formed version 4 ids that do not repeat, with or without randomUUID', () => {
    const withNative = Array.from({ length: 50 }, newTaskId)
    vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) })
    const fallback = Array.from({ length: 500 }, newTaskId)
    for (const id of [...withNative, ...fallback]) expect(id).toMatch(V4)
    expect(new Set(fallback).size).toBe(500)
  })
})

describe('addTask / validation', () => {
  it('creates a task with all schema fields as an independent Y.Map', () => {
    const { tasks } = createReplica()
    const id = addTask(tasks, { title: '  Write spec ', column: 'todo' })
    const map = tasks.get(id)!
    expect(map).toBeInstanceOf(Y.Map)
    expect([...map.keys()].sort()).toEqual(
      ['column', 'createdAt', 'id', 'order', 'title', 'updatedAt'].sort(),
    )
    const task = readTask(id, map)!
    expect(task.title).toBe('Write spec') // trimmed
    expect(task.createdAt).toBe(task.updatedAt)
  })

  it('rejects empty, oversize titles and unknown columns', () => {
    const { tasks } = createReplica()
    expect(() => addTask(tasks, { title: '   ', column: 'todo' })).toThrow(TaskValidationError)
    expect(() => addTask(tasks, { title: 'x'.repeat(201), column: 'todo' })).toThrow(/exceed/)
    // @ts-expect-error deliberately invalid
    expect(() => addTask(tasks, { title: 'ok', column: 'archived' })).toThrow(/Unknown column/)
    expect(tasks.size).toBe(0)
  })

  it('writes a new task as exactly one Yjs update (atomic)', () => {
    const { doc, tasks } = createReplica()
    let updates = 0
    doc.on('update', () => updates++)
    addTask(tasks, { title: 'one', column: 'todo' })
    expect(updates).toBe(1)
  })
})

describe('ordering', () => {
  it('appends within a column in increasing order', () => {
    const { tasks } = createReplica()
    const a = addTask(tasks, { title: 'a', column: 'todo' })
    const b = addTask(tasks, { title: 'b', column: 'todo' })
    const c = addTask(tasks, { title: 'c', column: 'todo' })
    expect(listTasks(tasks).map((t) => t.id)).toEqual([a, b, c])
  })

  it('breaks equal `order` ties by task id, identically on every replica', () => {
    const a = createReplica()
    const b = createReplica()
    // Two peers add to the same empty column offline: both compute order = 1.
    addTask(a.tasks, { title: 'from A', column: 'todo' })
    addTask(b.tasks, { title: 'from B', column: 'todo' })
    syncReplicas(a, b)
    const list = listTasks(a.tasks)
    expect(list).toHaveLength(2)
    expect(list[0].order).toBe(list[1].order)
    expect(list[0].id < list[1].id).toBe(true)
    expect(snapshot(a)).toBe(snapshot(b))
  })

  it('moves across columns and positions before a given task', () => {
    const { tasks } = createReplica()
    const a = addTask(tasks, { title: 'a', column: 'todo' })
    const b = addTask(tasks, { title: 'b', column: 'todo' })
    const c = addTask(tasks, { title: 'c', column: 'in-progress' })
    moveTask(tasks, a, 'in-progress', c) // before c
    moveTask(tasks, b, 'in-progress') // end
    const grouped = groupByColumn(listTasks(tasks))
    expect(grouped.todo).toHaveLength(0)
    expect(grouped['in-progress'].map((t) => t.id)).toEqual([a, c, b])
  })

  it('keeps a strict order after many insertions at the same spot (rebalancing)', () => {
    const { tasks } = createReplica()
    const anchor = addTask(tasks, { title: 'anchor', column: 'done' })
    addTask(tasks, { title: 'tail', column: 'done' })
    const inserted: string[] = []
    // Always insert directly before `anchor`'s successor... repeatedly halving the gap
    // exhausts double precision unless the column is rebalanced.
    for (let i = 0; i < 120; i++) {
      const id = addTask(tasks, { title: `n${i}`, column: 'todo' })
      moveTask(tasks, id, 'done', listTasks(tasks).filter((t) => t.column === 'done')[1].id)
      inserted.push(id)
    }
    const done = listTasks(tasks).filter((t) => t.column === 'done')
    expect(done).toHaveLength(122)
    expect(done[0].id).toBe(anchor)
    // Each new task went to index 1, so the inserted ones appear in reverse insertion order.
    expect(done.slice(1, 121).map((t) => t.id)).toEqual([...inserted].reverse())
    const orders = done.map((t) => t.order)
    expect(new Set(orders).size).toBe(orders.length) // all distinct
  })

  it('skips malformed tasks instead of crashing (untrusted remote data)', () => {
    const { tasks } = createReplica()
    addTask(tasks, { title: 'good', column: 'todo' })
    const bad: TaskMap = new Y.Map()
    tasks.set('bad', bad)
    bad.set('title', 42) // wrong type, missing fields
    expect(listTasks(tasks)).toHaveLength(1)
  })
})

describe('edit and delete', () => {
  it('updates the title and bumps updatedAt only on that task', () => {
    const { tasks } = createReplica()
    const a = addTask(tasks, { title: 'a', column: 'todo' })
    const b = addTask(tasks, { title: 'b', column: 'todo' })
    const before = readTask(b, tasks.get(b)!)!
    tasks.get(a)!.set('updatedAt', 0)
    updateTitle(tasks, a, 'renamed')
    expect(readTask(a, tasks.get(a)!)!.title).toBe('renamed')
    expect(readTask(a, tasks.get(a)!)!.updatedAt).toBeGreaterThan(0)
    expect(readTask(b, tasks.get(b)!)).toEqual(before)
  })

  it('treats deleting a missing task as a no-op and throws for edits of missing tasks', () => {
    const { tasks } = createReplica()
    expect(() => deleteTask(tasks, 'nope')).not.toThrow()
    expect(() => updateTitle(tasks, 'nope', 'x')).toThrow(/not found/)
    expect(() => moveTask(tasks, 'nope', 'done')).toThrow(/not found/)
  })
})

describe('concurrent modification (two offline replicas merge)', () => {
  const seeded = () => {
    const a = createReplica()
    const b = createReplica()
    const id = addTask(a.tasks, { title: 'shared', column: 'todo' })
    syncReplicas(a, b)
    return { a, b, id }
  }

  it('keeps edits to DIFFERENT fields of the same task (title by A, column by B)', () => {
    const { a, b, id } = seeded()
    updateTitle(a.tasks, id, 'renamed by A')
    moveTask(b.tasks, id, 'done')
    syncReplicas(a, b)
    for (const r of [a, b]) {
      const t = readTask(id, r.tasks.get(id)!)!
      expect(t.title).toBe('renamed by A')
      expect(t.column).toBe('done')
    }
    expect(snapshot(a)).toBe(snapshot(b))
  })

  it('converges when both replicas move the same task to different columns', () => {
    const { a, b, id } = seeded()
    moveTask(a.tasks, id, 'in-progress')
    moveTask(b.tasks, id, 'done')
    syncReplicas(a, b)
    expect(snapshot(a)).toBe(snapshot(b))
    const t = readTask(id, a.tasks.get(id)!)!
    // One side wins deterministically. It is NOT "last in wall-clock time".
    expect(['in-progress', 'done']).toContain(t.column)
    expect(listTasks(a.tasks)).toHaveLength(1) // never duplicated
  })

  it('lets delete win over a concurrent edit, on both replicas', () => {
    const { a, b, id } = seeded()
    deleteTask(a.tasks, id)
    updateTitle(b.tasks, id, 'edited while deleted elsewhere')
    syncReplicas(a, b)
    expect(a.tasks.has(id)).toBe(false)
    expect(b.tasks.has(id)).toBe(false)
  })

  it('merges tasks created independently while offline', () => {
    const a = createReplica()
    const b = createReplica()
    addTask(a.tasks, { title: 'a1', column: 'todo' })
    addTask(a.tasks, { title: 'a2', column: 'todo' })
    addTask(b.tasks, { title: 'b1', column: 'done' })
    syncReplicas(a, b)
    expect(listTasks(a.tasks)).toHaveLength(3)
    expect(snapshot(a)).toBe(snapshot(b))
  })

  it('is idempotent: re-applying the same state changes nothing', () => {
    const { a, b } = seeded()
    addTask(a.tasks, { title: 'x', column: 'todo' })
    syncReplicas(a, b)
    const once = snapshot(b)
    syncReplicas(a, b)
    syncReplicas(a, b)
    expect(snapshot(b)).toBe(once)
  })
})
