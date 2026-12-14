// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { createReplica, syncReplicas } from '../test/helpers.ts'
import { MAX_NOTES_LENGTH } from '../crdt/schema.ts'
import { addTask, listTasks } from '../crdt/tasks.ts'
import { KanbanBoard } from './KanbanBoard.tsx'
import { NoteEditor } from './NoteEditor.tsx'

afterEach(cleanup)

const columnEl = (name: string) => screen.getByRole('heading', { name: new RegExp(name) }).closest('.column') as HTMLElement

function addViaForm(column: string, title: string) {
  const input = screen.getByLabelText(`Add task to ${column}`)
  fireEvent.change(input, { target: { value: title } })
  fireEvent.submit(input.closest('form')!)
}

describe('KanbanBoard', () => {
  it('shows empty states for all three columns', () => {
    const { tasks } = createReplica()
    render(<KanbanBoard tasks={tasks} />)
    expect(screen.getAllByText('No tasks yet')).toHaveLength(3)
  })

  it('adds a task through the form, writes it to the CRDT, and clears the input', () => {
    const { tasks } = createReplica()
    render(<KanbanBoard tasks={tasks} />)
    addViaForm('To Do', '  Ship M2 ')
    expect(within(columnEl('To Do')).getByText('Ship M2')).toBeTruthy()
    expect(listTasks(tasks).map((t) => t.title)).toEqual(['Ship M2'])
    expect((screen.getByLabelText('Add task to To Do') as HTMLInputElement).value).toBe('')
  })

  it('shows a validation error for an empty title and does not write anything', () => {
    const { tasks } = createReplica()
    render(<KanbanBoard tasks={tasks} />)
    addViaForm('To Do', '   ')
    expect(screen.getByRole('alert').textContent).toMatch(/cannot be empty/)
    expect(tasks.size).toBe(0)
  })

  it('moves a task between columns with the arrow buttons', () => {
    const { tasks } = createReplica()
    addTask(tasks, { title: 'Move me', column: 'todo' })
    render(<KanbanBoard tasks={tasks} />)
    fireEvent.click(screen.getByLabelText('Move "Move me" to In Progress'))
    expect(within(columnEl('In Progress')).getByText('Move me')).toBeTruthy()
    expect(within(columnEl('To Do')).queryByText('Move me')).toBeNull()
    expect(screen.queryByLabelText('Move "Move me" to To Do')).not.toBeNull()
  })

  it('reorders within a column with up/down', () => {
    const { tasks } = createReplica()
    addTask(tasks, { title: 'first', column: 'todo' })
    addTask(tasks, { title: 'second', column: 'todo' })
    render(<KanbanBoard tasks={tasks} />)
    const titles = () => within(columnEl('To Do')).getAllByRole('listitem').map((li) => li.querySelector('.card-title')!.textContent)
    expect(titles()).toEqual(['first', 'second'])
    fireEvent.click(screen.getByLabelText('Move "second" up'))
    expect(titles()).toEqual(['second', 'first'])
    fireEvent.click(screen.getByLabelText('Move "second" down'))
    expect(titles()).toEqual(['first', 'second'])
    expect((screen.getByLabelText('Move "first" up') as HTMLButtonElement).disabled).toBe(true)
  })

  it('renames a task inline (Enter commits, Escape cancels)', () => {
    const { tasks } = createReplica()
    addTask(tasks, { title: 'old', column: 'todo' })
    render(<KanbanBoard tasks={tasks} />)
    fireEvent.click(screen.getByText('old'))
    fireEvent.change(screen.getByLabelText('Task title'), { target: { value: 'new' } })
    fireEvent.keyDown(screen.getByLabelText('Task title'), { key: 'Enter' })
    expect(screen.getByText('new')).toBeTruthy()

    fireEvent.click(screen.getByText('new'))
    fireEvent.change(screen.getByLabelText('Task title'), { target: { value: 'discarded' } })
    fireEvent.keyDown(screen.getByLabelText('Task title'), { key: 'Escape' })
    expect(screen.getByText('new')).toBeTruthy()
    expect(listTasks(tasks)[0].title).toBe('new')
  })

  it('deletes a task', () => {
    const { tasks } = createReplica()
    addTask(tasks, { title: 'bye', column: 'done' })
    render(<KanbanBoard tasks={tasks} />)
    fireEvent.click(screen.getByLabelText('Delete "bye"'))
    expect(tasks.size).toBe(0)
    expect(screen.getAllByText('No tasks yet')).toHaveLength(3)
  })

  it('reflects a task created by another replica after merge', () => {
    const a = createReplica()
    const b = createReplica()
    render(<KanbanBoard tasks={a.tasks} />)
    addTask(b.tasks, { title: 'from elsewhere', column: 'in-progress' })
    act(() => syncReplicas(a, b))
    expect(within(columnEl('In Progress')).getByText('from elsewhere')).toBeTruthy()
  })

  it('disables every control when disabled', () => {
    const { tasks } = createReplica()
    addTask(tasks, { title: 'locked', column: 'todo' })
    render(<KanbanBoard tasks={tasks} disabled />)
    expect((screen.getByLabelText('Add task to To Do') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('Delete "locked"') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('NoteEditor', () => {
  const textarea = () => screen.getByLabelText('Technical notes (Markdown)') as HTMLTextAreaElement

  it('writes typing into the Y.Text', () => {
    const { notes } = createReplica()
    render(<NoteEditor notes={notes} />)
    fireEvent.change(textarea(), { target: { value: 'hello' } })
    expect(notes.toString()).toBe('hello')
    expect(textarea().value).toBe('hello')
  })

  it('ignores input beyond the maximum length', () => {
    const { notes } = createReplica()
    render(<NoteEditor notes={notes} />)
    fireEvent.change(textarea(), { target: { value: 'x'.repeat(MAX_NOTES_LENGTH + 1) } })
    expect(notes.length).toBe(0)
  })

  it('keeps the caret on the same characters when a REMOTE edit lands before it', () => {
    const a = createReplica()
    const b = createReplica()
    a.notes.insert(0, 'hello world')
    syncReplicas(a, b)
    render(<NoteEditor notes={a.notes} />)

    const el = textarea()
    el.focus()
    el.setSelectionRange(6, 6) // just before "world"
    fireEvent.keyUp(el) // the editor records the selection as a relative position

    b.notes.insert(0, '>> ') // another peer prepends 3 characters
    act(() => syncReplicas(a, b))

    expect(el.value).toBe('>> hello world')
    expect(el.selectionStart).toBe(9) // moved with its characters, not stuck at 6
    expect(el.selectionEnd).toBe(9)
  })

  it('does not move the caret when the remote edit lands after it', () => {
    const a = createReplica()
    const b = createReplica()
    a.notes.insert(0, 'hello world')
    syncReplicas(a, b)
    render(<NoteEditor notes={a.notes} />)
    const el = textarea()
    el.focus()
    el.setSelectionRange(2, 2)
    fireEvent.keyUp(el)
    b.notes.insert(11, '!!!')
    act(() => syncReplicas(a, b))
    expect(el.value).toBe('hello world!!!')
    expect(el.selectionStart).toBe(2)
  })
})
