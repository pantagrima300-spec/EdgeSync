import { describe, expect, it } from 'vitest'
import { isAndroidApp, isDesktopApp, isNativeApp } from './env.ts'

describe('isDesktopApp', () => {
  it('is true only when the Tauri bridge is present', () => {
    expect(isDesktopApp({ __TAURI_INTERNALS__: {} })).toBe(true)
    expect(isDesktopApp({})).toBe(false)
    expect(isDesktopApp({ __TAURI__: {} })).toBe(false)
    expect(isDesktopApp(undefined)).toBe(false)
  })

  it('isAndroidApp is true only when the Capacitor bridge says it is a native platform', () => {
    expect(isAndroidApp({ Capacitor: { isNativePlatform: () => true } })).toBe(true)
    expect(isAndroidApp({ Capacitor: { isNativePlatform: () => false } })).toBe(false) // the web build of Capacitor
    expect(isAndroidApp({ Capacitor: {} })).toBe(false)
    expect(isAndroidApp({ Capacitor: { isNativePlatform: () => { throw new Error('x') } } })).toBe(false)
    expect(isAndroidApp({})).toBe(false)
    expect(isAndroidApp(undefined)).toBe(false)
  })

  it('isNativeApp is either shell and nothing else', () => {
    expect(isNativeApp({ __TAURI_INTERNALS__: {} })).toBe(true)
    expect(isNativeApp({ Capacitor: { isNativePlatform: () => true } })).toBe(true)
    expect(isNativeApp({})).toBe(false)
  })
})
