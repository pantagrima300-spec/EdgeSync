import { describe, expect, it, vi } from 'vitest'
import { MAX_TITLE_LENGTH } from '../crdt/tasks.ts'
import { PENDING_SHARE_KEY, capturePendingShare, clearPendingShare, parseShare, readPendingShare } from './shareTarget.ts'

const mem = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m }
}

describe('parseShare', () => {
  it('uses the text, and appends a url that is not already inside it', () => {
    expect(parseShare('?text=Read%20this&url=https%3A%2F%2Fa.test%2Fx')?.title).toBe('Read this https://a.test/x')
    expect(parseShare('?text=See%20https%3A%2F%2Fa.test%2Fx&url=https%3A%2F%2Fa.test%2Fx')?.title).toBe('See https://a.test/x')
  })
  it('falls back to the title, then to the url alone', () => {
    expect(parseShare('?title=Page%20title')?.title).toBe('Page title')
    expect(parseShare('?url=https%3A%2F%2Fa.test')?.title).toBe('https://a.test')
  })
  it('prefers text over title (Android puts the page title in `title` and the useful text in `text`)', () => {
    expect(parseShare('?title=Ignored&text=Chosen')?.title).toBe('Chosen')
  })
  it('collapses whitespace and newlines', () => {
    expect(parseShare('?text=a%0A%0A%20%20b%09c')?.title).toBe('a b c')
  })
  it('returns null when nothing usable was shared', () => {
    expect(parseShare('')).toBeNull()
    expect(parseShare('?text=%20%20&title=&url=')).toBeNull()
    expect(parseShare('?other=1')).toBeNull()
  })
  it('cuts text that is longer than a task title, and says so', () => {
    const long = 'x'.repeat(500)
    const s = parseShare('?text=' + long)!
    expect(s.title.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH)
    expect(s.title.endsWith('…')).toBe(true)
    expect(s.shortened).toBe(true)
    const exact = parseShare('?text=' + 'y'.repeat(MAX_TITLE_LENGTH))!
    expect(exact.title.length).toBe(MAX_TITLE_LENGTH)
    expect(exact.shortened).toBe(false)
  })
  it('keeps markup as plain text (it is never rendered as HTML)', () => {
    expect(parseShare('?text=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E')?.title).toBe('<img src=x onerror=alert(1)>')
  })
})

describe('capturePendingShare', () => {
  it('remembers a share opened at the share path and replaces the URL with "/"', () => {
    const s = mem()
    const replaceState = vi.fn()
    const got = capturePendingShare({ pathname: '/share-target', search: '?text=Hello' }, { replaceState }, s)
    expect(got?.title).toBe('Hello')
    expect(replaceState).toHaveBeenCalledWith(null, '', '/')
    expect(readPendingShare(s)?.title).toBe('Hello')
  })
  it('ignores the query on any other path (a plain link with ?text= does nothing)', () => {
    const s = mem()
    const replaceState = vi.fn()
    expect(capturePendingShare({ pathname: '/', search: '?text=Hello' }, { replaceState }, s)).toBeNull()
    expect(replaceState).not.toHaveBeenCalled()
    expect(s.m.size).toBe(0)
  })
  it('returns an earlier pending share on a normal load, and clearing removes it', () => {
    const s = mem()
    s.setItem(PENDING_SHARE_KEY, JSON.stringify({ title: 'Earlier', shortened: false }))
    expect(capturePendingShare({ pathname: '/', search: '' }, { replaceState: vi.fn() }, s)?.title).toBe('Earlier')
    clearPendingShare(s)
    expect(readPendingShare(s)).toBeNull()
  })
  it('still cleans the URL for an empty share, and keeps a previous pending one', () => {
    const s = mem()
    const replaceState = vi.fn()
    expect(capturePendingShare({ pathname: '/share-target', search: '' }, { replaceState }, s)).toBeNull()
    expect(replaceState).toHaveBeenCalled()
  })
  it('survives blocked storage', () => {
    const blocked = { getItem: () => { throw new Error('no') }, setItem: () => { throw new Error('no') }, removeItem: () => { throw new Error('no') } }
    const got = capturePendingShare({ pathname: '/share-target', search: '?text=Hi' }, { replaceState: vi.fn() }, blocked)
    expect(got?.title).toBe('Hi')
    expect(() => clearPendingShare(blocked)).not.toThrow()
    expect(readPendingShare(blocked)).toBeNull()
  })
  it('rejects tampered stored values', () => {
    const s = mem()
    for (const bad of ['not json', '{}', JSON.stringify({ title: '' }), JSON.stringify({ title: 'x'.repeat(MAX_TITLE_LENGTH + 1) }), JSON.stringify({ title: 5 })]) {
      s.setItem(PENDING_SHARE_KEY, bad)
      expect(readPendingShare(s), bad).toBeNull()
    }
  })
})
