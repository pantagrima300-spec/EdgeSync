import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ApiError,
  loadCachedList,
  MAX_TITLE,
  saveCachedList,
  SessionExpiredError,
  type WorkspaceApi,
  type WorkspaceInfo,
} from '../api/workspaces.ts'

interface Props {
  api: WorkspaceApi
  userId: string
  /** The current access token. When it changes (a refresh, or a different verification state) the list is re-read quietly. */
  token?: string
  onOpen: (workspace: WorkspaceInfo) => void
  /** The relay rejected the token and a refresh did not help. */
  onSessionExpired: () => void
}

type Load =
  | { state: 'loading' }
  | { state: 'ready'; list: WorkspaceInfo[]; offline: boolean }
  | { state: 'error'; message: string }

const ROLE_LABEL = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer (read only)' } as const

export function WorkspacePicker({ api, userId, token, onOpen, onSessionExpired }: Props) {
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [title, setTitle] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const retry = () => {
    setLoad({ state: 'loading' })
    setAttempt((n) => n + 1)
  }

  useEffect(() => {
    let cancelled = false
    api
      .list()
      .then((list) => {
        if (cancelled) return
        saveCachedList(list, userId)
        setLoad({ state: 'ready', list, offline: false })
      })
      .catch((err: unknown) => {
        if (cancelled) return
        if (err instanceof SessionExpiredError) return onSessionExpired()
        // The relay answered but refused (403/5xx) or could not be reached at all. Either way the person
        // can still open what they used before: that is the point of an offline-first app.
        const cached = loadCachedList(userId)
        if (cached.length > 0) setLoad({ state: 'ready', list: cached, offline: true })
        else setLoad({ state: 'error', message: err instanceof ApiError ? err.message : 'Could not reach the relay.' })
      })
    return () => {
      cancelled = true
    }
  }, [api, userId, attempt, onSessionExpired])

  // Quiet re-read: no loading flash, and a failure leaves what is on screen alone. Runs when the token changes
  // (an invite can become claimable once the person's email is verified) and when the tab regains focus (an
  // owner may have invited or removed them meanwhile).
  const quietSeq = useRef(0)
  const quietRefresh = useCallback(() => {
    const seq = ++quietSeq.current
    api.list().then(
      (list) => {
        if (seq !== quietSeq.current) return // a newer read is already in flight
        saveCachedList(list, userId)
        setLoad({ state: 'ready', list, offline: false })
      },
      (err: unknown) => {
        if (seq === quietSeq.current && err instanceof SessionExpiredError) onSessionExpired()
      },
    )
  }, [api, userId, onSessionExpired])
  const firstToken = useRef(true)
  useEffect(() => {
    if (firstToken.current) {
      firstToken.current = false // the first token is the one the first load already used
      return
    }
    quietRefresh()
  }, [token, quietRefresh])
  useEffect(() => {
    const onFocus = () => {
      if (!document.hidden) quietRefresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      quietSeq.current++ // drop any read still in flight
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [quietRefresh])

  const create = useCallback(
    async (e: FormEvent) => {
      e.preventDefault()
      const name = title.trim()
      if (!name || creating) return
      setCreating(true)
      setCreateError(null)
      try {
        const made = await api.create(name)
        const prev = loadCachedList(userId)
        saveCachedList([made, ...prev.filter((w) => w.id !== made.id)], userId)
        setTitle('')
        onOpen(made)
      } catch (err) {
        if (err instanceof SessionExpiredError) return onSessionExpired()
        setCreateError(err instanceof ApiError ? err.message : 'Could not create the workspace. You need a connection for this.')
      } finally {
        setCreating(false)
      }
    },
    [api, creating, onOpen, onSessionExpired, title, userId],
  )

  return (
    <main className="picker">
      <h2>Your workspaces</h2>
      {load.state === 'loading' && <p className="loading" role="status">Loading your workspaces…</p>}
      {load.state === 'error' && (
        <p className="form-error" role="alert">
          {load.message}{' '}
          <button type="button" className="btn-small" onClick={() => retry()}>Try again</button>
        </p>
      )}
      {load.state === 'ready' && (
        <>
          {load.offline && (
            <p className="status-detail" role="status">
              The relay is not reachable, so this is the list from your last visit. You can still open them; changes
              sync when the relay is back.{' '}
              <button type="button" className="btn-small" onClick={() => retry()}>Try again</button>
            </p>
          )}
          {load.list.length === 0 && <p className="empty">No workspaces yet. Create your first one below.</p>}
          <ul className="picker-list">
            {load.list.map((w) => (
              <li key={w.id}>
                <button type="button" className="picker-item" onClick={() => onOpen(w)}>
                  <span className="picker-title">{w.title}</span>
                  <span className={`pill role-${w.role}`}>{ROLE_LABEL[w.role]}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <form className="add-form" onSubmit={create}>
        <input
          aria-label="New workspace title"
          placeholder="New workspace title…"
          value={title}
          maxLength={MAX_TITLE}
          disabled={creating}
          onChange={(e) => setTitle(e.target.value)}
        />
        <button type="submit" className="btn-primary" disabled={creating || title.trim() === ''}>Create</button>
        {createError && <p className="form-error" role="alert">{createError}</p>}
      </form>
    </main>
  )
}
