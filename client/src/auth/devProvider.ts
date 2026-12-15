// DEVELOPMENT ONLY: lets a developer (or a browser test) act as a signed-in user without a Supabase
// project, by reading a session from localStorage['edgesync.devSession']. It is only used when the app runs
// under `vite dev` AND VITE_DEV_FAKE_AUTH=1 (see authFromEnv); a production build never selects it, and the
// build is checked for it (see docs/auth.md). The token is whatever the relay under test accepts.
import type { AuthProvider, Session } from './provider.ts'

export const DEV_SESSION_KEY = 'edgesync.devSession'
export const DEV_SESSION_EVENT = 'edgesync-dev-session'

function read(): Session | null {
  try {
    const raw = localStorage.getItem(DEV_SESSION_KEY)
    return raw ? (JSON.parse(raw) as Session) : null
  } catch {
    return null
  }
}

export function createDevProvider(): AuthProvider {
  return {
    getSession: () => Promise.resolve(read()),
    onChange(listener) {
      const on = () => listener(read())
      globalThis.addEventListener(DEV_SESSION_EVENT, on)
      globalThis.addEventListener('storage', on)
      return () => {
        globalThis.removeEventListener(DEV_SESSION_EVENT, on)
        globalThis.removeEventListener('storage', on)
      }
    },
    signIn: () => Promise.reject(new Error('Dev provider: set localStorage.edgesync.devSession instead')),
    signOut() {
      localStorage.removeItem(DEV_SESSION_KEY)
      globalThis.dispatchEvent(new Event(DEV_SESSION_EVENT))
      return Promise.resolve()
    },
    refresh: () => Promise.resolve(read()),
  }
}
