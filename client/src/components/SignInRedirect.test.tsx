// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { authFromEnv } from '../auth/config.ts'
import type { AuthProvider } from '../auth/provider.ts'
import { SignIn } from './SignIn.tsx'

afterEach(cleanup)

function redirectAuth(over: Partial<AuthProvider> = {}): AuthProvider {
  return {
    kind: 'redirect',
    getSession: () => Promise.resolve(null),
    onChange: () => () => {},
    signIn: () => Promise.reject(new Error('no')),
    signOut: () => Promise.resolve(),
    refresh: () => Promise.resolve(null),
    beginSignIn: vi.fn(() => Promise.resolve()),
    takeNotice: () => null,
    ...over,
  }
}

describe('SignIn with a redirect (OpenID Connect) provider', () => {
  it('shows one Sign in button and no password field, and leaves for the provider when it is pressed', async () => {
    const auth = redirectAuth()
    render(<SignIn auth={auth} onLocal={() => {}} />)
    expect(screen.queryByLabelText(/password/i)).toBeNull()
    expect(screen.queryByLabelText(/email/i)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(auth.beginSignIn).toHaveBeenCalledTimes(1)
    expect(auth.beginSignIn).toHaveBeenCalledWith(undefined)
  })

  it('has a Create an account button that asks the provider for its registration page', () => {
    const auth = redirectAuth()
    render(<SignIn auth={auth} onLocal={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /create an account/i }))
    expect(auth.beginSignIn).toHaveBeenCalledWith({ register: true })
  })

  it('shows what happened to the last attempt, such as a cancelled sign-in', () => {
    render(<SignIn auth={redirectAuth({ takeNotice: () => 'Sign-in was cancelled.' })} onLocal={() => {}} />)
    expect(screen.getByRole('alert').textContent).toBe('Sign-in was cancelled.')
  })

  it('says so plainly when the provider cannot be reached, and lets the person try again', async () => {
    const auth = redirectAuth({ beginSignIn: vi.fn(() => Promise.reject(new Error('down'))) })
    render(<SignIn auth={auth} onLocal={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Could not reach the sign-in server/))
    expect((screen.getByRole('button', { name: 'Sign in' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('still offers this-device-only use', async () => {
    const onLocal = vi.fn()
    render(<SignIn auth={redirectAuth()} onLocal={onLocal} />)
    fireEvent.click(screen.getByRole('button', { name: /without signing in/i }))
    expect(onLocal).toHaveBeenCalled()
  })
})

describe('authFromEnv with OpenID Connect settings', () => {
  it('selects the redirect provider when issuer and client id are both set', () => {
    const a = authFromEnv({ VITE_OIDC_ISSUER: 'https://auth.example.com/dex', VITE_OIDC_CLIENT_ID: 'edgesync-web' })
    expect(a?.kind).toBe('redirect')
  })
  it('needs both values; one alone means local-only mode', () => {
    expect(authFromEnv({ VITE_OIDC_ISSUER: 'https://auth.example.com/dex' })).toBeNull()
    expect(authFromEnv({ VITE_OIDC_CLIENT_ID: 'edgesync-web' })).toBeNull()
  })
  it('wins over Supabase when both are configured', () => {
    const a = authFromEnv({
      VITE_OIDC_ISSUER: 'https://auth.example.com/dex',
      VITE_OIDC_CLIENT_ID: 'edgesync-web',
      VITE_SUPABASE_URL: 'https://x.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'public-anon',
    })
    expect(a?.kind).toBe('redirect')
  })
})
