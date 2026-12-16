import { describe, expect, it } from 'vitest'
import { isDesktopApp } from './env.ts'

describe('isDesktopApp', () => {
  it('is true only when the Tauri bridge is present', () => {
    expect(isDesktopApp({ __TAURI_INTERNALS__: {} })).toBe(true)
    expect(isDesktopApp({})).toBe(false)
    expect(isDesktopApp({ __TAURI__: {} })).toBe(false)
    expect(isDesktopApp(undefined)).toBe(false)
  })
})
