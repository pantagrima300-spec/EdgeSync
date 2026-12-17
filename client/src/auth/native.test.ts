// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { ANDROID_REDIRECT_URI, nativeSignInOptions } from './native.ts'

afterEach(() => {
  delete (window as unknown as { Capacitor?: unknown }).Capacitor
})

describe('nativeSignInOptions', () => {
  it('is null in a browser and in the desktop app: they sign in on their own page', () => {
    expect(nativeSignInOptions()).toBeNull()
  })

  it('uses the custom-scheme redirect inside the Android app', () => {
    ;(window as unknown as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true }
    expect(nativeSignInOptions()?.redirectUri).toBe(ANDROID_REDIRECT_URI)
  })

  it('the redirect uses the app id as its scheme and has no host (what the manifest intent filter declares)', () => {
    const u = new URL(ANDROID_REDIRECT_URI)
    expect(u.protocol).toBe('app.edgesync.mobile:')
    expect(u.host).toBe('')
  })
})
