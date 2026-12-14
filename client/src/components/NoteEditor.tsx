import { useCallback, useLayoutEffect, useRef, type ChangeEvent } from 'react'
import * as Y from 'yjs'
import { MAX_NOTES_LENGTH } from '../crdt/schema.ts'
import { syncTextToYText } from '../crdt/text-diff.ts'
import { useYText } from '../store/useYText.ts'

interface Props {
  notes: Y.Text
  disabled?: boolean
}

/**
 * Controlled textarea bound to a Y.Text.
 *   typing  -> syncTextToYText (minimal diff) -> Y.Text -> useYText -> value prop
 * The CRDT is the single source of truth; React state never holds a second copy.
 *
 * Caret preservation: when a REMOTE edit changes the text, setting `value` would normally
 * throw the caret to the end. We remember the selection as Yjs RelativePositions (anchored
 * to characters, not numbers) and restore it after render. Integer offsets would drift
 * when someone inserts text before the caret; relative positions follow the characters.
 */
export function NoteEditor({ notes, disabled = false }: Props) {
  const value = useYText(notes)
  const ref = useRef<HTMLTextAreaElement>(null)
  const selection = useRef<{ start: Y.RelativePosition; end: Y.RelativePosition } | null>(null)

  const captureSelection = useCallback(() => {
    const el = ref.current
    if (!el) return
    const clamp = (n: number) => Math.min(n, notes.length)
    selection.current = {
      start: Y.createRelativePositionFromTypeIndex(notes, clamp(el.selectionStart)),
      end: Y.createRelativePositionFromTypeIndex(notes, clamp(el.selectionEnd)),
    }
  }, [notes])

  // Runs after every value change. For a local edit the restored offsets equal the DOM's,
  // so it is a no-op; for a remote edit it moves the caret back to the same characters.
  useLayoutEffect(() => {
    const el = ref.current
    const saved = selection.current
    const doc = notes.doc
    if (!el || !saved || !doc || document.activeElement !== el) return
    const start = Y.createAbsolutePositionFromRelativePosition(saved.start, doc)
    const end = Y.createAbsolutePositionFromRelativePosition(saved.end, doc)
    if (start && end && (el.selectionStart !== start.index || el.selectionEnd !== end.index)) {
      el.setSelectionRange(start.index, end.index)
    }
  }, [value, notes])

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget
    if (el.value.length > MAX_NOTES_LENGTH) return // controlled: React restores the old value
    syncTextToYText(notes, el.value, el.selectionStart)
    captureSelection()
  }

  return (
    <section className="notes" aria-label="Technical notes">
      <div className="notes-head">
        <h2>Notes</h2>
        <span className="count">{value.length.toLocaleString()} / {MAX_NOTES_LENGTH.toLocaleString()}</span>
      </div>
      <textarea
        ref={ref}
        aria-label="Technical notes (Markdown)"
        placeholder="Write technical notes in Markdown…"
        spellCheck={false}
        value={value}
        disabled={disabled}
        onChange={onChange}
        onSelect={captureSelection}
        onKeyUp={captureSelection}
        onMouseUp={captureSelection}
        onFocus={captureSelection}
      />
    </section>
  )
}
