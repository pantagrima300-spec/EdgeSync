// The app talks to sign-in through this small interface, never to a vendor SDK directly. That keeps the
// vendor in one file (supabase.ts), and lets tests use a fake that needs no network and no project.
//
// No React in this file. Tokens are bearer credentials: never log them, never put them in a URL except the
// relay WebSocket's `token` parameter (browsers cannot set headers on a WebSocket; see docs/protocol.md).

export interface Session {
  /** The JWT the relay verifies. */
  readonly accessToken: string
  /** Expiry as Unix seconds (the JWT `exp`). */
  readonly expiresAt: number
  readonly userId: string
  readonly email: string | null
}

/** A sign-in problem whose message is safe to show to the person (e.g. "Invalid login credentials"). */
export class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuthError'
  }
}

export interface AuthProvider {
  /** 'redirect' = sign in on the provider's own page (OpenID Connect); default 'password' = email and password in the app. */
  readonly kind?: 'password' | 'redirect'
  /** Redirect providers: leave for the provider's sign-in page. */
  /** register: open the provider's account-creation page instead of its sign-in page (ignored by providers without one). */
  beginSignIn?(opts?: { register?: boolean }): Promise<void>
  /** Redirect providers: finish a sign-in from the URL the operating system handed back to the app. */
  completeSignIn?(url: string): Promise<void>
  /** A message about the last sign-in attempt (e.g. it was cancelled), shown once. */
  takeNotice?(): string | null
  /** The stored session, or null when signed out. Works without a network where the vendor allows it. */
  getSession(): Promise<Session | null>
  /** Called on sign-in, sign-out and token refresh. Returns an unsubscribe function. */
  onChange(listener: (session: Session | null) => void): () => void
  /** Throws AuthError with a displayable message on failure. */
  signIn(email: string, password: string): Promise<void>
  signOut(): Promise<void>
  /** Force a token refresh now (used once after the relay answers 401). Null = could not refresh. */
  refresh(): Promise<Session | null>
}
