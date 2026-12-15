import type { Session as SupabaseSession, SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { AuthError } from './provider.ts'
import { createSupabaseProvider, toSession } from './supabase.ts'
import { authFromEnv } from './config.ts'

const raw = (over: Partial<SupabaseSession> = {}): SupabaseSession =>
  ({
    access_token: 'jwt-1',
    refresh_token: 'r',
    expires_in: 3600,
    expires_at: 2_000_000_000,
    token_type: 'bearer',
    user: { id: 'user-1', email: 'a@example.test' },
    ...over,
  }) as SupabaseSession

describe('toSession', () => {
  it('maps the fields the app needs, and nothing else (no refresh token leaks into app state)', () => {
    const s = toSession(raw())
    expect(s).toEqual({ accessToken: 'jwt-1', expiresAt: 2_000_000_000, userId: 'user-1', email: 'a@example.test' })
    expect(JSON.stringify(s)).not.toContain('refresh')
  })
  it('returns null for no session or a malformed one', () => {
    expect(toSession(null)).toBeNull()
    expect(toSession(raw({ access_token: '' }))).toBeNull()
    expect(toSession(raw({ user: undefined as never }))).toBeNull()
  })
  it('falls back to now + expires_in when expires_at is missing', () => {
    const s = toSession(raw({ expires_at: undefined, expires_in: 100 }))!
    expect(s.expiresAt).toBeGreaterThan(Date.now() / 1000 + 90)
    expect(s.expiresAt).toBeLessThan(Date.now() / 1000 + 110)
  })
})

function stubClient(parts: Record<string, unknown>) {
  return { auth: parts } as unknown as SupabaseClient
}

describe('createSupabaseProvider (stub client; the real SDK is not exercised here)', () => {
  it('signIn passes credentials through and turns an SDK error into a displayable AuthError', async () => {
    const signInWithPassword = vi.fn().mockResolvedValue({ error: { message: 'Invalid login credentials' } })
    const p = createSupabaseProvider(stubClient({ signInWithPassword }))
    const err = await p.signIn('a@example.test', 'hunter2').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AuthError)
    expect((err as Error).message).toBe('Invalid login credentials')
    expect((err as Error).message).not.toContain('hunter2')
    expect(signInWithPassword).toHaveBeenCalledWith({ email: 'a@example.test', password: 'hunter2' })

    signInWithPassword.mockResolvedValue({ error: null })
    await expect(p.signIn('a@example.test', 'ok')).resolves.toBeUndefined()
  })

  it('getSession maps the stored session, and treats an SDK error as signed out', async () => {
    const getSession = vi.fn().mockResolvedValue({ data: { session: raw() }, error: null })
    const p = createSupabaseProvider(stubClient({ getSession }))
    expect((await p.getSession())?.userId).toBe('user-1')
    getSession.mockResolvedValue({ data: { session: null }, error: { message: 'x' } })
    expect(await p.getSession()).toBeNull()
  })

  it('onChange forwards mapped sessions (token refresh arrives here) and unsubscribes', () => {
    let cb!: (event: string, s: SupabaseSession | null) => void
    const unsubscribe = vi.fn()
    const onAuthStateChange = vi.fn((fn: typeof cb) => {
      cb = fn
      return { data: { subscription: { unsubscribe } } }
    })
    const p = createSupabaseProvider(stubClient({ onAuthStateChange }))
    const seen: Array<string | null> = []
    const off = p.onChange((s) => seen.push(s?.accessToken ?? null))
    cb('TOKEN_REFRESHED', raw({ access_token: 'jwt-2' }))
    cb('SIGNED_OUT', null)
    expect(seen).toEqual(['jwt-2', null])
    off()
    expect(unsubscribe).toHaveBeenCalled()
  })

  it('refresh returns the new session, or null when the SDK cannot refresh', async () => {
    const refreshSession = vi.fn().mockResolvedValue({ data: { session: raw({ access_token: 'jwt-3' }) }, error: null })
    const p = createSupabaseProvider(stubClient({ refreshSession }))
    expect((await p.refresh())?.accessToken).toBe('jwt-3')
    refreshSession.mockResolvedValue({ data: { session: null }, error: { message: 'bad refresh token' } })
    expect(await p.refresh()).toBeNull()
  })

  it('signOut calls the SDK', async () => {
    const signOut = vi.fn().mockResolvedValue({ error: null })
    await createSupabaseProvider(stubClient({ signOut })).signOut()
    expect(signOut).toHaveBeenCalled()
  })
})

describe('authFromEnv', () => {
  it('is null (local-only mode) unless BOTH url and key are set', () => {
    expect(authFromEnv({})).toBeNull()
    expect(authFromEnv({ VITE_SUPABASE_URL: 'https://x.supabase.co' })).toBeNull()
    expect(authFromEnv({ VITE_SUPABASE_ANON_KEY: 'k' })).toBeNull()
    expect(authFromEnv({ VITE_SUPABASE_URL: '  ', VITE_SUPABASE_ANON_KEY: '  ' })).toBeNull()
  })
  it('never picks the dev provider outside `vite dev`, even when the flag is set', () => {
    expect(authFromEnv({ VITE_DEV_FAKE_AUTH: '1', DEV: false })).toBeNull()
    expect(authFromEnv({ VITE_DEV_FAKE_AUTH: '1' })).toBeNull()
    expect(authFromEnv({ VITE_DEV_FAKE_AUTH: '1', DEV: true })).not.toBeNull()
  })
})
