# EdgeSync WebSocket Protocol (v0 draft)

Status: draft for M1. Wire-compatible with the `y-websocket` client provider so the
standard client can be used first. Items marked **[V]** must be validated against a
real client during Phase 3.

## Transport
- Endpoint: `GET /ws/{workspaceId}?token=<jwt>` upgraded to WebSocket. **[R]** Browsers
  cannot set headers on a WebSocket, hence the query token. Tokens are short-lived and the
  server must not log the query string.
- All messages are **binary** frames. Text frames are a protocol error (close 1003).

## Framing
Every message starts with a one-byte top-level type, then a payload.

| Byte   | Name       | Payload |
|--------|------------|---------|
| `0x00` | Sync       | sync sub-type byte, then a varint-length-prefixed byte array |
| `0x01` | Awareness  | varint-length-prefixed awareness update (ephemeral, never persisted) |
| other  | —          | Unknown type: ignore and count it; close with 1003 after repeated offenses |

Lengths are lib0 varuint (LEB128), as used by Yjs.

### Sync sub-types (byte after `0x00`)
| Byte | Name      | Meaning |
|------|-----------|---------|
| `0`  | SyncStep1 | Payload is a state vector: "here is what I have, send me what I lack" |
| `1`  | SyncStep2 | Payload is an update containing the ops the requester lacked |
| `2`  | Update    | Payload is an incremental update from a live edit |

## Server behaviour (relay, no Yjs engine in Go)
1. On join the server authorises the JWT against workspace membership, then registers
   the peer in the room.
2. The server **cannot compute diffs** (no Yjs in Go). To hydrate a client it replays the
   stored snapshot, then each `doc_updates` row, as `Update` frames. Yjs applies updates
   idempotently, so replays are safe.
3. To collect a client's offline edits the server sends `SyncStep1` with an empty state
   vector (`00 00 00`); the client answers with `SyncStep2` containing its full state. **[V]**
4. `Update` and `SyncStep2` payloads from a peer are appended to `doc_updates` and
   broadcast to every other peer in the room (never echoed to the sender).
5. `Awareness` frames are broadcast only, never stored.
6. `viewer` role peers may receive but their `Update`/`SyncStep2` frames are dropped. **[R]**

## Limits (initial values, tune after load tests)
| Limit | Value |
|-------|-------|
| Max frame size | 1 MiB |
| Max peers per room | 100 |
| Per-peer send buffer | 256 frames; a full buffer disconnects the slow peer |
| Ping interval / pong deadline | 30 s / 60 s |
| Inbound rate limit | to be measured |

## Close codes
`1000` normal, `1003` bad frame type, `1008` unauthorised, `1009` frame too large,
`1013` room full / try later.
