import { createDevProvider } from './devProvider.ts'
import { listenForSignInRedirect, nativeSignInOptions } from './native.ts'
import { createOidcProvider } from './oidc.ts'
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
  // A standard OpenID Connect provider (self-hosted Dex, Keycloak, ...) wins over Supabase when both are set.
  const issuer = typeof env.VITE_OIDC_ISSUER === 'string' ? env.VITE_OIDC_ISSUER.trim() : ''
  const clientId = typeof env.VITE_OIDC_CLIENT_ID === 'string' ? env.VITE_OIDC_CLIENT_ID.trim() : ''
  if (issuer && clientId) {
    const native = nativeSignInOptions() // Android app: sign in through the system browser
    const provider = createOidcProvider(
      { issuer, clientId, ...(native ? { redirectUri: native.redirectUri } : {}) },
      native ? { navigate: native.navigate } : {},
    )
    if (native) void listenForSignInRedirect(provider).catch(() => {})
    return provider
  }
  const url = typeof env.VITE_SUPABASE_URL === 'string' ? env.VITE_SUPABASE_URL.trim() : ''
  const key = typeof env.VITE_SUPABASE_ANON_KEY === 'string' ? env.VITE_SUPABASE_ANON_KEY.trim() : ''
  return url && key ? createSupabaseProvider(url, key) : null
}
