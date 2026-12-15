import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { apiBaseFromRelay, createWorkspaceApi, type WorkspaceInfo } from './api/workspaces.ts'
import { authFromEnv } from './auth/config.ts'
import type { AuthProvider, Session } from './auth/provider.ts'
import { useSession } from './auth/useSession.ts'
import { SharePanel } from './components/SharePanel.tsx'
import { SignIn } from './components/SignIn.tsx'
import { WorkspacePicker } from './components/WorkspacePicker.tsx'
import { WorkspaceView } from './components/WorkspaceView.tsx'
import { relayUrlFromEnv, type SyncOptions } from './crdt/sync.ts'

// Local-only mode (no VITE_SUPABASE_*): one workspace, no sign-in, exactly as before M4e. Against a relay with a
// database but WITHOUT auth the id must be a UUID of an existing workspace: set VITE_WORKSPACE_ID
// (see scripts/seed-workspace.ps1).
export const DEFAULT_WORKSPACE_ID: string =
  (import.meta.env?.VITE_WORKSPACE_ID as string | undefined)?.trim() || 'local-workspace'
/** The device-only workspace offered to a signed-out person when sign-in is configured. */
export const LOCAL_WORKSPACE_ID = 'local-workspace'

let envAuth: { value: AuthProvider | null } | undefined
/** One provider per page load, even across StrictMode's double render (two SDK clients would fight over storage). */
const defaultAuth = (): AuthProvider | null => (envAuth ??= { value: authFromEnv() }).value

export interface AppProps {
  /** Sign-in provider. Default: from the Vite env; null = local-only mode. Tests inject a fake. */
  auth?: AuthProvider | null
  /** Relay WebSocket URL (e.g. ws://127.0.0.1:8080/ws). Default: from the Vite env. */
  relayUrl?: string | null
  /** Extra sync options (tests inject a WebSocket implementation). */
  syncOptions?: SyncOptions
  fetchImpl?: typeof fetch
}

function Shell({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-left"><h1>EdgeSync</h1></div>
        {trailing && <div className="topbar-right">{trailing}</div>}
      </header>
      {children}
    </div>
  )
}

export default function App({ auth: authProp, relayUrl: relayProp, syncOptions, fetchImpl }: AppProps = {}) {
  const auth = authProp !== undefined ? authProp : defaultAuth()
  const relayUrl = relayProp !== undefined ? relayProp : relayUrlFromEnv()
  const { loading, session } = useSession(auth)
  const [localMode, setLocalMode] = useState(false)

  if (!auth) return <WorkspaceView workspaceId={DEFAULT_WORKSPACE_ID} sync={syncOptions ?? {}} />
  if (loading) return <Shell><p className="loading" role="status">Checking your sign-in…</p></Shell>

  if (!session) {
    if (localMode) {
      return (
        <WorkspaceView
          workspaceId={LOCAL_WORKSPACE_ID}
          sync={false}
          trailing={<button type="button" className="btn-small" onClick={() => setLocalMode(false)}>Sign in</button>}
        />
      )
    }
    return <Shell><SignIn auth={auth} onLocal={() => setLocalMode(true)} /></Shell>
  }
  return <SignedIn auth={auth} session={session} relayUrl={relayUrl} syncOptions={syncOptions} fetchImpl={fetchImpl} />
}

function SignedIn({ auth, session, relayUrl, syncOptions, fetchImpl }: {
  auth: AuthProvider
  session: Session
  relayUrl: string | null
  syncOptions?: SyncOptions
  fetchImpl?: typeof fetch
}) {
  const [open, setOpen] = useState<WorkspaceInfo | null>(null)
  const [expired, setExpired] = useState(false)
  const [sharing, setSharing] = useState(false)
  // The REST client reads the token through a ref, so a refreshed token is used without rebuilding it.
  const tokenRef = useRef(session.accessToken)
  useLayoutEffect(() => {
    tokenRef.current = session.accessToken
  })
  const onSessionExpired = useCallback(() => setExpired(true), [])

  const api = useMemo(
    () =>
      relayUrl
        ? createWorkspaceApi({
            baseUrl: apiBaseFromRelay(relayUrl),
            getToken: () => tokenRef.current,
            refresh: async () => {
              const fresh = await auth.refresh()
              if (fresh) tokenRef.current = fresh.accessToken // event handler context, not render
              return fresh?.accessToken ?? null
            },
            fetchImpl,
          })
        : null,
    [auth, relayUrl, fetchImpl],
  )

  const account = (
    <>
      <span className="muted" title="Signed in">{session.email ?? 'Signed in'}</span>
      <button type="button" className="btn-small" onClick={() => void auth.signOut()}>Sign out</button>
    </>
  )

  if (!api) {
    return <Shell trailing={account}><p className="form-error" role="alert">No relay is configured (VITE_RELAY_URL is empty), so there are no shared workspaces to open.</p></Shell>
  }
  if (expired) {
    return (
      <Shell trailing={account}>
        <p className="form-error" role="alert">
          The relay no longer accepts your sign-in. Sign out and sign in again. Anything you wrote is safe on this device.
        </p>
      </Shell>
    )
  }
  if (!open) {
    return (
      <Shell trailing={account}>
        <WorkspacePicker api={api} userId={session.userId} onOpen={setOpen} onSessionExpired={onSessionExpired} />
      </Shell>
    )
  }
  return (
    <WorkspaceView
      key={open.id}
      workspaceId={open.id}
      sync={{ ...(relayUrl ? { url: relayUrl } : {}), ...syncOptions }}
      token={session.accessToken}
      readOnly={open.role === 'viewer'}
      leading={
        <>
          <button type="button" className="btn-small" onClick={() => { setOpen(null); setSharing(false) }}>← Workspaces</button>
          <span className="ws-title">{open.title}</span>
          <button type="button" className="btn-small" aria-expanded={sharing} onClick={() => setSharing((v) => !v)}>People</button>
        </>
      }
      trailing={account}
      panel={sharing && (
        <SharePanel
          api={api}
          workspaceId={open.id}
          userId={session.userId}
          role={open.role}
          onClose={() => setSharing(false)}
          onSessionExpired={onSessionExpired}
        />
      )}
    />
  )
}
