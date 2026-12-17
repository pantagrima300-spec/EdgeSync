// Sign-in against any standard OpenID Connect provider (Dex, Keycloak, ...): authorization-code flow with PKCE.
// No vendor SDK. The page redirects to the provider's own login page and comes back to the app's own origin,
// so the same code works in a browser, the Tauri window and the Android WebView with no native plugin.
//
// Decisions worth knowing (each has a test):
//   - The relay is given the ID token, not the access token: its `aud` is this client's id (the relay is told
//     that value with -jwt-audience), and it carries `email` / `email_verified` for invitations.
//   - The ID token is received directly from the token endpoint over TLS, so its signature is not re-checked
//     here (OpenID Connect Core 3.1.3.7). iss, aud, nonce and exp ARE checked. The relay verifies the signature.
//   - state binds the callback to the tab that started it; the PKCE verifier means a stolen code is useless.
//     Both live in sessionStorage and are single use.
//   - The provider's endpoints must be on the issuer's own origin, and the issuer must be https (or a loopback
//     host for development). A hostile discovery document cannot send tokens elsewhere.
//   - Tokens are kept in localStorage so the session survives a restart and works offline. That means script
//     running in the page could read them: the usual trade-off for a browser app (docs/auth.md).
//   - Refresh is single-flight (refresh tokens rotate; two parallel refreshes would invalidate each other). A
//     network failure keeps the stored session; only a refusal by the provider ends it.
import { AuthError, type AuthProvider, type Session } from './provider.ts'

export interface OidcConfig {
  /** Issuer URL exactly as the provider reports it, e.g. https://auth.example.com/dex */
  readonly issuer: string
  readonly clientId: string
  /** Default "openid email offline_access" (offline_access = a refresh token). */
  readonly scope?: string
  /** Where the provider sends the person back. Default: the app's own origin. A native app uses a custom URL scheme. */
  readonly redirectUri?: string
}

export interface OidcDeps {
  fetch?: typeof fetch
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  /** Holds the one-time state / verifier / nonce of a sign-in in progress. */
  pending?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  crypto?: Pick<Crypto, 'getRandomValues' | 'subtle'>
  /** Where the app is: origin, current URL, and how to leave / clean the address bar. */
  page?: {
    origin: string
    href: string
    assign(url: string): void
    replace(url: string): void
  }
  /** How to take the person to the provider. Default: leave this page. A native app opens the system browser. */
  navigate?: (url: string) => Promise<void> | void
  now?: () => number
}

export const SESSION_KEY = 'edgesync.oidc.session'
export const PENDING_KEY = 'edgesync.oidc.pending'
const DEFAULT_SCOPE = 'openid email offline_access'
const PENDING_MAX_AGE_MS = 10 * 60 * 1000
const REFRESH_MARGIN_S = 60

interface Stored {
  idToken: string
  refreshToken: string | null
  expiresAt: number
}
interface Pending {
  state: string
  verifier: string
  nonce: string
  startedAt: number
}
interface Endpoints {
  authorization: string
  token: string
  /** RP-initiated logout (OpenID Connect). Optional: Dex has none. */
  endSession?: string
}

const b64url = (bytes: Uint8Array): string => {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodePayload(jwt: string): Record<string, unknown> | null {
  const part = jwt.split('.')[1]
  if (!part) return null
  try {
    const bin = atob(part.replace(/-/g, '+').replace(/_/g, '/'))
    const json = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
    const v: unknown = JSON.parse(json)
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]'

/** The issuer must be https, or http on a loopback host (development). */
export function assertSafeIssuer(issuer: string): URL {
  let u: URL
  try {
    u = new URL(issuer)
  } catch {
    throw new Error('OIDC issuer is not a valid URL')
  }
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname)))) {
    throw new Error('OIDC issuer must use https (http is allowed only on localhost)')
  }
  return u
}

const trimSlash = (s: string) => s.replace(/\/+$/, '')

