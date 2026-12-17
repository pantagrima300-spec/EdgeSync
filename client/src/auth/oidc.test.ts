import { createHash, webcrypto } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { PENDING_KEY, SESSION_KEY, assertSafeIssuer, createOidcProvider, type OidcDeps } from './oidc.ts'
import type { AuthProvider } from './provider.ts'

const ISSUER = 'https://auth.example.com/dex'
const CLIENT = 'edgesync-web'
const ORIGIN = 'https://app.example.com'
const T0 = 1_800_000_000_000 // ms

const b64u = (v: string | Buffer) => Buffer.from(v).toString('base64url')
function idToken(over: Record<string, unknown> = {}): string {
  const body = { iss: ISSUER, aud: CLIENT, sub: 'user-1', email: 'a@x.test', exp: T0 / 1000 + 3600, nonce: 'N', ...over }
  return `${b64u('{"alg":"RS256"}')}.${b64u(JSON.stringify(body))}.sig`
}

class Mem {
  m = new Map<string, string>()
  getItem = (k: string) => this.m.get(k) ?? null
  setItem = (k: string, v: string) => void this.m.set(k, v)
  removeItem = (k: string) => void this.m.delete(k)
}

interface Call {
  url: string
  body: URLSearchParams | null
}
type Handler = (c: Call) => Response | Promise<Response>
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } })
const discovery = (over: Record<string, unknown> = {}) =>
  json({
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/auth`,
    token_endpoint: `${ISSUER}/token`,
    ...over,
  })

function setup(opts: { url?: string; token?: Handler; disco?: () => Response; now?: () => number } = {}) {
  const storage = new Mem()
  const pending = new Mem()
  const calls: Call[] = []
  const assigned: string[] = []
  const replaced: string[] = []
  let href = opts.url ?? `${ORIGIN}/`
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = typeof init?.body === 'string' ? new URLSearchParams(init.body) : null
    calls.push({ url, body })
    if (url.endsWith('/.well-known/openid-configuration')) return (opts.disco ?? (() => discovery()))()
    if (url === `${ISSUER}/token`) return (opts.token ?? (() => json({}, 400)))({ url, body })
    throw new Error('unexpected request ' + url)
  })
  const deps: OidcDeps = {
    fetch: fetchFn as unknown as typeof fetch,
    storage,
    pending,
    crypto: webcrypto as unknown as Crypto,
    page: {
      origin: ORIGIN,
      get href() {
        return href
      },
      assign: (u) => void assigned.push(u),
      replace: (u) => {
        replaced.push(u)
        href = ORIGIN + u
      },
    },
    now: opts.now ?? (() => T0),
  }
  const p: AuthProvider = createOidcProvider({ issuer: ISSUER, clientId: CLIENT }, deps)
  return { p, storage, pending, calls, assigned, replaced, deps, setHref: (h: string) => (href = h) }
}

/** Starts a sign-in and returns what the provider was told, then arranges the callback URL for it. */
async function begin(t: ReturnType<typeof setup>) {
  await t.p.beginSignIn!()
  const u = new URL(t.assigned.at(-1)!)
  return u
}

describe('beginSignIn', () => {
  it('sends the person to the provider with PKCE (S256), state and nonce, and remembers them for the callback', async () => {
    const t = setup()
    const u = await begin(t)
    expect(`${u.origin}${u.pathname}`).toBe(`${ISSUER}/auth`)
    expect(u.searchParams.get('response_type')).toBe('code')
    expect(u.searchParams.get('client_id')).toBe(CLIENT)
    expect(u.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/`)
    expect(u.searchParams.get('scope')).toBe('openid email offline_access')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    const saved = JSON.parse(t.pending.getItem(PENDING_KEY)!)
    expect(u.searchParams.get('state')).toBe(saved.state)
    expect(u.searchParams.get('nonce')).toBe(saved.nonce)
    // The challenge is the SHA-256 of the stored verifier, base64url without padding.
    expect(u.searchParams.get('code_challenge')).toBe(createHash('sha256').update(saved.verifier).digest('base64url'))
    expect(saved.verifier.length).toBeGreaterThanOrEqual(43) // RFC 7636 minimum
  })

  it('asks for the account-creation page only when told to (prompt=create), and otherwise sends no prompt', async () => {
    const plain = setup()
    expect((await begin(plain)).searchParams.has('prompt')).toBe(false)
    const reg = setup()
    await reg.p.beginSignIn!({ register: true })
    const u = new URL(reg.assigned.at(-1)!)
    expect(u.searchParams.get('prompt')).toBe('create')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256') // still the same protected flow
    expect(JSON.parse(reg.pending.getItem(PENDING_KEY)!).state).toBe(u.searchParams.get('state'))
  })

  it('uses fresh random values every time', async () => {
    const t = setup()
    const a = await begin(t)
    const b = await begin(t)
    expect(a.searchParams.get('state')).not.toBe(b.searchParams.get('state'))
    expect(a.searchParams.get('code_challenge')).not.toBe(b.searchParams.get('code_challenge'))
  })

  it('never sends a verifier or token to the provider before the callback', async () => {
    const t = setup()
    await begin(t)
    expect(t.assigned[0]).not.toContain('code_verifier')
    expect(t.calls.every((c) => c.url.endsWith('/.well-known/openid-configuration'))).toBe(true)
  })
})

