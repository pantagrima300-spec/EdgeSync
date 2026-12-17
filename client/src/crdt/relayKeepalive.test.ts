import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The relay sends an idle peer the 3 bytes 01 01 00 (an awareness update that names no client; server/internal/hub
// keepalive). These tests run the REAL y-websocket 3.1.0 provider on a fake socket to show what that does:
// without any message it drops the connection after about 30 s; with the keepalive it stays, and the keepalive
// causes no reply and no change in presence.
const KEEPALIVE = new Uint8Array([0x01, 0x01, 0x00])

class FakeSocket {
  static last: FakeSocket
  binaryType = ''
  readyState = 1
  sent: Uint8Array[] = []
  closedByClient = false
  onopen: (() => void) | null = null
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  constructor(_url: string, _protocols?: unknown) {
    FakeSocket.last = this
  }
  send(d: Uint8Array) {
    this.sent.push(d)
  }
  close() {
    this.closedByClient = true
    this.readyState = 3
  }
  deliver(bytes: Uint8Array) {
    this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer })
  }
}

// lib0 (used by y-websocket) keeps a reference to Date.now from the moment it is first imported, so the fake clock must
// exist BEFORE y-websocket is imported (and only once per file: packages are not re-imported between tests). Otherwise its
// "30 s" would be measured in real time and these tests would pass without proving anything.
let Y: typeof import('yjs')
let WebsocketProvider: typeof import('y-websocket').WebsocketProvider
beforeAll(async () => {
  vi.useFakeTimers()
  Y = await import('yjs')
  ;({ WebsocketProvider } = await import('y-websocket'))
})
afterAll(() => vi.useRealTimers())

async function open() {
  const doc = new Y.Doc()
  const provider = new WebsocketProvider('ws://relay.test', 'room', doc, {
    WebSocketPolyfill: FakeSocket as unknown as typeof WebSocket,
    disableBc: true,
  })
  const ws = FakeSocket.last
  ws.onopen?.()
  return { provider, ws }
}

describe('y-websocket and the relay keepalive', () => {
  it('control: a client that is sent nothing drops its own connection after about 30 s', async () => {
    const { provider, ws } = await open()
    vi.advanceTimersByTime(25_000)
    expect(ws.closedByClient).toBe(false)
    vi.advanceTimersByTime(10_000)
    expect(ws.closedByClient).toBe(true) // this is the 33 s reconnect cycle seen with one device in a room
    provider.destroy()
  })

  it('stays connected for minutes when the relay sends the keepalive every 10 s', async () => {
    const { provider, ws } = await open()
    for (let i = 0; i < 18; i++) {
      vi.advanceTimersByTime(10_000)
      ws.deliver(KEEPALIVE)
    }
    vi.advanceTimersByTime(2_000)
    expect(ws.closedByClient).toBe(false) // 182 s
    provider.destroy()
  })

  it('applies the keepalive as a no-op: no reply is sent and no presence changes', async () => {
    const { provider, ws } = await open()
    const sentBefore = ws.sent.length
    const states = JSON.stringify([...provider.awareness.getStates()])
    const stamp = provider.wsLastMessageReceived
    vi.advanceTimersByTime(5_000)
    expect(() => ws.deliver(KEEPALIVE)).not.toThrow()
    expect(ws.sent.length).toBe(sentBefore)
    expect(JSON.stringify([...provider.awareness.getStates()])).toBe(states)
    expect(provider.wsLastMessageReceived).toBeGreaterThan(stamp) // counted as "received something"
    provider.destroy()
  })
})
