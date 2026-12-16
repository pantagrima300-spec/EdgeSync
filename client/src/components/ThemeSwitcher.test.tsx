// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { THEME_KEY } from '../theme.ts'
import { ThemeSwitcher } from './ThemeSwitcher.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.theme
})

function stubSystem(dark: boolean) {
  const listeners = new Set<() => void>()
  let isDark = dark
  vi.stubGlobal('matchMedia', () => ({
    get matches() { return isDark },
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  }))
  return { set: (d: boolean) => { isDark = d; listeners.forEach((l) => l()) }, listeners }
}

describe('ThemeSwitcher', () => {
  it('offers the four choices and starts on "Match system"', () => {
    stubSystem(false)
    render(<ThemeSwitcher />)
    const select = screen.getByRole('combobox', { name: 'Theme' }) as HTMLSelectElement
    expect([...select.options].map((o) => o.textContent)).toEqual(['Match system', 'Light', 'Dark', 'Neon'])
    expect(select.value).toBe('system')
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('applies and remembers a choice, and returns to the system setting', () => {
    stubSystem(true)
    render(<ThemeSwitcher />)
    const select = screen.getByRole('combobox', { name: 'Theme' })
    fireEvent.change(select, { target: { value: 'neon' } })
    expect(document.documentElement.dataset.theme).toBe('neon')
    expect(localStorage.getItem(THEME_KEY)).toBe('neon')
    fireEvent.change(select, { target: { value: 'light' } })
    expect(document.documentElement.dataset.theme).toBe('light')
    fireEvent.change(select, { target: { value: 'system' } })
    expect(document.documentElement.dataset.theme).toBe('dark') // the system is dark
    expect(localStorage.getItem(THEME_KEY)).toBeNull()
  })

  it('restores a stored choice on load', () => {
    stubSystem(false)
    localStorage.setItem(THEME_KEY, 'dark')
    render(<ThemeSwitcher />)
    expect((screen.getByRole('combobox', { name: 'Theme' }) as HTMLSelectElement).value).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('follows the operating system live only while on "Match system", and cleans up its listener', () => {
    const sys = stubSystem(false)
    const { unmount } = render(<ThemeSwitcher />)
    expect(document.documentElement.dataset.theme).toBe('light')
    sys.set(true)
    expect(document.documentElement.dataset.theme).toBe('dark')
    fireEvent.change(screen.getByRole('combobox', { name: 'Theme' }), { target: { value: 'neon' } })
    expect(sys.listeners.size).toBe(0) // not listening once the person chose a theme
    sys.set(false)
    expect(document.documentElement.dataset.theme).toBe('neon')
    fireEvent.change(screen.getByRole('combobox', { name: 'Theme' }), { target: { value: 'system' } })
    expect(sys.listeners.size).toBe(1)
    unmount()
    expect(sys.listeners.size).toBe(0)
  })
})
