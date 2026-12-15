// Used by scripts/verify-supabase.ps1: proves a real access token can OPEN a workspace and sync through the relay.
// Client A writes, client B (same token, second connection) must read it back. The token arrives in the
// EDGESYNC_VERIFY_TOKEN environment variable (never an argument) and is never printed.
//   node scripts/verify-ws.mjs <ws-base-url> <workspace-id>        exit 0 = synced, 1 = failed
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const nm = path.join(here, '..', 'client', 'node_modules')
const imp = (p) => import(pathToFileURL(path.join(nm, p)).href)
const Y = await imp('yjs/dist/yjs.mjs')
const { WebsocketProvider } = await imp('y-websocket/src/y-websocket.js')
const { WebSocket } = await imp('ws/wrapper.mjs')

const [base, room] = process.argv.slice(2)
const token = process.env.EDGESYNC_VERIFY_TOKEN
if (!base || !room || !token) { console.error('usage: EDGESYNC_VERIFY_TOKEN=... node verify-ws.mjs <ws-url> <workspace-id>'); process.exit(2) }

function open() {
  const doc = new Y.Doc()
  const provider = new WebsocketProvider(`${base}/ws`, room, doc, { WebSocketPolyfill: WebSocket, params: { token }, disableBc: true, maxBackoffTime: 500 })
  const synced = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('did not sync within 8 s')), 8000)
    provider.on('sync', (s) => s && (clearTimeout(t), resolve()))
  })
  return { doc, provider, synced }
}

try {
  const a = open()
  await a.synced
  a.doc.getText('notes').insert(0, 'verify-supabase ok')
  await new Promise((r) => setTimeout(r, 800))
  const b = open()
  await b.synced
  const deadline = Date.now() + 5000
  while (b.doc.getText('notes').toString() !== 'verify-supabase ok' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
  const got = b.doc.getText('notes').toString()
  a.provider.destroy(); b.provider.destroy()
  if (got !== 'verify-supabase ok') { console.error('second client read back:', JSON.stringify(got)); process.exit(1) }
  console.log('synced: client B read what client A wrote')
  process.exit(0)
} catch (e) {
  console.error(String(e.message || e))
  process.exit(1)
}