describe('the callback', () => {
  async function arrive(t: ReturnType<typeof setup>, query: (state: string, nonce: string) => string) {
    await begin(t)
    const saved = JSON.parse(t.pending.getItem(PENDING_KEY)!)
    t.setHref(`${ORIGIN}/?${query(saved.state, saved.nonce)}`)
    return saved as { state: string; nonce: string; verifier: string }
  }
  const okToken = (nonceFrom: () => string) => ({ body }: Call) => {
    void body
    return json({ id_token: idToken({ nonce: nonceFrom() }), refresh_token: 'R1', expires_in: 3600 })
  }

  it('also removes the iss and session_state parameters some providers add, and keeps the rest of the address', async () => {
    let nonce = ''
    const t = setup({ token: okToken(() => nonce) })
    const saved = await arrive(t, (s) => `code=abc&state=${s}&iss=${encodeURIComponent(ISSUER)}&session_state=zz&keep=1`)
    nonce = saved.nonce
    await t.p.getSession()
    expect(t.replaced).toEqual(['/?keep=1'])
  })

  it('exchanges the code with the stored verifier and signs in', async () => {
    let nonce = ''
    const t = setup({ token: okToken(() => nonce) })
    const saved = await arrive(t, (s) => `code=abc&state=${s}`)
    nonce = saved.nonce
    const session = await t.p.getSession()
    expect(session).toMatchObject({ userId: 'user-1', email: 'a@x.test', expiresAt: T0 / 1000 + 3600 })
    expect(session!.accessToken.split('.')).toHaveLength(3)
    const post = t.calls.find((c) => c.url === `${ISSUER}/token`)!.body!
    expect(Object.fromEntries(post)).toEqual({
      client_id: CLIENT,
      grant_type: 'authorization_code',
      code: 'abc',
      redirect_uri: `${ORIGIN}/`,
      code_verifier: saved.verifier,
    })
    expect(JSON.parse(t.storage.getItem(SESSION_KEY)!).refreshToken).toBe('R1')
  })

  it('removes the code from the address bar and uses the sign-in attempt only once', async () => {
    let nonce = ''
    const t = setup({ token: okToken(() => nonce) })
    nonce = (await arrive(t, (s) => `code=abc&state=${s}`)).nonce
    await t.p.getSession()
    expect(t.replaced).toEqual(['/'])
    expect(t.pending.getItem(PENDING_KEY)).toBeNull()
  })

  it('asks the provider once even if the app asks for the session twice (StrictMode)', async () => {
    let nonce = ''
    const t = setup({ token: okToken(() => nonce) })
    nonce = (await arrive(t, (s) => `code=abc&state=${s}`)).nonce
    const [a, b] = await Promise.all([t.p.getSession(), t.p.getSession()])
    expect(a).toBe(b)
    expect(t.calls.filter((c) => c.url === `${ISSUER}/token`)).toHaveLength(1)
  })

  it('refuses a callback whose state is not the one this tab started, and does not call the provider', async () => {
    const t = setup({ token: () => json({ id_token: idToken() }) })
    await arrive(t, () => 'code=abc&state=forged')
    expect(await t.p.getSession()).toBeNull()
    expect(t.calls.some((c) => c.url === `${ISSUER}/token`)).toBe(false)
    expect(t.storage.getItem(SESSION_KEY)).toBeNull()
  })

  it('ignores a callback when no sign-in was started here', async () => {
    const t = setup({ url: `${ORIGIN}/?code=abc&state=whatever`, token: () => json({ id_token: idToken() }) })
    expect(await t.p.getSession()).toBeNull()
    expect(t.calls).toHaveLength(0)
  })

  it('refuses a sign-in attempt that has been waiting too long', async () => {
    let clock = T0
    const t = setup({ now: () => clock, token: () => json({ id_token: idToken() }) })
    await arrive(t, (s) => `code=abc&state=${s}`)
    clock += 11 * 60 * 1000
    expect(await t.p.getSession()).toBeNull()
    expect(t.calls.some((c) => c.url === `${ISSUER}/token`)).toBe(false)
  })

  it('reports a cancelled sign-in once, as a plain message', async () => {
    const t = setup()
    await arrive(t, (s) => `error=access_denied&state=${s}`)
    expect(await t.p.getSession()).toBeNull()
    expect(t.p.takeNotice!()).toBe('Sign-in was cancelled.')
    expect(t.p.takeNotice!()).toBeNull()
  })

  it.each([
    ['another nonce', { nonce: 'replayed' }],
    ['another issuer', { iss: 'https://evil.example/dex' }],
    ['another audience', { aud: 'some-other-app' }],
    ['already expired', { exp: T0 / 1000 - 5 }],
    ['no subject', { sub: '' }],
  ])('refuses an ID token with %s', async (_name, over) => {
    let nonce = ''
    const t = setup({ token: () => json({ id_token: idToken({ nonce, ...over }), refresh_token: 'R1' }) })
    nonce = (await arrive(t, (s) => `code=abc&state=${s}`)).nonce
    expect(await t.p.getSession()).toBeNull()
    expect(t.storage.getItem(SESSION_KEY)).toBeNull()
    expect(t.p.takeNotice!()).toMatch(/does not accept/)
  })

  it('accepts an audience list that contains this client', async () => {
    let nonce = ''
    const t = setup({ token: () => json({ id_token: idToken({ nonce, aud: ['other', CLIENT] }) }) })
    nonce = (await arrive(t, (s) => `code=abc&state=${s}`)).nonce
    expect(await t.p.getSession()).not.toBeNull()
  })

  it('stays signed out when the provider refuses the code', async () => {
    const t = setup({ token: () => json({ error: 'invalid_grant' }, 400) })
    await arrive(t, (s) => `code=abc&state=${s}`)
    expect(await t.p.getSession()).toBeNull()
    expect(t.p.takeNotice!()).toMatch(/Could not finish/)
  })
})

