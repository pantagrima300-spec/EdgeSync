// Network sync for one workspace: attaches y-websocket to the doc from OUTSIDE doc.ts.
//
// Rules for this file:
//   * No React imports. The React layer reads `SyncHandle` through useSyncState.
//   * The socket is opened only AFTER local hydration finished (`whenHydrated`). Otherwise the
//     relay could hand us state before IndexedDB has merged, and any "is this doc empty?"
//     initialization logic would race the network.
//   * BroadcastChannel is disabled: cross-tab sync through the browser would mask relay bugs,
//     and every change must take the same path (tab -> relay -> tab) while we are testing.
//   * Presence only (awareness). Awareness state lives outside the Y.Doc; it is never persisted.
import { WebsocketProvider } from 'y-websocket'
import * as Y from 'yjs'
import type { WorkspaceDoc } from './doc.ts'

/**
 *  idle         - not started (waiting for local hydration)
 *  connecting   - opening a socket (first attempt or a retry)
 *  connected    - socket open, but the relay has NOT finished syncing with us yet
 *  synced       - we received the relay's SyncStep2: both sides exchanged what they had
 *  disconnected - no socket; the provider is retrying with exponential backoff
 *  blocked      - the workspace is too large for the relay's frame limit; NOT retried automatically
 *  disabled     - sync is switched off (no URL configured) or the handle was destroyed
 *
 * "synced" means ONLY that the exchange with the relay completed. Until M4 the relay keeps
 * its log in memory, so it never means "durably stored on a server".
 */
export type SyncStatus = 'idle' | 'connecting' | 'connected' | 'synced' | 'disconnected' | 'blocked' | 'disabled'

export interface SyncState {
  readonly status: SyncStatus
  /** Other clients present in the room (awareness states minus our own). */
  readonly peers: number
  /** Encoded document size as a fraction of the relay's frame limit (0..1+), rounded to 0.01. */
  readonly sizeRatio: number
  /** Set when something looks wrong, e.g. connected but no SyncStep2 for a long time. */
  readonly detail?: string
}

export interface SyncUser {
  readonly name: string
  readonly color: string
}

export interface SyncOptions {
  /** Relay base URL without the workspace id, e.g. ws://127.0.0.1:8080/ws. null disables sync. */
  url?: string | null
  user?: SyncUser
  /** Upper bound for reconnect backoff. Default 5000 ms. */
  maxBackoffMs?: number
  /** How long "connected" may last without SyncStep2 before we say so. Default 10000 ms. */
  syncStallMs?: number
  /** The relay's max frame size. A full-state SyncStep2 larger than this is refused (close 1009).
   *  Default: VITE_RELAY_MAX_FRAME_BYTES or 1 MiB, matching the relay's default. */
  maxFrameBytes?: number
  /** Inject a WebSocket implementation (tests). Defaults to the global one. */
  WebSocketImpl?: typeof WebSocket
  /** Answer the relay's snapshot requests (compaction). Default true. The relay only asks when
   *  it was started with compaction enabled. */
  compaction?: boolean
  /** Where to POST snapshots. Default: derived from the relay URL (ws://h/ws -> http://h/api/workspaces/<id>/snapshot). */
  snapshotUrl?: string
  /** Inject fetch (tests). Defaults to the global one. */
  fetchImpl?: typeof fetch
  /** Access token (Supabase JWT). Sent as the `token` query parameter of the WebSocket URL (browsers cannot
   *  set headers on a WebSocket) and as a Bearer header on snapshot uploads. Omit for a local relay without
   *  authentication. Replace it with `setToken` before it expires. */
  token?: string | null
  /** Called when the relay closes this connection because the person was removed ('removed') or their role
   *  changed ('role-changed'). The connection stays closed: the app decides what to do next. */
  onAccessChange?: (change: AccessChange) => void
}

export interface SyncHandle {
  getState(): SyncState
  /** Compatible with useSyncExternalStore. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void
  /** Use a new access token for the next (re)connect and for snapshot uploads. Does not reconnect by itself. */
  setToken(token: string | null): void
  /** Leave the `blocked` state and try again (e.g. after the relay limit was raised or a fresh token was set). */
  retry(): void
  /** Idempotent. Closes the socket, removes our presence and listeners. */
  destroy(): void
}

