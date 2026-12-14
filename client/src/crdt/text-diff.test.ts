import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { createReplica, syncReplicas } from '../test/helpers.ts'
import { applyTextEdit, computeEdit, syncTextToYText } from './text-diff.ts'

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff
const applyPlain =(text: string, e: { index: number; deleteCount: number; insert: string }) =>
  text.slice(0, e.index) + e.insert + text.slice(e.index + e.deleteCount)

describe('computeEdit', () => {
  it('returns null when nothing changed', () => {
    expect(computeEdit('same', 'same')).toBeNull()
  })

  it('describes insert, delete and replace minimally', () => {
    // Doubled letter: index 2 and 3 are both valid; suffix-first picks 2 (see caret test).
    expect(computeEdit('helo', 'hello')).toEqual({ index: 2, deleteCount: 0, insert: 'l' })
    expect(computeEdit('hello', 'helo')).toEqual({ index: 2, deleteCount: 1, insert: '' })
    expect(computeEdit('the cat sat', 'the dog sat')).toEqual({ index: 4, deleteCount: 3, insert: 'dog' })
    expect(computeEdit('', 'abc')).toEqual({ index: 0, deleteCount: 0, insert: 'abc' })
    expect(computeEdit('abc', '')).toEqual({ index: 0, deleteCount: 3, insert: '' })
  })

  it('uses the caret to place ambiguous edits where the user typed', () => {
    // "aa" -> "aaa" is ambiguous. With no caret the suffix is matched first (index 0).
    expect(computeEdit('aa', 'aaa')).toEqual({ index: 0, deleteCount: 0, insert: 'a' })
    // Typed at the very end: caret = 3, nothing after it may be treated as unchanged suffix.
    expect(computeEdit('aa', 'aaa', 3)).toEqual({ index: 2, deleteCount: 0, insert: 'a' })
    // Typed in the middle: caret = 2.
    expect(computeEdit('aa', 'aaa', 2)).toEqual({ index: 1, deleteCount: 0, insert: 'a' })
    // Backspace in "aaa" with the caret at 1 deletes the FIRST a.
    expect(computeEdit('aaa', 'aa', 0)).toEqual({ index: 0, deleteCount: 1, insert: '' })
  })

  it('never splits a surrogate pair at the edit boundary', () => {
    // U+1F600 and U+1F601 share the same high surrogate.
    const edit = computeEdit('a\u{1F600}b', 'a\u{1F601}b')!
    expect(edit).toEqual({ index: 1, deleteCount: 2, insert: '\u{1F601}' })
    // Different high surrogate, same low surrogate.
    const lowShared = computeEdit('x😀', 'x🈀')!
    expect(lowShared.index).toBe(1)
    expect(lowShared.deleteCount).toBe(2)
    expect(lowShared.insert).toBe('🈀')
  })

  it('always reproduces the new text (seeded fuzz, any caret)', () => {
    let seed = 1234567
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
    const alphabet = ['a', 'b', ' ', '\n', '\u{1F600}', '\u{1F601}', 'é']
    const word = (n: number) => Array.from({ length: n }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('')
    for (let i = 0; i < 3000; i++) {
      const a = word(Math.floor(rand() * 12))
      // Derive b from a by whole code points so both strings stay well-formed.
      const points = Array.from(a)
      const b = rand() < 0.5
        ? word(Math.floor(rand() * 12))
        : [...points.slice(0, 2), word(2), ...points.slice(3)].join('')
      const caret = rand() < 0.3 ? undefined : Math.floor(rand() * (b.length + 1))
      const edit = computeEdit(a, b, caret)
      const result = edit ? applyPlain(a, edit) : a
      expect(result).toBe(b)
      if (edit) {
        // The edit range in `a` must never cut a surrogate pair in half.
        for (const cut of [edit.index, edit.index + edit.deleteCount]) {
          const splits = cut > 0 && cut < a.length && isHigh(a.charCodeAt(cut - 1)) && isLow(a.charCodeAt(cut))
          expect(splits).toBe(false)
        }
      }
    }
  })
})

describe('syncTextToYText', () => {
  it('writes a minimal update, not the whole document', () => {
    const doc = new Y.Doc()
    const text = doc.getText('notes')
    text.insert(0, 'x'.repeat(5000))
    const sizes: number[] = []
    doc.on('update', (u: Uint8Array) => sizes.push(u.length))
    syncTextToYText(text, 'x'.repeat(2500) + 'Y' + 'x'.repeat(2500), 2501)
    expect(text.toString()).toBe('x'.repeat(2500) + 'Y' + 'x'.repeat(2500))
    expect(sizes).toHaveLength(1) // one transaction
    expect(sizes[0]).toBeLessThan(50) // a few bytes, not ~5000
  })

  it('applies a replace as a single transaction', () => {
    const doc = new Y.Doc()
    const text = doc.getText('notes')
    text.insert(0, 'the cat sat')
    let updates = 0
    doc.on('update', () => updates++)
    applyTextEdit(text, { index: 4, deleteCount: 3, insert: 'dog' })
    expect(text.toString()).toBe('the dog sat')
    expect(updates).toBe(1)
  })
})

describe('concurrent text editing (two offline replicas)', () => {
  const seeded = (initial: string) => {
    const a = createReplica()
    const b = createReplica()
    a.notes.insert(0, initial)
    syncReplicas(a, b)
    return { a, b }
  }

  it('keeps edits made in DIFFERENT places by two peers', () => {
    const { a, b } = seeded('Title\n\nbody text here')
    syncTextToYText(a.notes, 'My Title\n\nbody text here')
    syncTextToYText(b.notes, 'Title\n\nbody text here, extended')
    syncReplicas(a, b)
    expect(a.notes.toString()).toBe('My Title\n\nbody text here, extended')
    expect(b.notes.toString()).toBe(a.notes.toString())
  })

  it('keeps BOTH insertions at the same position, in a deterministic order', () => {
    const { a, b } = seeded('ab')
    syncTextToYText(a.notes, 'aXb', 2)
    syncTextToYText(b.notes, 'aYb', 2)
    syncReplicas(a, b)
    expect(a.notes.toString()).toBe(b.notes.toString())
    expect([...a.notes.toString()].sort().join('')).toBe('XYab')
  })

  it('LIMITATION: replacing the same word concurrently can interleave both edits', () => {
    // The diff is character-level and knows nothing about words. A turns "cat" into "dog"
    // (delete 3, insert 3). B turns "cat" into "cow", which shares the "c", so B's diff
    // is only "at" -> "ow". Deletes merge, both inserts survive: a character salad.
    // Both replicas still converge to the SAME string; no data corruption, just an
    // unintended result a human would have to tidy up.
    const { a, b } = seeded('a cat sat')
    syncTextToYText(a.notes, 'a dog sat')
    syncTextToYText(b.notes, 'a cow sat')
    syncReplicas(a, b)
    const merged = a.notes.toString()
    expect(merged).toBe(b.notes.toString())
    expect(merged).toMatch(/^a (dogow|owdog) sat$/)
  })
})
