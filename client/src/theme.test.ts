// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { THEME_COLORS, THEME_KEY, applyTheme, isThemeChoice, readThemeChoice, resolveTheme, saveThemeChoice, type ThemeChoice } from './theme.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  delete document.documentElement.dataset.theme
  delete document.documentElement.dataset.themeChoice
})

const stubDark = (dark: boolean) =>
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('dark') ? dark : false, addEventListener() {}, removeEventListener() {} }))

describe('theme choice', () => {
  it('follows the system for "system" and ignores the system for an explicit choice', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
    for (const dark of [true, false]) {
      expect(resolveTheme('light', dark)).toBe('light')
      expect(resolveTheme('dark', dark)).toBe('dark')
      expect(resolveTheme('neon', dark)).toBe('neon')
    }
  })

  it('accepts only the four known values and falls back to "system" for anything else', () => {
    expect(['system', 'light', 'dark', 'neon'].every(isThemeChoice)).toBe(true)
    expect(isThemeChoice('purple')).toBe(false)
    expect(isThemeChoice(null)).toBe(false)
    localStorage.setItem(THEME_KEY, 'purple')
    expect(readThemeChoice()).toBe('system')
    expect(readThemeChoice({ getItem: () => { throw new Error('blocked') } })).toBe('system')
  })

  it('stores an explicit choice and removes the key for "system"', () => {
    saveThemeChoice('neon')
    expect(localStorage.getItem(THEME_KEY)).toBe('neon')
    expect(readThemeChoice()).toBe('neon')
    saveThemeChoice('system')
    expect(localStorage.getItem(THEME_KEY)).toBeNull()
    expect(() => saveThemeChoice('dark', { setItem: () => { throw new Error('full') }, removeItem() {} })).not.toThrow()
  })

  it('puts the resolved theme on <html>', () => {
    stubDark(true)
    expect(applyTheme('system')).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.themeChoice).toBe('system')
    expect(applyTheme('neon')).toBe('neon')
    expect(document.documentElement.dataset.theme).toBe('neon')
  })
})

describe('the pre-paint script in index.html', () => {
  const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1]

  it('exists', () => {
    expect(script).toBeTruthy()
  })

  it('picks the same theme as resolveTheme for every stored value and system setting (including junk)', () => {
    const stored: Array<string | null> = [null, 'system', 'light', 'dark', 'neon', 'purple', '']
    for (const s of stored) {
      for (const dark of [true, false]) {
        localStorage.clear()
        if (s !== null) localStorage.setItem(THEME_KEY, s)
        stubDark(dark)
        delete document.documentElement.dataset.theme
        new Function(script!)()
        const choice: ThemeChoice = isThemeChoice(s) ? s : 'system'
        expect(document.documentElement.dataset.theme, `stored=${String(s)} dark=${dark}`).toBe(resolveTheme(choice, dark))
      }
    }
  })

  it('does not throw when storage is blocked', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked') } })
    stubDark(false)
    expect(() => new Function(script!)()).not.toThrow()
    expect(document.documentElement.dataset.theme).toBe('light')
  })
})

describe('theme-color meta (browser and OS chrome)', () => {
  const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]
  const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
  const themes = ['light', 'dark', 'neon'] as const

  const withMeta = () => {
    document.head.innerHTML = '<meta name="theme-color" content="#000000" />'
    return () => document.querySelector('meta[name="theme-color"]')!.getAttribute('content')
  }

  it('applyTheme sets the meta to the resolved theme colour', () => {
    const read = withMeta()
    for (const t of themes) {
      applyTheme(t)
      expect(read()).toBe(THEME_COLORS[t])
    }
    stubDark(true)
    applyTheme('system')
    expect(read()).toBe(THEME_COLORS.dark)
  })

  it('applyTheme works when the page has no theme-color meta', () => {
    document.head.innerHTML = ''
    expect(() => applyTheme('neon')).not.toThrow()
  })

  it('the pre-paint script sets the same colour as THEME_COLORS', () => {
    for (const t of themes) {
      const read = withMeta()
      localStorage.setItem(THEME_KEY, t)
      stubDark(false)
      new Function(script)()
      expect(read(), t).toBe(THEME_COLORS[t])
    }
  })

  it('each colour equals that theme\'s --bg in index.css', () => {
    for (const t of themes) {
      const block = new RegExp("\\[data-theme='" + t + "'\\]\\s*\\{[^}]*?--bg:\\s*(#[0-9a-f]{6})", 'i').exec(css)
      expect(block?.[1]?.toLowerCase(), t).toBe(THEME_COLORS[t])
    }
  })
})