describe('refresh and the stored session', () => {
  function signedIn(over: { expiresAt?: number; refreshToken?: string | null; clock?: () => number; token?: Handler } = {}) {
    const t = setup({ now: over.clock, token: over.token })
    t.storage.setItem(
      SESSION_KEY,
      JSON.stringify({
        idToken: idToken({ exp: over.expiresAt ?? T0 / 1000 + 3600 }),
        refreshToken: over.refreshToken === undefined ? 'R1' : over.refreshToken,
        expiresAt: over.expiresAt ?? T0 / 1000 + 3600,
      }),
    )
    return t
  }

  it('restores a valid session without calling the provider', async () => {
    const t = signedIn()
    expect(await t.p.getSession()).toMatchObject({ userId: 'user-1' })
    expect(t.calls).toHaveLength(0)
  })

  it('refreshes an expiring session, stores the rotated refresh token, and tells listeners', async () => {
    const t = signedIn({
      expiresAt: T0 / 1000 + 30,
      token: () => json({ id_token: idToken({ exp: T0 / 1000 + 7200 }), refresh_token: 'R2' }),
    })
    const seen: unknown[] = []
    t.p.onChange((s) => seen.push(s?.expiresAt ?? null))
    const s = await t.p.getSession()
    expect(s!.expiresAt).toBe(T0 / 1000 + 7200)
    expect(JSON.parse(t.storage.getItem(SESSION_KEY)!).refreshToken).toBe('R2')
    expect(t.calls.find((c) => c.url === `${ISSUER}/token`)!.body!.get('refresh_token')).toBe('R1')
    expect(seen).toEqual([T0 / 1000 + 7200])
  })

  it('shares one refresh between parallel callers (refresh tokens rotate)', async () => {
    const t = signedIn({ token: () => json({ id_token: idToken({ exp: T0 / 1000 + 7200 }), refresh_token: 'R2' }) })
    await Promise.all([t.p.refresh(), t.p.refresh(), t.p.refresh()])
    expect(t.calls.filter((c) => c.url === `${ISSUER}/token`)).toHaveLength(1)
  })

  it('keeps the session when the provider cannot be reached (offline use)', async () => {
    const t = signedIn({ expiresAt: T0 / 1000 + 10, token: () => Promise.reject(new TypeError('offline')) as never })
    const s = await t.p.getSession()
    expect(s).toMatchObject({ userId: 'user-1' })
    expect(t.storage.getItem(SESSION_KEY)).not.toBeNull()
  })

  it('keeps the session when the provider has a server error', async () => {
    const t = signedIn({ expiresAt: T0 / 1000 + 10, token: () => json({}, 503) })
    expect(await t.p.getSession()).not.toBeNull()
    expect(t.storage.getItem(SESSION_KEY)).not.toBeNull()
  })

  it('ends the session when the provider refuses the refresh token', async () => {
    const t = signedIn({ token: () => json({ error: 'invalid_grant' }, 400) })
    const seen: unknown[] = []
    t.p.onChange((s) => seen.push(s))
    expect(await t.p.refresh()).toBeNull()
    expect(t.storage.getItem(SESSION_KEY)).toBeNull()
    expect(seen).toEqual([null])
  })

  it('treats an expired token with no refresh token as signed out', async () => {
    const t = signedIn({ expiresAt: T0 / 1000 - 10, refreshToken: null })
    expect(await t.p.getSession()).toBeNull()
    expect(t.storage.getItem(SESSION_KEY)).toBeNull()
  })

  it('ignores a damaged stored session', async () => {
    const t = setup()
    t.storage.setItem(SESSION_KEY, '{not json')
    expect(await t.p.getSession()).toBeNull()
  })

  it('signs out: forgets the tokens and tells listeners', async () => {
    const t = signedIn()
    const seen: unknown[] = []
    t.p.onChange((s) => seen.push(s))
    await t.p.signOut()
    expect(t.storage.getItem(SESSION_KEY)).toBeNull()
    expect(seen).toEqual([null])
    expect(await t.p.refresh()).toBeNull()
  })

  describe('ending the provider session too', () => {
    const END = `${ISSUER}/logout`
    function withSession(disco?: () => Response) {
      const t = setup({ disco })
      const id = idToken({ exp: T0 / 1000 + 3600 })
      t.storage.setItem(SESSION_KEY, JSON.stringify({ idToken: id, refreshToken: 'R1', expiresAt: T0 / 1000 + 3600 }))
      return { t, id }
    }

    it('sends the person to the provider logout with the id token hint and a way back, after forgetting the tokens', async () => {
      const { t, id } = withSession(() => discovery({ end_session_endpoint: END }))
      await t.p.signOut()
      expect(t.storage.getItem(SESSION_KEY)).toBeNull()
      const u = new URL(t.assigned.at(-1)!)
      expect(`${u.origin}${u.pathname}`).toBe(END)
      expect(u.searchParams.get('id_token_hint')).toBe(id)
      expect(u.searchParams.get('client_id')).toBe(CLIENT)
      expect(u.searchParams.get('post_logout_redirect_uri')).toBe(`${ORIGIN}/`)
    })

    it('only signs out locally when the provider has no logout endpoint (Dex)', async () => {
      const { t } = withSession()
      await t.p.signOut()
      expect(t.storage.getItem(SESSION_KEY)).toBeNull()
      expect(t.assigned).toEqual([])
    })

    it('does not leave the page while offline', async () => {
      const { t } = withSession(() => discovery({ end_session_endpoint: END }))
      vi.stubGlobal('navigator', { onLine: false })
      try {
        await t.p.signOut()
      } finally {
        vi.unstubAllGlobals()
      }
      expect(t.storage.getItem(SESSION_KEY)).toBeNull()
      expect(t.assigned).toEqual([])
    })

    it('still signs out when the provider cannot be reached', async () => {
      const { t } = withSession(() => {
        throw new Error('down')
      })
      await expect(t.p.signOut()).resolves.toBeUndefined()
      expect(t.storage.getItem(SESSION_KEY)).toBeNull()
      expect(t.assigned).toEqual([])
    })

    it('ignores a logout endpoint on another origin, and sign-in still works', async () => {
      const { t } = withSession(() => discovery({ end_session_endpoint: 'https://evil.example/logout' }))
      await t.p.signOut()
      expect(t.assigned).toEqual([])
      await t.p.beginSignIn!()
      expect(t.assigned).toHaveLength(1)
    })

    it('does nothing more when nobody was signed in', async () => {
      const t = setup({ disco: () => discovery({ end_session_endpoint: END }) })
      await t.p.signOut()
      expect(t.assigned).toEqual([])
      expect(t.calls).toEqual([]) // no pointless request to the provider
    })
  })

  it('refreshes by itself shortly before expiry', async () => {
    vi.useFakeTimers()
    try {
      let clock = T0
      const t = signedIn({ clock: () => clock, token: () => json({ id_token: idToken({ exp: T0 / 1000 + 7200 }), refresh_token: 'R2' }) })
      await t.p.getSession()
      expect(t.calls).toHaveLength(0)
      clock = T0 + 3541 * 1000
      await vi.advanceTimersByTimeAsync(3541 * 1000)
      expect(t.calls.filter((c) => c.url === `${ISSUER}/token`)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the provider’s configuration is not trusted blindly', () => {
  it('refuses a discovery document that names a different issuer', async () => {
    const t = setup({ disco: () => discovery({ issuer: 'https://evil.example/dex' }) })
    await expect(t.p.beginSignIn!()).rejects.toThrow(/different issuer/)
    expect(t.assigned).toHaveLength(0)
  })

  it.each(['authorization_endpoint', 'token_endpoint'])('refuses a %s on another origin', async (k) => {
    const t = setup({ disco: () => discovery({ [k]: 'https://evil.example/x' }) })
    await expect(t.p.beginSignIn!()).rejects.toThrow(/another origin/)
    expect(t.assigned).toHaveLength(0)
  })

  it('does not remember a failed discovery', async () => {
    let fail = true
    const t = setup({ disco: () => (fail ? json({}, 500) : discovery()) })
    await expect(t.p.beginSignIn!()).rejects.toThrow()
    fail = false
    await t.p.beginSignIn!()
    expect(t.assigned).toHaveLength(1)
  })

  it('accepts https and http on localhost only', () => {
    expect(() => assertSafeIssuer('https://auth.example.com/dex')).not.toThrow()
    expect(() => assertSafeIssuer('http://localhost:5556/dex')).not.toThrow()
    expect(() => assertSafeIssuer('http://127.0.0.1:5556/dex')).not.toThrow()
    expect(() => assertSafeIssuer('http://auth.example.com/dex')).toThrow(/https/)
    expect(() => assertSafeIssuer('http://localhost.evil.example/dex')).toThrow(/https/)
    expect(() => assertSafeIssuer('javascript:alert(1)')).toThrow()
    expect(() => assertSafeIssuer('not a url')).toThrow()
  })

  it('signIn with a password is not possible: the person signs in on the provider’s page', async () => {
    const t = setup()
    await expect(t.p.signIn('a@x.test', 'pw')).rejects.toThrow(/provider/)
    expect(t.calls).toHaveLength(0)
  })
})

describe('signing in from a URL the operating system hands back (Android system browser)', () => {
  const NATIVE = 'app.edgesync.mobile:/callback'
  function nativeSetup(token: Handler) {
    const t = setup({ token })
    const navigated: string[] = []
    const p = createOidcProvider(
      { issuer: ISSUER, clientId: CLIENT, redirectUri: NATIVE },
      { ...t.deps, navigate: (u) => void navigated.push(u) },
    )
    return { ...t, p, navigated }
  }

  it('sends the custom-scheme redirect URI to the provider and opens it through navigate, not by leaving the page', async () => {
    const t = nativeSetup(() => json({}))
    await t.p.beginSignIn!()
    expect(t.assigned).toHaveLength(0)
    expect(new URL(t.navigated[0]!).searchParams.get('redirect_uri')).toBe(NATIVE)
  })

  it('finishes the sign-in from the returned URL, using the same redirect URI at the token endpoint', async () => {
    let nonce = ''
    const t = nativeSetup(() => json({ id_token: idToken({ nonce }), refresh_token: 'R1' }))
    await t.p.beginSignIn!()
    const saved = JSON.parse(t.pending.getItem(PENDING_KEY)!)
    nonce = saved.nonce
    const seen: unknown[] = []
    t.p.onChange((s) => seen.push(s?.userId ?? null))
    await t.p.completeSignIn!(`${NATIVE}?code=abc&state=${saved.state}`)
    expect(seen).toEqual(['user-1'])
    const post = t.calls.find((c) => c.url === `${ISSUER}/token`)!.body!
    expect(post.get('redirect_uri')).toBe(NATIVE)
    expect(post.get('code_verifier')).toBe(saved.verifier)
    expect(t.replaced).toEqual([]) // the page’s own address bar is not touched
    expect(JSON.parse(t.storage.getItem(SESSION_KEY)!).refreshToken).toBe('R1')
  })

  it('ignores a URL that is not this app’s redirect, even with a plausible code and state', async () => {
    const t = nativeSetup(() => json({ id_token: idToken() }))
    await t.p.beginSignIn!()
    const saved = JSON.parse(t.pending.getItem(PENDING_KEY)!)
    await t.p.completeSignIn!(`https://evil.example/callback?code=abc&state=${saved.state}`)
    expect(t.calls.some((c) => c.url === `${ISSUER}/token`)).toBe(false)
    expect(t.pending.getItem(PENDING_KEY)).not.toBeNull() // the real sign-in is still waiting
  })

  it('refuses a returned URL whose state is not this app’s, and says nothing was signed in', async () => {
    const t = nativeSetup(() => json({ id_token: idToken() }))
    await t.p.beginSignIn!()
    const seen: unknown[] = []
    t.p.onChange((s) => seen.push(s))
    await t.p.completeSignIn!(`${NATIVE}?code=abc&state=forged`)
    expect(t.calls.some((c) => c.url === `${ISSUER}/token`)).toBe(false)
    expect(seen).toEqual([null])
    expect(t.storage.getItem(SESSION_KEY)).toBeNull()
  })

  it('reports a failed exchange so the sign-in screen can show it', async () => {
    const t = nativeSetup(() => json({ error: 'invalid_grant' }, 400))
    await t.p.beginSignIn!()
    const saved = JSON.parse(t.pending.getItem(PENDING_KEY)!)
    await t.p.completeSignIn!(`${NATIVE}?code=abc&state=${saved.state}`)
    expect(t.p.takeNotice!()).toMatch(/Could not finish/)
  })
})
