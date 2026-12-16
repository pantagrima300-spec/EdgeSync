/** True inside the Tauri desktop shell. The app is bundled there, so a service worker would add nothing. */
export function isDesktopApp(win: object | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  return !!win && '__TAURI_INTERNALS__' in win
}

/** True inside the Capacitor Android shell. The native bridge defines window.Capacitor with isNativePlatform(). */
export function isAndroidApp(win: object | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  const cap = (win as { Capacitor?: { isNativePlatform?: () => boolean } } | undefined)?.Capacitor
  try {
    return typeof cap?.isNativePlatform === 'function' && cap.isNativePlatform() === true
  } catch {
    return false
  }
}

/** Inside any native shell the files are bundled with the app, so there is no service worker to register. */
export const isNativeApp = (win?: object | undefined): boolean =>
  win === undefined && typeof window !== 'undefined' ? isDesktopApp() || isAndroidApp() : isDesktopApp(win) || isAndroidApp(win)
