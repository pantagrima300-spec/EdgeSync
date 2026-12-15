import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { assertWritable, isDocReadOnly, ReadOnlyError, setDocReadOnly } from './readonly.ts'
import { ROOT_NOTES, ROOT_TASKS, type TaskMap } from './schema.ts'
import { addTask, deleteTask, listTasks, moveTask, updateTitle } from './tasks.ts'
import { syncTextToYText } from './text-diff.ts'

function setup() {
  const doc = new Y.Doc()
  return { doc, tasks: doc.getMap<TaskMap>(ROOT_TASKS), notes: doc.getText(ROOT_NOTES) }
}

describe('read-only guard (viewer role)', () => {
  it('refuses every task mutator and leaves the document untouched', () => {
    const { doc, tasks } = setup()
    const id = addTask(tasks, { title: 'before', column: 'todo' })
    const stateBefore = Y.encodeStateAsUpdate(doc)
    setDocReadOnly(doc, true)

    expect(() => addTask(tasks, { title: 'nope', column: 'todo' })).toThrow(ReadOnlyError)
    expect(() => updateTitle(tasks, id, 'changed')).toThrow(ReadOnlyError)
    expect(() => moveTask(tasks, id, 'done')).toThrow(ReadOnlyError)
    expect(() => deleteTask(tasks, id)).toThrow(ReadOnlyError)

    expect(Y.encodeStateAsUpdate(doc)).toEqual(stateBefore)
    expect(listTasks(tasks).map((t) => [t.title, t.column])).toEqual([['before', 'todo']])
  })

  it('refuses note edits', () => {
    const { doc, notes } = setup()
    syncTextToYText(notes, 'hello')
    setDocReadOnly(doc, true)
    expect(() => syncTextToYText(notes, 'hello world')).toThrow(ReadOnlyError)
    expect(notes.toString()).toBe('hello')
  })

  it('still applies REMOTE updates: a viewer must see other people\'s edits', () => {
    const viewer = setup()
    setDocReadOnly(viewer.doc, true)
    const editor = setup()
    addTask(editor.tasks, { title: 'from the editor', column: 'done' })
    syncTextToYText(editor.notes, 'remote notes')

    Y.applyUpdate(viewer.doc, Y.encodeStateAsUpdate(editor.doc))

    expect(listTasks(viewer.tasks).map((t) => t.title)).toEqual(['from the editor'])
    expect(viewer.notes.toString()).toBe('remote notes')
  })

  it('is per document and can be switched off again', () => {
    const a = setup()
    const b = setup()
    setDocReadOnly(a.doc, true)
    expect(isDocReadOnly(a.doc)).toBe(true)
    expect(isDocReadOnly(b.doc)).toBe(false)
    expect(() => addTask(b.tasks, { title: 'fine', column: 'todo' })).not.toThrow()

    setDocReadOnly(a.doc, false)
    expect(() => addTask(a.tasks, { title: 'allowed again', column: 'todo' })).not.toThrow()
  })

  it('assertWritable tolerates a missing doc', () => {
    expect(() => assertWritable(null)).not.toThrow()
    expect(() => assertWritable(undefined)).not.toThrow()
  })
})
