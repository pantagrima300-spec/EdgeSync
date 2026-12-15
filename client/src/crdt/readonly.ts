// Read-only guard for viewers. The relay already drops a viewer's writes (docs/protocol.md), but if the
// client let a viewer edit anyway, those edits would sit in the viewer's local copy and IndexedDB and
// never reach anyone: the document would silently diverge. So the mutation functions refuse instead.
//
// Scope, honestly: this guards the mutators in this codebase (tasks.ts, text-diff.ts), i.e. every path the
// UI uses. It does not stop someone with devtools from calling doc.transact directly; the relay is the
// real enforcement for what other people see. Remote updates are not mutators and are never blocked.
import type * as Y from 'yjs'

export class ReadOnlyError extends Error {
  constructor() {
    super('This workspace is read-only for your role.')
    this.name = 'ReadOnlyError'
  }
}

const readOnlyDocs = new WeakSet<Y.Doc>()

export function setDocReadOnly(doc: Y.Doc, readOnly: boolean): void {
  if (readOnly) readOnlyDocs.add(doc)
  else readOnlyDocs.delete(doc)
}

export const isDocReadOnly = (doc: Y.Doc | null | undefined): boolean => !!doc && readOnlyDocs.has(doc)

/** Throws ReadOnlyError when the doc is marked read-only. Call BEFORE doing any other work. */
export function assertWritable(doc: Y.Doc | null | undefined): void {
  if (isDocReadOnly(doc)) throw new ReadOnlyError()
}
