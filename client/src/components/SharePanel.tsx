import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ApiError,
  SessionExpiredError,
  type Invite,
  type People,
  type Role,
  type WorkspaceApi,
} from '../api/workspaces.ts'

interface Props {
  api: WorkspaceApi
  workspaceId: string
  userId: string
  /** The signed-in person's own email, shown on their own row (the owner's row has no email stored). */
  email?: string | null
  /** The caller's role: only an owner can change anything. */
  role: Role
  onClose: () => void
  onSessionExpired: () => void
  /** How often the list is refreshed quietly while the panel is open (ms). 0 turns it off. */
  refreshMs?: number
}

type Assignable = Invite['role']
const short = (id: string) => `${id.slice(0, 8)}…`
// Someone can claim an invite (or be removed) while this panel is open, so the list is re-read now and then.
const REFRESH_MS = 5000

export function SharePanel({ api, workspaceId, userId, email: selfEmail = null, role, onClose, onSessionExpired, refreshMs = REFRESH_MS }: Props) {
  const isOwner = role === 'owner'
  // A member's name: their email if the relay knows it; for the signed-in person, their own session email.
  const nameOf = (m: { email: string | null; userId: string }) => m.email ?? (m.userId === userId ? selfEmail : null) ?? short(m.userId)
  const [people, setPeople] = useState<People | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [email, setEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<Assignable>('editor')
  const [busy, setBusy] = useState(false)
  // Removing someone ends their connection at once, so it takes two clicks: the first only asks.
  const [confirming, setConfirming] = useState<string | null>(null)

  const fail = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof SessionExpiredError) return onSessionExpired()
      setError(err instanceof ApiError ? err.message : fallback)
    },
    [onSessionExpired],
  )

  const reload = useCallback(async () => {
    try {
      setPeople(await api.people(workspaceId))
      setError(null)
    } catch (err) {
      fail(err, 'Could not load the member list. You need a connection for this.')
    }
  }, [api, workspaceId, fail])

  useEffect(() => {
    void reload()
  }, [reload])

  // Quiet refresh: paused while the tab is hidden or an action is running; a failed poll keeps the list on
  // screen and shows nothing (the explicit load and every action still report their errors).
  const busyRef = useRef(false)
  busyRef.current = busy
  useEffect(() => {
    if (refreshMs <= 0) return
    let stopped = false
    const id = setInterval(() => {
      if (document.hidden || busyRef.current) return
      api.people(workspaceId).then(
        (next) => {
          if (stopped || busyRef.current) return
          setPeople((cur) => (cur && JSON.stringify(cur) === JSON.stringify(next) ? cur : next))
        },
        (err: unknown) => {
          if (!stopped && err instanceof SessionExpiredError) onSessionExpired()
        },
      )
    }, refreshMs)
    return () => {
      stopped = true
      clearInterval(id)
    }
  }, [api, workspaceId, refreshMs, onSessionExpired])

  const act = async (fn: () => Promise<void>, fallback: string) => {
    if (busy) return
    setBusy(true)
    setConfirming(null)
    try {
      await fn()
      await reload()
    } catch (err) {
      fail(err, fallback)
    } finally {
      setBusy(false)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const addr = email.trim()
    if (!addr) return
    void act(async () => {
      await api.invite(workspaceId, addr, inviteRole)
      setEmail('')
    }, 'Could not send the invite. You need a connection for this.')
  }

  return (
    <section className="share" role="dialog" aria-label="People with access">
      <div className="share-head">
        <h2>People with access{people && <span className="count"> ({people.members.length})</span>}</h2>
        <button type="button" className="btn-small" onClick={onClose}>Close</button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {!people && !error && <p className="muted" role="status">Loading…</p>}
      {people && (
        <>
          <ul className="share-list" aria-label="Members">
            {people.members.map((m) => (
              <li key={m.userId} className="share-row">
                <span className="avatar" aria-hidden="true">{nameOf(m).charAt(0).toUpperCase()}</span>
                <span className="share-who">
                  {nameOf(m)}
                  {m.userId === userId && <span className="muted"> (you)</span>}
                </span>
                {isOwner && m.role !== 'owner' ? (
                  <>
                    <select
                      aria-label={`Role of ${nameOf(m)}`}
                      value={m.role}
                      disabled={busy}
                      onChange={(e) => void act(() => api.setRole(workspaceId, m.userId, e.target.value as Assignable), 'Could not change the role.')}
                    >
                      <option value="editor">Editor</option>
                      <option value="viewer">Viewer (read only)</option>
                    </select>
                    {confirming === m.userId ? (
                      <span className="share-confirm" role="group" aria-label={`Confirm removing ${nameOf(m)}`} onKeyDown={(e) => { if (e.key === 'Escape') setConfirming(null) }}>
                        <span className="muted">Remove them?</span>
                        <button
                          type="button"
                          className="btn-small btn-danger"
                          disabled={busy}
                          autoFocus
                          onClick={() => void act(() => api.removeMember(workspaceId, m.userId), 'Could not remove the member.')}
                        >
                          Yes, remove
                        </button>
                        <button type="button" className="btn-small" onClick={() => setConfirming(null)}>Cancel</button>
                      </span>
                    ) : (
                      <button type="button" className="btn-small" disabled={busy} onClick={() => setConfirming(m.userId)}>
                        Remove
                      </button>
                    )}
                  </>
                ) : (
                  <span className="muted">{m.role}</span>
                )}
              </li>
            ))}
          </ul>
          {isOwner && (
            <>
              <h3>Pending invites</h3>
              {people.invites.length === 0 ? (
                <p className="muted">None.</p>
              ) : (
                <ul className="share-list" aria-label="Pending invites">
                  {people.invites.map((i) => (
                    <li key={i.email} className="share-row">
                      <span className="avatar" aria-hidden="true">{i.email.charAt(0).toUpperCase()}</span>
                      <span className="share-who">{i.email}</span>
                      <span className="muted">{i.role}</span>
                      <button
                        type="button"
                        className="btn-small"
                        disabled={busy}
                        onClick={() => void act(() => api.withdrawInvite(workspaceId, i.email), 'Could not withdraw the invite.')}
                      >
                        Withdraw
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <form className="share-form" onSubmit={submit}>
                <label>
                  Email
                  <input type="email" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" />
                </label>
                <label>
                  Role
                  <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Assignable)}>
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer (read only)</option>
                  </select>
                </label>
                <button type="submit" className="btn-primary" disabled={busy || !email.trim()}>Invite</button>
              </form>
              <p className="callout">
                <span>No email is sent. Tell them to sign in with this address; the invite applies when they do. Removing someone or
                changing their role ends their open connection within a few seconds while the relay is running. They keep
                any copy already on their device.</span>
              </p>
            </>
          )}
        </>
      )}
    </section>
  )
}
