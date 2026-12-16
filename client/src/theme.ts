// Colour themes: Light, Dark and Neon, or "system" (follow the operating system's light/dark setting).
// The choice is stored on this device only. index.html carries a tiny copy of resolveTheme() that runs before the
// first paint (so the page never flashes the wrong theme); theme.test.ts checks the two agree.
export type Theme = 'light' | 'dark' | 'neon'
export type ThemeChoice = 'system' | Theme

/** Browser/OS chrome colour per theme: equal to each theme's --bg in index.css (theme.test.ts checks). */
export const THEME_COLORS: Readonly<Record<Theme, string>> = { light: '#f4f5fa', dark: '#0f1117', neon: '#070814' }

export const THEME_KEY = 'edgesync.theme'
export const THEME_CHOICES: ReadonlyArray<{ value: ThemeChoice; label: string }> = [
  { value: 'system', label: 'Match system' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'neon', label: 'Neon' },
]

export function isThemeChoice(v: unknown): v is ThemeChoice {
  return v === 'system' || v === 'light' || v === 'dark' || v === 'neon'
}

export function resolveTheme(choice: ThemeChoice, systemPrefersDark: boolean): Theme {
  if (choice === 'system') return systemPrefersDark ? 'dark' : 'light'
  return choice
}

export function readThemeChoice(storage: Pick<Storage, 'getItem'> | null = safeStorage()): ThemeChoice {
  try {
    const v = storage?.getItem(THEME_KEY)
    return isThemeChoice(v) ? v : 'system'
  } catch {
    return 'system'
  }
}

export function saveThemeChoice(choice: ThemeChoice, storage: Pick<Storage, 'setItem' | 'removeItem'> | null = safeStorage()): void {
  try {
    if (choice === 'system') storage?.removeItem(THEME_KEY)
    else storage?.setItem(THEME_KEY, choice)
  } catch {
    // storage unavailable (private mode, quota): the theme still applies for this visit
  }
}

export function systemPrefersDark(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
}

/** Puts the resolved theme on <html data-theme="..."> so index.css can style it. */
export function applyTheme(choice: ThemeChoice, root: HTMLElement = document.documentElement): Theme {
  const theme = resolveTheme(choice, systemPrefersDark())
  root.dataset.theme = theme
  root.dataset.themeChoice = choice
  root.ownerDocument.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[theme])
  return theme
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}