export const DEFAULT_RELAY_URL = 'ws://127.0.0.1:8080/ws'
export const DEFAULT_MAX_FRAME_BYTES = 1 << 20
/** Bytes of framing around an update inside a sync frame: type, sub-type, length varint (<= 5). */
const FRAME_OVERHEAD = 16
/** Show a warning in the UI from this fraction of the limit. */
export const SIZE_WARN_RATIO = 0.75

function maxFrameBytesFromEnv(): number {
  const raw = Number(import.meta.env?.VITE_RELAY_MAX_FRAME_BYTES)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_FRAME_BYTES
}

/** Relay -> client frame type asking for a snapshot (an EdgeSync extension to y-websocket). */
const MESSAGE_BARRIER = 100
const BARRIER_TOKEN_BYTES = 16

/** ws://host/ws -> http://host/api/workspaces/<id>/snapshot (wss -> https). */
export function snapshotUrlFor(relayUrl: string, workspaceId: string): string {
  const http = relayUrl.replace(/^ws(s?):/, 'http$1:').replace(/\/ws\/?$/, '')
  return `${http}/api/workspaces/${encodeURIComponent(workspaceId)}/snapshot`
}

function varUint(n: number): number[] {
  const out: number[] = []
  while (n > 127) {
    out.push(128 | (n & 127))
    n = Math.floor(n / 128)
  }
  out.push(n)
  return out
}

/** Upload body: token (16 bytes) | varuint(len(vector)) | vector | state. */
export function snapshotBody(token: Uint8Array, vector: Uint8Array, state: Uint8Array): Uint8Array {
  const len = varUint(vector.length)
  const body = new Uint8Array(token.length + len.length + vector.length + state.length)
  body.set(token, 0)
  body.set(len, token.length)
  body.set(vector, token.length + len.length)
  body.set(state, token.length + len.length + vector.length)
  return body
}

/** WebSocket close code the relay uses for an over-sized frame. */
const CLOSE_MESSAGE_TOO_BIG = 1009
/** The relay closes a socket with this code when the token that opened it has expired. */
const CLOSE_TOKEN_EXPIRED = 4401
/** The relay closes a socket with these when the owner changed this person's role (4402) or removed them (4403). */
const CLOSE_ROLE_CHANGED = 4402
const CLOSE_ACCESS_REMOVED = 4403

/** What the relay told this connection about the person's access. */
export type AccessChange = 'removed' | 'role-changed'

/** Relay URL from the Vite env (VITE_RELAY_URL), else the local default. Empty string disables. */
export function relayUrlFromEnv(): string | null {
  const raw = (import.meta.env?.VITE_RELAY_URL as string | undefined) ?? DEFAULT_RELAY_URL
  return raw.trim() === '' ? null : raw.trim().replace(/\/+$/, '')
}

const randomColor = () => `hsl(${Math.floor(Math.random() * 360)} 70% 45%)`

