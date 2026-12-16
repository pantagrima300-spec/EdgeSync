/** True inside the Tauri desktop shell. The app is bundled there, so a service worker would add nothing. */
export function isDesktopApp(win: object | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  return !!win && '__TAURI_INTERNALS__' in win
}
