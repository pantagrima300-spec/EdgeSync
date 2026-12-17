import { useEffect, useState, type FormEvent } from 'react'
import { AuthError, type AuthProvider } from '../auth/provider.ts'

interface Props {
  auth: AuthProvider
  /** Work on this device only, without signing in. */
  onLocal: () => void
}

export function SignIn({ auth, onLocal }: Props) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(() => auth.takeNotice?.() ?? null)

  // A sign-in that finishes outside the page (Android: the system browser) reports a failure through the provider.
  useEffect(() => auth.onChange(() => {
    const n = auth.takeNotice?.()
    if (n) setError(n)
  }), [auth])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await auth.signIn(email.trim(), password)
      setPassword('') // the session arrives through onChange; do not keep the password in state
    } catch (err) {
      setError(err instanceof AuthError ? err.message : 'Could not sign in. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  const redirect = async (register = false) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await auth.beginSignIn?.(register ? { register: true } : undefined) // leaves the page; if it returns, something went wrong
    } catch {
      setError('Could not reach the sign-in server. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  if (auth.kind === 'redirect') {
    return (
      <main className="signin">
        <h2>Sign in to sync</h2>
        <p className="muted">
          Signing in lets you open shared workspaces. Your work always stays on this device first.
        </p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void redirect()}>
          {busy ? 'Opening sign-in…' : 'Sign in'}
        </button>
        <button type="button" className="btn-small" disabled={busy} onClick={() => void redirect(true)}>
          New here? Create an account
        </button>
        <button type="button" className="btn-small" onClick={onLocal}>
          Continue without signing in (this device only)
        </button>
      </main>
    )
  }

  return (
    <main className="signin">
      <h2>Sign in to sync</h2>
      <p className="muted">
        Signing in lets you open shared workspaces. Your work always stays on this device first.
      </p>
      <form onSubmit={submit}>
        <label>
          Email
          <input type="email" autoComplete="username" required value={email} disabled={busy}
            onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" required value={password} disabled={busy}
            onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button type="submit" className="btn-primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <button type="button" className="btn-small" onClick={onLocal}>
        Continue without signing in (this device only)
      </button>
    </main>
  )
}
