// The only file that imports the Supabase SDK. NOT verified against a real Supabase project (none was
// available while this was written): the unit tests cover the mapping with a stub client, and the
// "verify with your own project" steps are in docs/auth.md.
import { createClient, type Session as SupabaseSession, type SupabaseClient } from '@supabase/supabase-js'
import { AuthError, type AuthProvider, type Session } from './provider.ts'

export function toSession(s: SupabaseSession | null): Session | null {
  if (!s?.access_token || !s.user?.id) return null
  // supabase-js documents `expires_at` (Unix seconds); fall back to now + expires_in if it is missing.
  const expiresAt = s.expires_at ?? Math.floor(Date.now() / 1000) + (s.expires_in ?? 0)
  return { accessToken: s.access_token, expiresAt, userId: s.user.id, email: s.user.email ?? null }
}

/** `client` is injectable for tests. */
export function createSupabaseProvider(
  urlOrClient: string | SupabaseClient,
  anonKey?: string,
): AuthProvider {
  const client =
    typeof urlOrClient === 'string'
      ? createClient(urlOrClient, anonKey ?? '', {
          auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
        })
      : urlOrClient

  return {
    async getSession() {
      const { data, error } = await client.auth.getSession()
      return error ? null : toSession(data.session)
    },
    onChange(listener) {
      const { data } = client.auth.onAuthStateChange((_event, session) => listener(toSession(session)))
      return () => data.subscription.unsubscribe()
    },
    async signIn(email, password) {
      const { error } = await client.auth.signInWithPassword({ email, password })
      // The SDK's message is meant for people ("Invalid login credentials"). Never echo the password.
      if (error) throw new AuthError(error.message || 'Sign-in failed')
    },
    async signOut() {
      await client.auth.signOut()
    },
    async refresh() {
      const { data, error } = await client.auth.refreshSession()
      return error ? null : toSession(data.session)
    },
  }
}
