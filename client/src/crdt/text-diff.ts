// Minimal-diff bridge between a <textarea> (which only hands us the NEW full string)
// and a Y.Text (which wants precise insert/delete operations).
//
// Why not `ytext.delete(0, len); ytext.insert(0, newValue)` on each keystroke?
// That tombstones and re-creates every character on every keystroke: the update is as
// big as the document, and a concurrent edit by another peer anywhere in the document
// is destroyed because "their" characters were deleted. A minimal diff touches only the
// characters that actually changed, so concurrent edits elsewhere survive.
//
// Y.Text indexes are UTF-16 code units, the same unit as JS string indexes and
// <textarea> selection offsets, so indexes translate without conversion.
import * as Y from 'yjs'
import { assertWritable } from './readonly.ts'

export interface TextEdit {
  index: number
  deleteCount: number
  insert: string
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff

/**
 * Algorithm: strip the longest common prefix and the longest common suffix; whatever
 * remains in the middle is "delete this range, insert that string". O(n) time.
 *
 * `caret` (the textarea's selectionStart AFTER the edit) breaks ties when the diff is
 * ambiguous. Typing "a" into "aa" gives "aaa", but WHERE was it typed: start, middle or
 * end? The suffix is matched first, so without a caret the edit lands at the earliest
 * possible index, which is wrong if the user typed at the end, and the wrong position
 * changes how concurrent edits merge. Typing inserts end at the caret, so the text after
 * the caret is unchanged; that caps how long the common suffix may be.
 *
 * Surrogate pairs (emoji): never split a pair across the edit boundary.
 */
export function computeEdit(oldText: string, newText: string, caret?: number): TextEdit | null {
  if (oldText === newText) return null

  const maxSuffix = Math.min(
    oldText.length,
    newText.length,
    caret === undefined ? Infinity : Math.max(0, newText.length - caret),
  )
  let suffix = 0
  while (
    suffix < maxSuffix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix++
  }
  // The suffix must not start in the middle of a pair (its first unit a low surrogate).
  if (suffix > 0 && isLowSurrogate(oldText.charCodeAt(oldText.length - suffix))) suffix--

  const maxPrefix = Math.min(oldText.length, newText.length) - suffix
  let prefix = 0
  while (prefix < maxPrefix && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) prefix++
  // The prefix must not end in the middle of a pair (its last unit a high surrogate).
  if (prefix > 0 && isHighSurrogate(oldText.charCodeAt(prefix - 1))) prefix--

  return {
    index: prefix,
    deleteCount: oldText.length - prefix - suffix,
    insert: newText.slice(prefix, newText.length - suffix),
  }
}

/** Applies the edit as ONE transaction (one Yjs update). */
export function applyTextEdit(ytext: Y.Text, edit: TextEdit): void {
  assertWritable(ytext.doc)
  const run = () => {
    if (edit.deleteCount > 0) ytext.delete(edit.index, edit.deleteCount)
    if (edit.insert.length > 0) ytext.insert(edit.index, edit.insert)
  }
  if (ytext.doc) ytext.doc.transact(run)
  else run()
}

/** Make `ytext` equal `nextValue` with the smallest edit. Returns whether anything changed. */
export function syncTextToYText(ytext: Y.Text, nextValue: string, caret?: number): boolean {
  const edit = computeEdit(ytext.toString(), nextValue, caret)
  if (!edit) return false
  applyTextEdit(ytext, edit)
  return true
}
