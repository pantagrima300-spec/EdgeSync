// Generates golden wire-format vectors from the REAL Yjs / y-protocols libraries, so the Go
// parser is checked against what actual clients send rather than against our own reading
// of the spec.
//
// Regenerate (from a scratch directory, never the repo):
//   mkdir gen && cd gen && npm init -y && npm i yjs y-protocols lib0
//   cp <repo>/server/internal/protocol/testdata/gen-vectors.mjs .
//   node gen-vectors.mjs > <repo>/server/internal/protocol/testdata/vectors.json
import * as Y from 'yjs'
import * as encoding from 'lib0/encoding'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'

const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1
const MESSAGE_QUERY_AWARENESS = 3
const hex = (u8) => Buffer.from(u8).toString('hex')
const vectors = []

function syncFrame(write) {
  const e = encoding.createEncoder()
  encoding.writeVarUint(e, MESSAGE_SYNC)
  write(e)
  return encoding.toUint8Array(e)
}

const empty = new Y.Doc()
const doc = new Y.Doc()
doc.getText('notes').insert(0, 'hello \u{1F600} world')
const task = new Y.Map()
doc.getMap('tasks').set('t1', task)
task.set('title', 'write tests')

// A large update so the length prefix needs more than one varint byte.
const big = new Y.Doc()
big.getText('notes').insert(0, 'x'.repeat(5000))

const add = (name, bytes, type, sync, payload) =>
  vectors.push({ name, frameHex: hex(bytes), type, sync, payloadHex: hex(payload) })

add('step1 of empty doc', syncFrame((e) => syncProtocol.writeSyncStep1(e, empty)), 0, 0, Y.encodeStateVector(empty))
add('step1 of populated doc', syncFrame((e) => syncProtocol.writeSyncStep1(e, doc)), 0, 0, Y.encodeStateVector(doc))
add(
  'step2 reply (full state)',
  syncFrame((e) => syncProtocol.writeSyncStep2(e, doc, Y.encodeStateVector(empty))),
  0, 1, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(empty)),
)
add('incremental update', syncFrame((e) => syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(doc))), 0, 2, Y.encodeStateAsUpdate(doc))
add('large update (multi-byte length)', syncFrame((e) => syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(big))), 0, 2, Y.encodeStateAsUpdate(big))

const awareness = new awarenessProtocol.Awareness(doc)
awareness.setLocalState({ user: { name: 'ada', color: '#5e6ad2' } })
const awarenessUpdate = awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID])
const ae = encoding.createEncoder()
encoding.writeVarUint(ae, MESSAGE_AWARENESS)
encoding.writeVarUint8Array(ae, awarenessUpdate)
add('awareness update', encoding.toUint8Array(ae), 1, null, awarenessUpdate)
awareness.destroy()

const qe = encoding.createEncoder()
encoding.writeVarUint(qe, MESSAGE_QUERY_AWARENESS)
add('query awareness', encoding.toUint8Array(qe), 3, null, new Uint8Array(0))

process.stdout.write(
  JSON.stringify(
    {
      emptyUpdateHex: hex(Y.encodeStateAsUpdate(empty)),
      emptyStateVectorHex: hex(Y.encodeStateVector(empty)),
      vectors,
    },
    null,
    2,
  ) + '\n',
)
