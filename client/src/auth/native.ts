// Sign-in inside the Android app. The WebView cannot follow a server redirect back to its own origin (the redirect
// never reaches the app's local file handler), and identity providers increasingly refuse embedded WebViews, so the
// sign-in happens in the system browser and comes back through a custom URL scheme that only this app registers.
//
//   app opens Chrome Custom Tab -> person signs in -> provider redirects to app.edgesync.mobile:/callback?code=...
//   -> Android starts this app with that URL -> the provider finishes the sign-in (state + PKCE verifier are in
//   sessionStorage, which survives while the app is in the background).
import { isAndroidApp } from '../pwa/env.ts'
import type { AuthProvider } from './provider.ts'

/** Must match the intent filter in android/app/src/main/AndroidManifest.xml and the provider's registered redirect URI. */
export const ANDROID_REDIRECT_URI = 'app.edgesync.mobile:/callback'

export interface NativeSignIn {
  readonly redirectUri: string
  navigate(url: string): Promise<void>
}

/** Options for the OIDC provider when running inside the Android app; null in a browser or the desktop app. */
export function nativeSignInOptions(): NativeSignIn | null {
  if (!isAndroidApp()) return null
  return {
    redirectUri: ANDROID_REDIRECT_URI,
    async navigate(url) {
      const { Browser } = await import('@capacitor/browser')
      await Browser.open({ url })
    },
  }
}

/** Hands the provider every URL the operating system opens this app with, and closes the browser tab. */
export async function listenForSignInRedirect(provider: AuthProvider): Promise<void> {
  const [{ App }, { Browser }] = await Promise.all([import('@capacitor/app'), import('@capacitor/browser')])
  await App.addListener('appUrlOpen', ({ url }) => {
    if (!url.startsWith(ANDROID_REDIRECT_URI)) return
    void Browser.close().catch(() => {}) // already closed on some devices
    void provider.completeSignIn?.(url)
  })
  // The app may have been started by the redirect itself (it was killed while the browser was open).
  const launch = await App.getLaunchUrl()
  if (launch?.url?.startsWith(ANDROID_REDIRECT_URI)) void provider.completeSignIn?.(launch.url)
}
