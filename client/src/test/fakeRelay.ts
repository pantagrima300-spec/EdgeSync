// A minimal in-process relay for client tests. It mimics what the Go relay does at the
// protocol level (send our SyncStep1 on join, answer SyncStep1/2, broadcast updates, cache and
// forward awareness) using the reference y-protocols, so client tests do not need the Go binary.
// The REAL Go relay is exercised end-to-end in M3e.
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import * as Y from 'yjs'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as syncProtocol from 'y-protocols/sync'

const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1

export interface FakeRelay {
  /** Base URL without room, e.g. ws://127.0.0.1:12345 */
  readonly url: string
  /** Currently open sockets. */
  connections(): number
  /** Total sockets ever accepted (open attempts that were not refused). */
  accepted(): number
  /** Server-side document for a room, to assert what the relay holds. */
  doc(room: string): Y.Doc
  /** Behaviours for failure tests. */
  refuseNew: boolean
  /** Accept the socket but never send or answer anything (no SyncStep2 ever). */
  mute: boolean
  /** Largest accepted frame. Bigger frames get the connection closed with 1009, like the Go relay. */
  setMaxFrame(bytes: number): void
  /** Send the relay's compaction request (frame type 100 + token) to every socket in a room. */
  sendBarrier(room: string, token: Uint8Array): void
  /** Request URLs (path + query) of every accepted connection, oldest first. */
  readonly urls: string[]
  /** Close every socket in every room with this code (e.g. 4401, as the Go relay does when a token expires). */
  closeAll(code: number, reason?: string): void
  dropAll(): void
  stop(): Promise<void>
}

export async function startFakeRelay(opts: { maxFrameBytes?: number } = {}): Promise<FakeRelay> {
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    maxPayload: opts.maxFrameBytes ?? 1 << 20, // `ws` closes with 1009 above this
  })
  await new Promise<void>((resolve) => wss.once('listening', resolve))
  const port = (wss.address() as AddressInfo).port

  const docs = new Map<string, Y.Doc>()
  const rooms = new Map<string, Set<WebSocket>>()
  const awarenessCache = new Map<string, Map<WebSocket, Uint8Array>>()
  let acceptedCount = 0

  const roomDoc = (room: string) => {
    let doc = docs.get(room)
    if (!doc) {
      doc = new Y.Doc()
      docs.set(room, doc)
      doc.on('update', (update: Uint8Array, origin: unknown) => {
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, MESSAGE_SYNC)
        syncProtocol.writeUpdate(encoder, update)
        const frame = encoding.toUint8Array(encoder)
        for (const peer of rooms.get(room) ?? []) {
          if (peer !== origin && peer.readyState === peer.OPEN) peer.send(frame)
        }
      })
    }
    return doc
  }

  const relay: FakeRelay = {
    url: `ws://127.0.0.1:${port}`,
    refuseNew: false,
    mute: false,
    connections: () => [...rooms.values()].reduce((n, set) => n + set.size, 0),
    accepted: () => acceptedCount,
    doc: roomDoc,
    setMaxFrame(bytes) {
      wss.options.maxPayload = bytes // read per new connection
    },
    sendBarrier(room, token) {
      const frame = new Uint8Array(1 + token.length)
      frame[0] = 100
      frame.set(token, 1)
      for (const ws of rooms.get(room) ?? []) if (ws.readyState === ws.OPEN) ws.send(frame)
    },
    urls: [],
    closeAll(code, reason = '') {
      for (const set of rooms.values()) for (const ws of set) ws.close(code, reason)
    },
    dropAll() {
      for (const set of rooms.values()) for (const ws of set) ws.terminate()
    },
    async stop() {
      relay.dropAll()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    },
  }

  wss.on('connection', (ws, req) => {
    if (relay.refuseNew) {
      ws.terminate()
      return
    }
    acceptedCount++
    relay.urls.push(req.url ?? '')
    const room = decodeURIComponent((req.url ?? '/').split('?')[0].slice(1))
    const set = rooms.get(room) ?? new Set()
    rooms.set(room, set)
    set.add(ws)
    ws.on('close', () => {
      set.delete(ws)
      awarenessCache.get(room)?.delete(ws)
    })
    ws.on('error', () => {})
    if (relay.mute) return

    const doc = roomDoc(room)
    // Our SyncStep1 first: this is what makes the client push its offline edits.
    const hello = encoding.createEncoder()
    encoding.writeVarUint(hello, MESSAGE_SYNC)
    syncProtocol.writeSyncStep1(hello, doc)
    ws.send(encoding.toUint8Array(hello))
    for (const frame of awarenessCache.get(room)?.values() ?? []) ws.send(frame)

    ws.on('message', (data: Buffer) => {
      if (relay.mute) return
      const bytes = new Uint8Array(data)
      const decoder = decoding.createDecoder(bytes)
      const type = decoding.readVarUint(decoder)
      if (type === MESSAGE_SYNC) {
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, MESSAGE_SYNC)
        syncProtocol.readSyncMessage(decoder, encoder, doc, ws)
        if (encoding.length(encoder) > 1) ws.send(encoding.toUint8Array(encoder))
      } else if (type === MESSAGE_AWARENESS) {
        const cache = awarenessCache.get(room) ?? new Map()
        awarenessCache.set(room, cache)
        cache.set(ws, bytes)
        for (const peer of set) if (peer !== ws && peer.readyState === peer.OPEN) peer.send(bytes)
      }
    })
  })

  return relay
}