export function createOidcProvider(config: OidcConfig, deps: OidcDeps = {}): AuthProvider {
  const issuerUrl = assertSafeIssuer(config.issuer)
  const issuer = trimSlash(config.issuer)
  const f = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const storage = deps.storage ?? localStorage
  const pendingStore = deps.pending ?? sessionStorage
  const cr = deps.crypto ?? globalThis.crypto
  const now = deps.now ?? (() => Date.now())
  const page = deps.page ?? {
    origin: location.origin,
    get href() {
      return location.href
    },
    assign: (u: string) => location.assign(u),
    replace: (u: string) => history.replaceState(null, '', u),
  }
  const redirectUri = () => config.redirectUri ?? page.origin + '/'
  const navigate = deps.navigate ?? ((u: string) => page.assign(u))
  const scope = config.scope ?? DEFAULT_SCOPE

  const listeners = new Set<(s: Session | null) => void>()
  let notice: string | null = null
  let endpoints: Promise<Endpoints> | undefined
  let started: Promise<Session | null> | undefined
  let refreshing: Promise<Session | null> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  // ---------------------------------------------------------------------------- storage

  function readStored(): Stored | null {
    try {
      const raw = storage.getItem(SESSION_KEY)
      if (!raw) return null
      const v = JSON.parse(raw) as Partial<Stored>
      if (typeof v.idToken !== 'string' || typeof v.expiresAt !== 'number') return null
      return { idToken: v.idToken, refreshToken: typeof v.refreshToken === 'string' ? v.refreshToken : null, expiresAt: v.expiresAt }
    } catch {
      return null
    }
  }
  const writeStored = (s: Stored) => storage.setItem(SESSION_KEY, JSON.stringify(s))
  const clearStored = () => storage.removeItem(SESSION_KEY)

  function toSession(s: Stored): Session | null {
    const p = decodePayload(s.idToken)
    if (!p || typeof p.sub !== 'string' || !p.sub) return null
    return {
      accessToken: s.idToken,
      expiresAt: s.expiresAt,
      userId: p.sub,
      email: typeof p.email === 'string' && p.email ? p.email : null,
    }
  }

  function emit(session: Session | null) {
    schedule(session)
    for (const l of [...listeners]) l(session)
  }

  /** Refresh shortly before the token expires, so the relay connection can be renewed in time. */
  function schedule(session: Session | null) {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (!session) return
    const ms = Math.max(5_000, (session.expiresAt - REFRESH_MARGIN_S) * 1000 - now())
    timer = setTimeout(() => {
      void refreshNow()
    }, Math.min(ms, 2 ** 31 - 1))
  }

  // ---------------------------------------------------------------------------- discovery

  function discover(): Promise<Endpoints> {
    endpoints ??= (async () => {
      const res = await f(`${issuer}/.well-known/openid-configuration`, { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error('The sign-in server did not answer')
      const doc = (await res.json()) as { issuer?: unknown; authorization_endpoint?: unknown; token_endpoint?: unknown; end_session_endpoint?: unknown }
      // A document that names another issuer is a mix-up attack or a misconfiguration: never follow it.
      if (typeof doc.issuer !== 'string' || trimSlash(doc.issuer) !== issuer) throw new Error('The sign-in server named a different issuer')
      const same = (v: unknown): string => {
        if (typeof v !== 'string') throw new Error('The sign-in server sent an incomplete configuration')
        let u: URL
        try {
          u = new URL(v)
        } catch {
          throw new Error('The sign-in server sent an invalid endpoint')
        }
        if (u.origin !== issuerUrl.origin) throw new Error('The sign-in server sent an endpoint on another origin')
        return v
      }
      const base = { authorization: same(doc.authorization_endpoint), token: same(doc.token_endpoint) }
      // Optional, so a bad value only disables provider logout; it must not break sign-in.
      try {
        return { ...base, endSession: same(doc.end_session_endpoint) }
      } catch {
        return base
      }
    })().catch((e: unknown) => {
      endpoints = undefined // a failure is not cached: the next attempt asks again
      throw e
    })
    return endpoints
  }

  // ---------------------------------------------------------------------------- tokens

  function random(n = 32): string {
    return b64url(cr.getRandomValues(new Uint8Array(n)))
  }

  function checkIdToken(idToken: string, nonce: string | null): Stored | null {
    const p = decodePayload(idToken)
    if (!p) return null
    const aud = p.aud
    const audOk = aud === config.clientId || (Array.isArray(aud) && aud.includes(config.clientId))
    const iss = typeof p.iss === 'string' ? trimSlash(p.iss) : ''
    const exp = typeof p.exp === 'number' ? p.exp : 0
    if (iss !== issuer || !audOk || typeof p.sub !== 'string' || !p.sub) return null
    if (exp * 1000 <= now()) return null
    if (nonce !== null && p.nonce !== nonce) return null
    return { idToken, refreshToken: null, expiresAt: exp }
  }

  async function tokenRequest(params: Record<string, string>): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; refused: boolean }> {
    const { token } = await discover()
    let res: Response
    try {
      res = await f(token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ client_id: config.clientId, ...params }).toString(),
      })
    } catch {
      return { ok: false, refused: false } // network failure: the session may still be good
    }
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      /* not JSON */
    }
    if (!res.ok || !body || typeof body !== 'object') {
      // 4xx = the provider refused (bad / used / expired grant); 5xx = a problem on its side, not a verdict.
      return { ok: false, refused: res.status >= 400 && res.status < 500 }
    }
    return { ok: true, body: body as Record<string, unknown> }
  }

  // ---------------------------------------------------------------------------- the callback

  /** `href` is the page's own URL, or a URL the operating system handed to the app (custom scheme redirect). */
  async function completeCallback(href: string, fromPage: boolean): Promise<Session | null> {
    const url = new URL(href)
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    const err = url.searchParams.get('error')
    if (!code && !err) return null
    if (!state) return null

    let pending: Pending | null = null
    try {
      const raw = pendingStore.getItem(PENDING_KEY)
      pending = raw ? (JSON.parse(raw) as Pending) : null
    } catch {
      pending = null
    }
    // A callback is only honoured for the sign-in this tab started, once, and not long after.
    if (!pending || pending.state !== state || now() - pending.startedAt > PENDING_MAX_AGE_MS) return null
    pendingStore.removeItem(PENDING_KEY)
    if (fromPage) cleanAddressBar(url)

    if (err) {
      notice = err === 'access_denied' ? 'Sign-in was cancelled.' : 'The sign-in server refused the request.'
      return null
    }
    const res = await tokenRequest({
      grant_type: 'authorization_code',
      code: code!,
      redirect_uri: redirectUri(),
      code_verifier: pending.verifier,
    })
    if (!res.ok) {
      notice = 'Could not finish signing in. Try again.'
      return null
    }
    const idToken = typeof res.body.id_token === 'string' ? res.body.id_token : ''
    const checked = checkIdToken(idToken, pending.nonce)
    if (!checked) {
      notice = 'The sign-in server sent a token this app does not accept.'
      return null
    }
    const stored: Stored = {
      ...checked,
      refreshToken: typeof res.body.refresh_token === 'string' ? res.body.refresh_token : null,
    }
    writeStored(stored)
    return toSession(stored)
  }

  function cleanAddressBar(url: URL) {
    for (const k of ['code', 'state', 'error', 'error_description', 'iss', 'session_state']) url.searchParams.delete(k)
    page.replace(url.pathname + (url.search || '') + url.hash)
  }

  // ---------------------------------------------------------------------------- refresh

  function refreshNow(): Promise<Session | null> {
    refreshing ??= (async () => {
      const stored = readStored()
      if (!stored?.refreshToken) return null
      const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: stored.refreshToken })
      if (!res.ok) {
        if (res.refused) {
          clearStored()
          emit(null)
          return null
        }
        return null // could not reach the provider: keep what we have, try again later
      }
      const checked = checkIdToken(typeof res.body.id_token === 'string' ? res.body.id_token : '', null)
      if (!checked) {
        clearStored()
        emit(null)
        return null
      }
      const next: Stored = {
        ...checked,
        // Providers that rotate send a new refresh token; if not, the old one stays valid.
        refreshToken: typeof res.body.refresh_token === 'string' ? res.body.refresh_token : stored.refreshToken,
      }
      writeStored(next)
      const session = toSession(next)
      emit(session)
      return session
    })()
      .catch(() => null)
      .finally(() => {
        refreshing = undefined
      })
    return refreshing
  }

  // ---------------------------------------------------------------------------- the provider

  return {
    kind: 'redirect',

    getSession() {
      // Once per page load, even if StrictMode asks twice: the callback's code can be used only once.
      started ??= (async () => {
        let session: Session | null = null
        try {
          session = await completeCallback(page.href, true)
        } catch {
          notice = 'Could not finish signing in. Try again.'
        }
        if (!session) {
          const stored = readStored()
          session = stored ? toSession(stored) : null
          if (stored && !stored.refreshToken && stored.expiresAt * 1000 <= now()) {
            clearStored() // expired and nothing to renew it with: this is a signed-out device
            session = null
          }
          if (session && stored && stored.expiresAt - REFRESH_MARGIN_S <= now() / 1000) {
            const fresh = await refreshNow()
            // Offline (or the provider is down): the stored session is still returned, so the cached
            // workspace list and local data stay usable. The relay is what refuses an expired token.
            session = fresh ?? (readStored() ? session : null)
          }
        }
        schedule(session)
        return session
      })()
      return started
    },

    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    signIn() {
      return Promise.reject(new AuthError('This app signs in on the provider’s page. Use the sign-in button.'))
    },

    async beginSignIn(opts) {
      const { authorization } = await discover()
      const verifier = random(48)
      const challenge = b64url(new Uint8Array(await cr.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
      const pending: Pending = { state: random(), verifier, nonce: random(), startedAt: now() }
      pendingStore.setItem(PENDING_KEY, JSON.stringify(pending))
      const u = new URL(authorization)
      u.searchParams.set('response_type', 'code')
      u.searchParams.set('client_id', config.clientId)
      u.searchParams.set('redirect_uri', redirectUri())
      u.searchParams.set('scope', scope)
      u.searchParams.set('state', pending.state)
      u.searchParams.set('nonce', pending.nonce)
      u.searchParams.set('code_challenge', challenge)
      u.searchParams.set('code_challenge_method', 'S256')
      // OpenID Connect 'prompt=create' asks for the registration page. Providers that do not know it ignore it.
      if (opts?.register) u.searchParams.set('prompt', 'create')
      await navigate(u.toString())
    },

    async completeSignIn(href) {
      // Only the URL this app registered with the provider; anything else handed to the app is not ours to act on.
      if (!href.startsWith(redirectUri())) return
      let session: Session | null = null
      try {
        session = await completeCallback(href, false)
      } catch {
        notice = 'Could not finish signing in. Try again.'
      }
      if (session) emit(session)
      else for (const l of [...listeners]) l(null) // lets the sign-in screen pick up takeNotice()
    },

    async signOut() {
      const stored = readStored()
      clearStored()
      pendingStore.removeItem(PENDING_KEY)
      emit(null)
      // Also end the provider's own session, or its cookie would sign the next person straight back in as this one.
      // Skipped offline: this device is signed out either way, and leaving the page would strand an offline app.
      if (!stored || (typeof navigator !== 'undefined' && navigator.onLine === false)) return
      try {
        const { endSession } = await discover()
        if (!endSession) return
        const u = new URL(endSession)
        u.searchParams.set('id_token_hint', stored.idToken)
        u.searchParams.set('client_id', config.clientId)
        u.searchParams.set('post_logout_redirect_uri', redirectUri())
        await navigate(u.toString())
      } catch {
        /* provider unreachable: signed out on this device; its own session expires by itself */
      }
    },

    refresh() {
      return refreshNow()
    },

    takeNotice() {
      const n = notice
      notice = null
      return n
    },
  }
}
