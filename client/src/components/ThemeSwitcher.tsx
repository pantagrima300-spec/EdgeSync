import { useEffect, useState } from 'react'
import { THEME_CHOICES, applyTheme, isThemeChoice, readThemeChoice, saveThemeChoice, type ThemeChoice } from '../theme.ts'

/** A small "Theme" menu for the header. The choice is kept on this device. */
export function ThemeSwitcher() {
  const [choice, setChoice] = useState<ThemeChoice>(() => readThemeChoice())

  useEffect(() => {
    applyTheme(choice)
    if (choice !== 'system' || typeof matchMedia !== 'function') return
    // "Match system": follow the operating system while the page is open.
    const mq = matchMedia('(prefers-color-scheme: dark)')
    const on = () => applyTheme('system')
    mq.addEventListener?.('change', on)
    return () => mq.removeEventListener?.('change', on)
  }, [choice])

  return (
    <label className="theme-switch">
      <span className="visually-hidden">Theme</span>
      <select
        aria-label="Theme"
        value={choice}
        onChange={(e) => {
          const v = e.target.value
          if (!isThemeChoice(v)) return
          saveThemeChoice(v)
          setChoice(v)
        }}
      >
        {THEME_CHOICES.map((c) => (
          <option key={c.value} value={c.value}>{c.label}</option>
        ))}
      </select>
    </label>
  )
}