export function openSync(handle: WorkspaceDoc, options: SyncOptions = {}): SyncHandle {
  const {
    url = relayUrlFromEnv(),
    user = { name: 'Anonymous', color: randomColor() },
    maxBackoffMs = 5000,
    syncStallMs = 10_000,
    maxFrameBytes = maxFrameBytesFromEnv(),
    WebSocketImpl,
    compaction = true,
    snapshotUrl,
    fetchImpl,
    token = null,
    onAccessChange,
  } = options

  const listeners = new Set<() => void>()
  let destroyed = false
  let started = false
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  let stalled = false

  // No provider at all when disabled: no socket, no timers, no awareness.
  if (url === null) {
    const state: SyncState = {
      status: 'disabled',
      peers: 0,
      sizeRatio: 0,
      detail: 'No relay URL configured',
    }
    return {
      getState: () => state,
      subscribe: () => () => {},
      setToken() {},
      retry() {},
      destroy() {},
    }
  }

  const provider = new WebsocketProvider(url, handle.workspaceId, handle.doc, {
    connect: false,
    disableBc: true,
    maxBackoffTime: maxBackoffMs,
    // y-websocket appends these to the URL on every connect, so a token set later is picked up.
    params: token ? { token } : {},
    // A refusal for size is permanent until the document or the limit changes: reconnecting
    // would resend the same oversize state forever. Everything else keeps y-websocket's default
    // (4400-4499 are permanent, the rest retry with backoff).
    shouldReconnect: (event) =>
      event.code !== CLOSE_MESSAGE_TOO_BIG && !(event.code >= 4400 && event.code <= 4499),
    ...(WebSocketImpl ? { WebSocketPolyfill: WebSocketImpl } : {}),
  })
  provider.awareness.setLocalStateField('user', user)

  // Compaction. The relay sends a barrier frame through the same ordered stream as every update,
  // so by the time we handle it our document contains everything the relay had logged before it.
  // We encode state and state vector in ONE synchronous step (no edit can fall between them) and
  // upload both. A failure is harmless: the relay forgets the request and asks again later.
  let uploading = false
  if (compaction) {
    provider.messageHandlers[MESSAGE_BARRIER] = (_encoder, decoder) => {
      const token = decoder.arr.slice(decoder.pos)
      decoder.pos = decoder.arr.length
      if (uploading || destroyed || token.length !== BARRIER_TOKEN_BYTES) return
      uploading = true
      const state = Y.encodeStateAsUpdate(handle.doc)
      const vector = Y.encodeStateVector(handle.doc)
      const doSend = fetchImpl ?? globalThis.fetch.bind(globalThis)
      void doSend(snapshotUrl ?? snapshotUrlFor(url, handle.workspaceId), {
        method: 'POST',
        // text/plain keeps this a CORS "simple request": no preflight round trip.
        headers: {
          'Content-Type': 'text/plain',
          ...(provider.params.token ? { Authorization: `Bearer ${provider.params.token}` } : {}),
        },
        body: snapshotBody(token, vector, state) as BodyInit,
      })
        .catch(() => undefined)
        .finally(() => {
          uploading = false
        })
    }
  }

  let blockedDetail: string | null = null
  // The relay ends a socket at its token's expiry (4401) even if the app has refreshed the token since: the
  // token is checked once, at connect. `tokenAtConnect` lets us tell "expired and a newer token is waiting"
  // (reconnect at once) from "expired and nothing newer" (blocked until setToken).
  let blockedByExpiry = false
  let tokenAtConnect: string | undefined
  const tooLargeDetail = (bytes: number) =>
    `This workspace is too large to sync (${Math.round(bytes / 1024)} KiB; relay limit ` +
    `${Math.round(maxFrameBytes / 1024)} KiB). Your data is safe on this device.`
  // Size of the whole state as one frame: what a (re)connect has to send in a single SyncStep2.
  const stateBytes = () => Y.encodeStateAsUpdate(handle.doc).length
  const exceedsLimit = (bytes: number) => bytes + FRAME_OVERHEAD > maxFrameBytes

  const peerCount = () => Math.max(0, provider.awareness.getStates().size - 1)

  const computeStatus = (): SyncStatus => {
    if (destroyed) return 'disabled'
    if (!started) return 'idle'
    if (blockedDetail !== null) return 'blocked'
    if (provider.wsconnected) return provider.synced ? 'synced' : 'connected'
    return provider.wsconnecting ? 'connecting' : 'disconnected'
  }

  let sizeRatio = 0
  let state: SyncState = { status: 'idle', peers: 0, sizeRatio: 0 }
  const refresh = () => {
    const status = computeStatus()
    const peers = status === 'synced' ? peerCount() : 0
    const detail =
      status === 'blocked'
        ? (blockedDetail ?? undefined)
        : status === 'connected' && stalled
          ? 'Connected, but the relay has not completed sync yet'
          : undefined
    if (
      status === state.status &&
      peers === state.peers &&
      detail === state.detail &&
      sizeRatio === state.sizeRatio
    ) {
      return
    }
    state = { status, peers, sizeRatio, detail }
    for (const listener of [...listeners]) listener()
  }

  const armStallTimer = () => {
    clearTimeout(stallTimer)
    stalled = false
    if (computeStatus() !== 'connected') return
    stallTimer = setTimeout(() => {
      stalled = true
      refresh()
    }, syncStallMs)
  }

  const onProviderChange = () => {
    armStallTimer()
    refresh()
  }
  provider.on('status', onProviderChange)
  // Terminal close (see shouldReconnect above): the relay refused our state as too large.
  provider.on('closed', (info: { code: number }) => {
    if (info.code === CLOSE_MESSAGE_TOO_BIG) {
      blockedDetail = tooLargeDetail(stateBytes())
      onProviderChange()
    } else if (info.code === CLOSE_ACCESS_REMOVED || info.code === CLOSE_ROLE_CHANGED) {
      // Both are terminal here (4400-4499 are not retried). The app decides what happens next: after a removal it
      // leaves the workspace; after a role change it asks the relay for the new role and opens the workspace again.
      const removed = info.code === CLOSE_ACCESS_REMOVED
      blockedDetail = removed
        ? 'Your access to this workspace was removed. Your copy stays on this device.'
        : 'Your role in this workspace changed. Reconnecting with the new role…'
      onProviderChange()
      if (!destroyed) onAccessChange?.(removed ? 'removed' : 'role-changed')
    } else if (info.code === CLOSE_TOKEN_EXPIRED) {
      // Reconnecting with the same token would be refused again: wait for setToken + retry.
      if (provider.params.token && provider.params.token !== tokenAtConnect && !destroyed) {
        connectIfFits() // a fresh token arrived while the old socket was still open
        return
      }
      blockedByExpiry = true
      blockedDetail = 'Your sign-in expired. Sign in again to keep syncing. Your data is safe on this device.'
      onProviderChange()
    }
  })
  provider.on('sync', onProviderChange)
  provider.awareness.on('change', refresh)

  // Encoding the whole state is O(document size), so do it at most once per second.
  let sizeTimer: ReturnType<typeof setTimeout> | undefined
  const updateSize = () => {
    sizeRatio = Math.round((stateBytes() / maxFrameBytes) * 100) / 100
    refresh()
  }
  const onDocUpdate = () => {
    if (sizeTimer === undefined) {
      sizeTimer = setTimeout(() => {
        sizeTimer = undefined
        if (!destroyed) updateSize()
      }, 1000)
    }
  }
  handle.doc.on('update', onDocUpdate)

  // Connect unless the whole state cannot fit in one frame: connecting would only fail.
  const connectIfFits = () => {
    const bytes = stateBytes()
    sizeRatio = Math.round((bytes / maxFrameBytes) * 100) / 100
    if (exceedsLimit(bytes)) {
      blockedByExpiry = false
      blockedDetail = tooLargeDetail(bytes)
      refresh()
      return
    }
    blockedDetail = null
    blockedByExpiry = false
    tokenAtConnect = provider.params.token
    provider.connect()
    refresh()
  }

  // The browser told us the network is back: do not wait out the backoff timer.
  const onOnline = () => {
    if (!destroyed && started && blockedDetail === null && !provider.wsconnected) provider.connect()
  }
  globalThis.addEventListener?.('online', onOnline)

  // Hydrate first, then connect. whenHydrated never rejects; it also resolves when storage
  // failed, in which case editing still works and the UI separately reports the storage state.
  void handle.whenHydrated.then(() => {
    if (destroyed) return
    started = true
    connectIfFits()
  })

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setToken(next) {
      if (next) provider.params.token = next
      else delete provider.params.token
      // Waiting for exactly this: reconnect now instead of making the app also call retry().
      if (next && blockedByExpiry && started && !destroyed) connectIfFits()
    },
    retry() {
      if (destroyed || !started || blockedDetail === null) return
      connectIfFits()
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      clearTimeout(stallTimer)
      clearTimeout(sizeTimer)
      handle.doc.off('update', onDocUpdate)
      globalThis.removeEventListener?.('online', onOnline)
      provider.awareness.off('change', refresh)
      provider.destroy() // closes the socket, clears intervals, removes doc listeners
      state = { status: 'disabled', peers: 0, sizeRatio }
      for (const listener of [...listeners]) listener()
      listeners.clear()
    },
  }
}
