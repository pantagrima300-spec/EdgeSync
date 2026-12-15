import { createDevProvider } from './devProvider.ts'
import type { AuthProvider } from './provider.ts'
import { createSupabaseProvider } from './supabase.ts'

/**
 * The auth provider chosen by the Vite environment, or null = LOCAL-ONLY mode (no sign-in at all, exactly
 * as before M4e). VITE_SUPABASE_ANON_KEY is a public client key by design (row-level security and the
 * relay's JWT check are what protect data), but it still lives in an untracked .env.local, not in git.
 */
export function authFromEnv(env: Record<string, string | boolean | undefined> = import.meta.env ?? {}): AuthProvider | null {
  // `import.meta.env.DEV` is replaced by a literal at build time, so in a production build this branch (and the
  // dev provider module) is removed entirely. The `env.DEV` check keeps the injected env honest in tests.
  if (import.meta.env.DEV && env.DEV === true && env.VITE_DEV_FAKE_AUTH === '1') return createDevProvider()
  const url = typeof env.VITE_SUPABASE_URL === 'string' ? env.VITE_SUPABASE_URL.trim() : ''
  const key = typeof env.VITE_SUPABASE_ANON_KEY === 'string' ? env.VITE_SUPABASE_ANON_KEY.trim() : ''
  return url && key ? createSupabaseProvider(url, key) : null
}
