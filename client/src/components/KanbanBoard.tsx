import { useCallback, useMemo, useState, type DragEvent, type FormEvent } from 'react'
import type * as Y from 'yjs'
import { COLUMNS, COLUMN_LABELS, type ColumnId, type TaskMap } from '../crdt/schema.ts'
import { ReadOnlyError } from '../crdt/readonly.ts'
import { addTask, deleteTask, groupByColumn, MAX_TITLE_LENGTH, moveTask, TaskValidationError, updateTitle } from '../crdt/tasks.ts'
import { useTasks } from '../store/useTasks.ts'
import { DRAG_MIME, TaskCard, type CardActions } from './TaskCard.tsx'

interface Props {
  tasks: Y.Map<TaskMap>
  disabled?: boolean
}

function AddTaskForm({ column, disabled, onAdd }: {
  column: ColumnId
  disabled: boolean
  onAdd: (column: ColumnId, title: string) => string | null
}) {
  const [title, setTitle] = useState('')
  const [error, setError] = useState<string | null>(null)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const problem = onAdd(column, title)
    setError(problem)
    if (!problem) setTitle('')
  }

  return (
    <form className="add-form" onSubmit={submit}>
      <input
        aria-label={`Add task to ${COLUMN_LABELS[column]}`}
        placeholder="Add a task…"
        value={title}
        maxLength={MAX_TITLE_LENGTH}
        disabled={disabled}
        onChange={(e) => {
          setTitle(e.target.value)
          setError(null)
        }}
      />
      {error && <p className="form-error" role="alert">{error}</p>}
    </form>
  )
}

export function KanbanBoard({ tasks, disabled = false }: Props) {
  const list = useTasks(tasks)
  const grouped = useMemo(() => groupByColumn(list), [list])
  const [error, setError] = useState<string | null>(null)

  // Run a mutation; surface validation errors instead of crashing the tree.
  // `inline` errors are returned to the caller (the add form shows its own); otherwise
  // they go to the board-level alert. Never both, so a screen reader announces it once.
  const guard = useCallback((fn: () => void, inline = false): string | null => {
    try {
      fn()
      setError(null)
      return null
    } catch (err) {
      const expected = err instanceof TaskValidationError || err instanceof ReadOnlyError
      const message = expected ? err.message : 'Something went wrong'
      if (!expected) console.error(err)
      if (!inline) setError(message)
      return message
    }
  }, [])

  // Stable callbacks (deps change only if the Y.Map does) so memoized cards stay memoized.
  const actions: CardActions = useMemo(
    () => ({
      onMove: (id, column, beforeId) => void guard(() => moveTask(tasks, id, column, beforeId)),
      onRename: (id, title) => void guard(() => updateTitle(tasks, id, title)),
      onDelete: (id) => void guard(() => deleteTask(tasks, id)),
    }),
    [tasks, guard],
  )
  const onAdd = useCallback(
    (column: ColumnId, title: string) => guard(() => void addTask(tasks, { title, column }), true),
    [tasks, guard],
  )

  const onColumnDrop = (column: ColumnId) => (e: DragEvent) => {
    const id = e.dataTransfer.getData(DRAG_MIME)
    if (!id || disabled) return
    e.preventDefault()
    actions.onMove(id, column, null)
  }

  return (
    <section className="board" aria-label="Kanban board">
      {error && <p className="form-error board-error" role="alert">{error}</p>}
      <div className="columns">
        {COLUMNS.map((column) => {
          const cards = grouped[column]
          return (
            <div
              key={column}
              className="column"
              onDragOver={(e) => e.dataTransfer.types.includes(DRAG_MIME) && e.preventDefault()}
              onDrop={onColumnDrop(column)}
            >
              <h2>
                {COLUMN_LABELS[column]} <span className="count">{cards.length}</span>
              </h2>
              {cards.length === 0 && <p className="empty">No tasks yet</p>}
              <ul>
                {cards.map((task, i) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    upBeforeId={i > 0 ? cards[i - 1].id : null}
                    downBeforeId={i < cards.length - 1 ? (cards[i + 2]?.id ?? null) : undefined}
                    disabled={disabled}
                    {...actions}
                  />
                ))}
              </ul>
              <AddTaskForm column={column} disabled={disabled} onAdd={onAdd} />
            </div>
          )
        })}
      </div>
    </section>
  )
}
