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
import type { WorkspaceDoc } from './doc.ts'

/**
 *  idle         - not started (waiting for local hydration)
 *  connecting   - opening a socket (first attempt or a retry)
 *  connected    - socket open, but the relay has NOT finished syncing with us yet
 *  synced       - we received the relay's SyncStep2: both sides exchanged what they had
 *  disconnected - no socket; the provider is retrying with exponential backoff
 *  disabled     - sync is switched off (no URL configured) or the handle was destroyed
 *
 * "synced" means ONLY that the exchange with the relay completed. Until M4 the relay keeps
 * its log in memory, so it never means "durably stored on a server".
 */
export type SyncStatus = 'idle' | 'connecting' | 'connected' | 'synced' | 'disconnected' | 'disabled'

export interface SyncState {
  readonly status: SyncStatus
  /** Other clients present in the room (awareness states minus our own). */
  readonly peers: number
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
  /** Inject a WebSocket implementation (tests). Defaults to the global one. */
  WebSocketImpl?: typeof WebSocket
}

export interface SyncHandle {
  getState(): SyncState
  /** Compatible with useSyncExternalStore. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void
  /** Idempotent. Closes the socket, removes our presence and listeners. */
  destroy(): void
}

export const DEFAULT_RELAY_URL = 'ws://127.0.0.1:8080/ws'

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
    WebSocketImpl,
  } = options

  const listeners = new Set<() => void>()
  let destroyed = false
  let started = false
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  let stalled = false

  // No provider at all when disabled: no socket, no timers, no awareness.
  if (url === null) {
    const state: SyncState = { status: 'disabled', peers: 0, detail: 'No relay URL configured' }
    return {
      getState: () => state,
      subscribe: () => () => {},
      destroy() {},
    }
  }

  const provider = new WebsocketProvider(url, handle.workspaceId, handle.doc, {
    connect: false,
    disableBc: true,
    maxBackoffTime: maxBackoffMs,
    ...(WebSocketImpl ? { WebSocketPolyfill: WebSocketImpl } : {}),
  })
  provider.awareness.setLocalStateField('user', user)

  const peerCount = () => Math.max(0, provider.awareness.getStates().size - 1)

  const computeStatus = (): SyncStatus => {
    if (destroyed) return 'disabled'
    if (!started) return 'idle'
    if (provider.wsconnected) return provider.synced ? 'synced' : 'connected'
    return provider.wsconnecting ? 'connecting' : 'disconnected'
  }

  let state: SyncState = { status: 'idle', peers: 0 }
  const refresh = () => {
    const status = computeStatus()
    const peers = status === 'synced' ? peerCount() : 0
    const detail =
      status === 'connected' && stalled
        ? 'Connected, but the relay has not completed sync yet'
        : undefined
    if (status === state.status && peers === state.peers && detail === state.detail) return
    state = { status, peers, detail }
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
  provider.on('sync', onProviderChange)
  provider.awareness.on('change', refresh)

  // The browser told us the network is back: do not wait out the backoff timer.
  const onOnline = () => {
    if (!destroyed && started && !provider.wsconnected) provider.connect()
  }
  globalThis.addEventListener?.('online', onOnline)

  // Hydrate first, then connect. whenHydrated never rejects; it also resolves when storage
  // failed, in which case editing still works and the UI separately reports the storage state.
  void handle.whenHydrated.then(() => {
    if (destroyed) return
    started = true
    provider.connect()
    refresh()
  })

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      clearTimeout(stallTimer)
      globalThis.removeEventListener?.('online', onOnline)
      provider.awareness.off('change', refresh)
      provider.destroy() // closes the socket, clears intervals, removes doc listeners
      state = { status: 'disabled', peers: 0 }
      for (const listener of [...listeners]) listener()
      listeners.clear()
    },
  }
}
