import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  apiBaseFromRelay,
  createWorkspaceApi,
  loadCachedList,
  saveCachedList,
  SessionExpiredError,
  type WorkspaceInfo,
} from './api/workspaces.ts'
import { authFromEnv } from './auth/config.ts'
import type { AuthProvider, Session } from './auth/provider.ts'
import { useSession } from './auth/useSession.ts'
import { PendingShareHint } from './components/ShareBanner.tsx'
import { SharePanel } from './components/SharePanel.tsx'
import { ThemeSwitcher } from './components/ThemeSwitcher.tsx'
import { SignIn } from './components/SignIn.tsx'
import { WorkspacePicker } from './components/WorkspacePicker.tsx'
import { WorkspaceView } from './components/WorkspaceView.tsx'
import { getSync } from './crdt/registry.ts'
import { readPendingShare } from './share/shareTarget.ts'
import { relayUrlFromEnv, type AccessChange, type SyncOptions } from './crdt/sync.ts'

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
        <div className="topbar-right"><ThemeSwitcher />{trailing}</div>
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
  // Keyed by user: switching accounts starts the signed-in view afresh (no open workspace, notice or panel left over).
  return <SignedIn key={session.userId} auth={auth} session={session} relayUrl={relayUrl} syncOptions={syncOptions} fetchImpl={fetchImpl} />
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
  const [notice, setNotice] = useState<string | null>(null)
  const openRef = useRef<WorkspaceInfo | null>(null)
  useLayoutEffect(() => {
    openRef.current = open
  })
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

  // The relay closed our connection because the owner removed us or changed our role.
  const onAccessChange = useCallback(
    (change: AccessChange) => {
      const cur = openRef.current
      if (!cur || !api) return
      const leave = (message: string) => {
        saveCachedList(loadCachedList(session.userId).filter((w) => w.id !== cur.id), session.userId)
        setNotice(message)
        setSharing(false)
        setOpen(null)
      }
      const gone = `Your access to "${cur.title}" was removed by its owner. Your copy stays on this device.`
      if (change === 'removed') return leave(gone)
      // Role changed: ask the relay what it is now, then open the workspace again under that role.
      api
        .list()
        .then((list) => {
          if (openRef.current?.id !== cur.id) return // the person already went elsewhere
          const now = list.find((w) => w.id === cur.id)
          if (!now) return leave(gone)
          saveCachedList(list, session.userId)
          setOpen(now) // the view flips read-only on or off with the new role
          // The registry keeps this workspace's sync for a moment after a remount, so reconnect the one that is
          // there (it is parked after the relay's 4402) instead of relying on a rebuild.
          getSync(cur.id)?.retry()
        })
        .catch((err: unknown) => {
          if (err instanceof SessionExpiredError) return onSessionExpired()
          if (openRef.current?.id === cur.id) {
            leave(`Your role in "${cur.title}" changed. Open it again once you are online to see the new role.`)
          }
        })
    },
    [api, session.userId, onSessionExpired],
  )

  const pendingShare = readPendingShare()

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
        {notice && (
          <p className="form-error" role="status">
            {notice} <button type="button" className="btn-small" onClick={() => setNotice(null)}>Dismiss</button>
          </p>
        )}
        {pendingShare && <PendingShareHint share={pendingShare} />}
        <WorkspacePicker api={api} userId={session.userId} token={session.accessToken} onOpen={setOpen} onSessionExpired={onSessionExpired} />
      </Shell>
    )
  }
  return (
    <WorkspaceView
      key={open.id}
      workspaceId={open.id}
      sync={{ ...(relayUrl ? { url: relayUrl } : {}), ...syncOptions, onAccessChange }}
      token={session.accessToken}
      readOnly={open.role === 'viewer'}
      leading={
        <>
          <button type="button" className="btn-small" onClick={() => { setOpen(null); setSharing(false); setNotice(null) }}>← Workspaces</button>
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
          email={session.email}
          role={open.role}
          onClose={() => setSharing(false)}
          onSessionExpired={onSessionExpired}
        />
      )}
    />
  )
}
