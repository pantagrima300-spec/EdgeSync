// "Share to EdgeSync": the PWA manifest declares a GET share target, so on Android the installed app appears in the
// system share sheet. Sharing opens /share-target?title=&text=&url=. We turn that into a *pending* share, clean the
// URL, and show a banner; nothing is written until the person taps "Add". The shared text is untrusted input
// (any page can link here), which is why it is never added automatically and is only ever rendered as plain text.
import { MAX_TITLE_LENGTH } from '../crdt/tasks.ts'

export const SHARE_PATH = '/share-target'
export const PENDING_SHARE_KEY = 'edgesync.pendingShare'

export interface PendingShare {
  title: string
  /** The shared text was longer than a task title and was cut. */
  shortened: boolean
}

/** Builds a task title from the share sheet's three fields, or null when there is nothing usable. */
export function parseShare(search: string): PendingShare | null {
  const q = new URLSearchParams(search)
  const title = (q.get('title') ?? '').trim()
  const text = (q.get('text') ?? '').trim()
  const url = (q.get('url') ?? '').trim()
  // Android browsers usually put the page URL inside `text` and fill `title` with the page title.
  const main = text || title
  const parts = [main]
  if (url && !main.includes(url)) parts.push(url)
  const joined = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  if (!joined) return null
  if (joined.length <= MAX_TITLE_LENGTH) return { title: joined, shortened: false }
  return { title: joined.slice(0, MAX_TITLE_LENGTH - 1).trimEnd() + '…', shortened: true }
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function safeSession(): Store | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

export function readPendingShare(storage: Store | null = safeSession()): PendingShare | null {
  try {
    const raw = storage?.getItem(PENDING_SHARE_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<PendingShare>
    if (typeof v.title !== 'string' || !v.title.trim() || v.title.length > MAX_TITLE_LENGTH) return null
    return { title: v.title, shortened: v.shortened === true }
  } catch {
    return null
  }
}

export function clearPendingShare(storage: Store | null = safeSession()): void {
  try {
    storage?.removeItem(PENDING_SHARE_KEY)
  } catch {
    // storage unavailable: the banner just will not survive a reload
  }
}

/**
 * Call once at startup. If the page was opened as the share target, remember the share (so a reload or a sign-in
 * step does not lose it) and replace the URL with "/" so reloading cannot add it twice.
 */
export function capturePendingShare(
  loc: Pick<Location, 'pathname' | 'search'> = location,
  hist: Pick<History, 'replaceState'> = history,
  storage: Store | null = safeSession(),
): PendingShare | null {
  if (loc.pathname !== SHARE_PATH) return readPendingShare(storage)
  const share = parseShare(loc.search)
  try {
    if (share) storage?.setItem(PENDING_SHARE_KEY, JSON.stringify(share))
  } catch {
    // storage unavailable: still show it this visit
  }
  hist.replaceState(null, '', '/')
  return share ?? readPendingShare(storage)
}
