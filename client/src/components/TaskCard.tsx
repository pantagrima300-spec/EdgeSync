import { memo, useState, type DragEvent, type KeyboardEvent } from 'react'
import { COLUMNS, COLUMN_LABELS, type ColumnId, type Task } from '../crdt/schema.ts'
import { MAX_TITLE_LENGTH } from '../crdt/tasks.ts'

export const DRAG_MIME = 'application/x-edgesync-task'

export interface CardActions {
  onMove(taskId: string, column: ColumnId, beforeId: string | null): void
  onRename(taskId: string, title: string): void
  onDelete(taskId: string): void
}

interface Props extends CardActions {
  task: Task
  /** id to insert before when moving up (the previous card), or null if first. */
  upBeforeId: string | null
  /** id to insert before when moving down (the card after next), or null = end; undefined if last. */
  downBeforeId: string | null | undefined
  disabled: boolean
}

/** Memoized: only re-renders when its own task (or the stable action callbacks) change. */
export const TaskCard = memo(function TaskCard({
  task, upBeforeId, downBeforeId, disabled, onMove, onRename, onDelete,
}: Props) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(task.title)

  const colIndex = COLUMNS.indexOf(task.column)
  const left = colIndex > 0 ? COLUMNS[colIndex - 1] : null
  const right = colIndex < COLUMNS.length - 1 ? COLUMNS[colIndex + 1] : null

  const startEdit = () => {
    if (disabled) return
    setDraft(task.title)
    setEditing(true)
  }
  const commit = () => {
    setEditing(false)
    if (draft.trim() && draft.trim() !== task.title) onRename(task.id, draft)
  }
  const onEditKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') commit()
    if (e.key === 'Escape') setEditing(false)
  }

  const onDragStart = (e: DragEvent) => {
    e.dataTransfer.setData(DRAG_MIME, task.id)
    e.dataTransfer.effectAllowed = 'move'
  }
  const onDrop = (e: DragEvent) => {
    const id = e.dataTransfer.getData(DRAG_MIME)
    if (!id || disabled) return
    e.preventDefault()
    e.stopPropagation() // the column's own drop handler would append to the end
    if (id !== task.id) onMove(id, task.column, task.id)
  }

  return (
    <li
      className="card"
      draggable={!editing && !disabled}
      onDragStart={onDragStart}
      onDragOver={(e) => e.dataTransfer.types.includes(DRAG_MIME) && e.preventDefault()}
      onDrop={onDrop}
    >
      {editing ? (
        <input
          className="card-edit"
          autoFocus
          aria-label="Task title"
          value={draft}
          maxLength={MAX_TITLE_LENGTH}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onEditKey}
          onBlur={commit}
        />
      ) : (
        <button className="card-title" onClick={startEdit} disabled={disabled} title="Click to edit">
          {task.title}
        </button>
      )}
      <div className="card-actions">
        {left && (
          <button disabled={disabled} aria-label={`Move "${task.title}" to ${COLUMN_LABELS[left]}`}
            onClick={() => onMove(task.id, left, null)}>←</button>
        )}
        {right && (
          <button disabled={disabled} aria-label={`Move "${task.title}" to ${COLUMN_LABELS[right]}`}
            onClick={() => onMove(task.id, right, null)}>→</button>
        )}
        <button disabled={disabled || upBeforeId === null} aria-label={`Move "${task.title}" up`}
          onClick={() => upBeforeId !== null && onMove(task.id, task.column, upBeforeId)}>↑</button>
        <button disabled={disabled || downBeforeId === undefined} aria-label={`Move "${task.title}" down`}
          onClick={() => downBeforeId !== undefined && onMove(task.id, task.column, downBeforeId)}>↓</button>
        <button disabled={disabled} className="danger" aria-label={`Delete "${task.title}"`}
          onClick={() => onDelete(task.id)}>✕</button>
      </div>
    </li>
  )
})
