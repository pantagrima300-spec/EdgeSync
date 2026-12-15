import { useEffect, useState } from 'react'
import type { AuthProvider, Session } from './provider.ts'

export interface SessionState {
  /** True until the stored session has been read once. */
  readonly loading: boolean
  readonly session: Session | null
}

const SIGNED_OUT: SessionState = { loading: false, session: null }

/** Follows the provider's session (initial read, then sign-in / sign-out / token refresh). */
export function useSession(provider: AuthProvider | null): SessionState {
  const [state, setState] = useState<SessionState>({ loading: provider !== null, session: null })

  useEffect(() => {
    if (!provider) return
    let cancelled = false
    // Subscribe first so a change that lands while getSession is pending is not overwritten by the older read.
    let changed = false
    const off = provider.onChange((session) => {
      changed = true
      if (!cancelled) setState({ loading: false, session })
    })
    provider
      .getSession()
      .catch(() => null)
      .then((session) => {
        if (!cancelled && !changed) setState({ loading: false, session })
      })
    return () => {
      cancelled = true
      off()
    }
  }, [provider])

  return provider ? state : SIGNED_OUT
}
