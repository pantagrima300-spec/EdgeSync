import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createReplica, syncReplicas, type Replica } from '../test/helpers.ts'
import { watchMerges, type MergeSummary } from './mergeDigest.ts'
import type { SyncStatus } from './sync.ts'
import { addTask, moveTask, deleteTask, updateTitle, listTasks } from './tasks.ts'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())
const SETTLE = 3000
const settle = (ms = SETTLE) => vi.advanceTimersByTime(ms)

const REMOTE = { remote: true }
const DISK = { disk: true }
const isRemote = (o: unknown) => o === REMOTE

function fakeSync(initial: SyncStatus) {
  let status = initial
  const listeners = new Set<() => void>()
  return {
    getState: () => ({ status, peers: 0, sizeRatio: 0 }),
    subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
    set: (s: SyncStatus) => {
      status = s
      for (const l of [...listeners]) l()
    },
  }
}

function setup(initial: SyncStatus = 'synced') {
  const me = createReplica()
  const sync = fakeSync(initial)
  const out: MergeSummary[] = []
  const stop = watchMerges(me, sync, (s) => out.push(s), { isRemote, settleMs: SETTLE })
  return { me, sync, out, stop }
}

/** Another device's edits since `base`, delivered to `me` the way the websocket provider would. */
function deliver(from: Replica, to: Replica) {
  Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc, Y.encodeStateVector(to.doc)), REMOTE)
}

/** `me` and a second replica that both start from the same two tasks and note, then go separate ways. */
function twoDevices() {
  const s = setup('synced')
  const other = createReplica()
  const a = addTask(s.me.tasks, { title: 'Write report', column: 'todo' })
  const b = addTask(s.me.tasks, { title: 'Collect numbers', column: 'todo' })
  s.me.notes.insert(0, 'notes')
  syncReplicas(s.me, other)
  return { ...s, other, a, b }
}

describe('merge summary', () => {
  it('summarises what others did while you were away, and what you did, after reconnecting', () => {
    const { me, other, sync, out, a, b } = twoDevices()
    sync.set('disconnected')
    // you, offline
    moveTask(me.tasks, b, 'done')
    updateTitle(me.tasks, a, 'Write the report')
    // someone else, elsewhere
    addTask(other.tasks, { title: 'Review', column: 'todo' })
    addTask(other.tasks, { title: 'Ship', column: 'todo' })
    updateTitle(other.tasks, a, 'Report draft')
    other.notes.insert(0, 'hi ')
    sync.set('connecting')
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out).toHaveLength(1)
    const s = out[0]!
    expect(s.remote).toEqual({ added: 2, removed: 0, moved: 0, renamed: 1, notes: true })
    expect(s.remoteTotal).toBe(4)
    expect(s.mine).toBe(2)
    expect(s.both).toHaveLength(1)
    expect(s.both[0]!.detail).toMatch(/Renamed on both sides/)
    const nowTitle = listTasks(me.tasks).find((t) => t.id === a)!.title
    expect(s.both[0]!.detail).toContain(nowTitle) // reports the value that actually won
  })

  it('reports a task moved on both sides with the column that won', () => {
    const { me, other, sync, out, a } = twoDevices()
    sync.set('disconnected')
    moveTask(me.tasks, a, 'in-progress')
    moveTask(other.tasks, a, 'done')
    deliver(other, me)
    sync.set('synced')
    settle()
    const win = listTasks(me.tasks).find((t) => t.id === a)!.column
    const label = win === 'done' ? 'Done' : 'In Progress'
    expect(out[0]!.both[0]!.detail).toBe(`Moved on both sides. Everyone now sees it in ${label}.`)
    expect(out[0]!.remote.moved).toBe(1)
  })

  it('says notes edits on both sides are both kept', () => {
    const { me, other, sync, out } = twoDevices()
    sync.set('disconnected')
    me.notes.insert(me.notes.length, ' mine')
    other.notes.insert(0, 'theirs ')
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out[0]!.both).toEqual([{ label: 'Notes', detail: expect.stringMatching(/Both edits are kept/) }])
    expect(me.notes.toString()).toContain('theirs')
    expect(me.notes.toString()).toContain('mine')
  })

  it('reports a task someone else removed while you edited it', () => {
    const { me, other, sync, out, b } = twoDevices()
    sync.set('disconnected')
    updateTitle(me.tasks, b, 'Collected')
    deleteTask(other.tasks, b)
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out[0]!.both).toEqual([{ label: 'Collected', detail: 'Someone removed it while you edited it. It stays removed.' }])
  })

  it('known limit: a task YOU removed that someone else edited is not reported (Yjs emits no event for edits to a deleted task)', () => {
    const { me, other, sync, out, a } = twoDevices()
    sync.set('disconnected')
    deleteTask(me.tasks, a)
    updateTitle(other.tasks, a, 'Edited elsewhere')
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out[0]!.both).toEqual([])
    expect(out[0]!.mine).toBe(1) // your removal is still reported as yours
  })

  it('also reports a task someone else removed after you moved it', () => {
    const { me, other, sync, out, a } = twoDevices()
    sync.set('disconnected')
    moveTask(me.tasks, a, 'done')
    deleteTask(other.tasks, a)
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out[0]!.both).toEqual([{ label: 'Write report', detail: 'Someone removed it while you edited it. It stays removed.' }])
  })

  it('does not record live edits made while synced into the next reconnect', () => {
    const { me, other, sync, out, a } = twoDevices()
    updateTitle(me.tasks, a, 'live local edit') // synced: not part of any window
    other.notes.insert(0, 'live ')
    deliver(other, me) // synced: a live remote edit
    sync.set('disconnected')
    sync.set('synced')
    settle()
    expect(out).toEqual([])
  })

  it('counts moved, renamed and removed by others separately', () => {
    const { me, other, sync, out, a, b } = twoDevices()
    sync.set('disconnected')
    moveTask(other.tasks, a, 'done')
    updateTitle(other.tasks, b, 'Numbers!')
    deleteTask(other.tasks, b)
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out[0]!.remote).toMatchObject({ moved: 1, removed: 1, added: 0 })
    expect(out[0]!.both).toEqual([])
    expect(out[0]!.mine).toBe(0)
  })

  it('is silent for live edits that arrive while already synced', () => {
    const { me, other, out } = twoDevices()
    addTask(other.tasks, { title: 'Live', column: 'todo' })
    deliver(other, me)
    expect(out).toEqual([])
  })

  it('is silent after a reconnect where nothing changed on either side', () => {
    const { sync, out } = twoDevices()
    sync.set('disconnected')
    sync.set('connecting')
    sync.set('synced')
    settle()
    expect(out).toEqual([])
  })

  it('on a device that had nothing, the workspace simply loading is not a "merge"', () => {
    const { me, sync, out } = setup('connecting')
    const other = createReplica()
    for (const t of ['one', 'two', 'three']) addTask(other.tasks, { title: t, column: 'todo' })
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out).toEqual([])
  })

  it('but the same arrival on a device with existing work IS reported', () => {
    const { me, sync, out } = setup('connecting')
    addTask(me.tasks, { title: 'mine', column: 'todo' })
    const other = createReplica()
    addTask(other.tasks, { title: 'theirs', column: 'todo' })
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out).toHaveLength(1)
    expect(out[0]!.remote.added).toBe(1)
  })

  it('reports only your own offline edits when nobody else changed anything', () => {
    const { me, sync, out, a } = twoDevices()
    sync.set('disconnected')
    updateTitle(me.tasks, a, 'Changed offline')
    sync.set('synced')
    settle()
    expect(out).toHaveLength(1)
    expect(out[0]!).toMatchObject({ mine: 1, remoteTotal: 0, both: [] })
  })

  it('ignores changes loaded from this device\'s own storage', () => {
    const { me, sync, out } = setup('connecting')
    const stored = createReplica()
    addTask(stored.tasks, { title: 'from disk', column: 'todo' })
    Y.applyUpdate(me.doc, Y.encodeStateAsUpdate(stored.doc), DISK) // not local, not the provider
    sync.set('synced')
    settle()
    expect(out).toEqual([])
  })

  it('counts others\' changes that arrive just AFTER synced (the other device reconnecting a moment later)', () => {
    const { me, other, sync, out, a } = twoDevices()
    sync.set('disconnected')
    updateTitle(me.tasks, a, 'Mine')
    sync.set('synced') // nothing from the relay yet
    settle(1000)
    addTask(other.tasks, { title: 'Late arrival', column: 'todo' })
    updateTitle(other.tasks, a, 'Theirs')
    deliver(other, me) // the other device's offline edits, as ordinary updates
    expect(out).toEqual([]) // still settling: one summary at the end, not before
    settle(2000)
    expect(out).toHaveLength(1)
    expect(out[0]!.remote).toMatchObject({ added: 1, renamed: 1 })
    expect(out[0]!.both).toHaveLength(1)
  })

  it('does not count others\' changes that arrive after the settling period', () => {
    const { me, other, sync, out } = twoDevices()
    sync.set('disconnected')
    sync.set('synced')
    settle()
    addTask(other.tasks, { title: 'Much later', column: 'todo' })
    deliver(other, me)
    settle(60_000)
    expect(out).toEqual([])
  })

  it('edits you make while settling are live edits, not offline ones', () => {
    const { me, sync, out, a } = twoDevices()
    sync.set('disconnected')
    sync.set('synced')
    settle(1000)
    updateTitle(me.tasks, a, 'typed after reconnecting')
    settle(2000)
    expect(out).toEqual([])
  })

  it('dropping again while settling continues the same merge instead of reporting twice', () => {
    const { me, other, sync, out } = twoDevices()
    sync.set('disconnected')
    sync.set('synced')
    settle(1000)
    sync.set('disconnected')
    settle(10_000) // no summary while away
    expect(out).toEqual([])
    addTask(other.tasks, { title: 'x', column: 'todo' })
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out).toHaveLength(1)
    expect(out[0]!.remote.added).toBe(1)
  })

  it('a pending summary is cancelled when the watcher is disposed', () => {
    const { me, other, sync, out, stop } = twoDevices()
    sync.set('disconnected')
    addTask(other.tasks, { title: 'x', column: 'todo' })
    deliver(other, me)
    sync.set('synced')
    stop()
    settle(10_000)
    expect(out).toEqual([])
  })

  it('starts a fresh window for each reconnect (no double counting)', () => {
    const { me, other, sync, out } = twoDevices()
    sync.set('disconnected')
    addTask(other.tasks, { title: 'First', column: 'todo' })
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out).toHaveLength(1)
    sync.set('disconnected')
    addTask(other.tasks, { title: 'Second', column: 'todo' })
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out).toHaveLength(2)
    expect(out[1]!.remote.added).toBe(1)
  })

  it('never summarises when sync is disabled (local-only)', () => {
    const { me, sync, out } = setup('disabled')
    addTask(me.tasks, { title: 'local', column: 'todo' })
    sync.set('disabled')
    expect(out).toEqual([])
  })

  it('detaches its Yjs observers when disposed', () => {
    const { me, stop } = setup('synced')
    const tasksSpy = vi.spyOn(me.tasks, 'unobserveDeep')
    const notesSpy = vi.spyOn(me.notes, 'unobserve')
    stop()
    expect(tasksSpy).toHaveBeenCalledTimes(1)
    expect(notesSpy).toHaveBeenCalledTimes(1)
  })

  it('closes an open window when sync is switched off, so a later synced does not report old edits', () => {
    const { me, sync, out, a } = twoDevices()
    sync.set('disconnected')
    updateTitle(me.tasks, a, 'edited while away')
    sync.set('disabled')
    sync.set('synced')
    settle()
    expect(out).toEqual([])
  })

  it('a repeated "synced" notification (e.g. a peer joining) does not open a window, so live edits stay silent', () => {
    const { me, other, sync, out } = twoDevices()
    sync.set('synced') // already synced: listeners fire again for peer-count changes
    addTask(other.tasks, { title: 'live edit', column: 'todo' })
    deliver(other, me)
    settle(10_000)
    expect(out).toEqual([])
  })

  it('stops watching when disposed', () => {
    const { me, other, sync, out, stop } = twoDevices()
    stop()
    sync.set('disconnected')
    addTask(other.tasks, { title: 'x', column: 'todo' })
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out).toEqual([])
  })

  it('remembers the title of a task that was removed, for the label', () => {
    const { me, other, sync, out, a } = twoDevices()
    sync.set('disconnected')
    updateTitle(me.tasks, a, 'Mine')
    deleteTask(other.tasks, a)
    deliver(other, me)
    sync.set('synced')
    settle()
    expect(out[0]!.both[0]!.label).toBe('Mine')
  })
})

describe('default remote detection', () => {
  it('treats updates applied with a WebsocketProvider origin as remote, and anything else as not', () => {
    const me = createReplica()
    const sync = fakeSync('connecting')
    const out: MergeSummary[] = []
    watchMerges(me, sync, (s) => out.push(s)) // default classifier and default settle time
    addTask(me.tasks, { title: 'existing', column: 'todo' })
    const provider = new WebsocketProvider('ws://127.0.0.1:1/ws', 'room', new Y.Doc(), { connect: false })
    try {
      const fromNet = createReplica()
      addTask(fromNet.tasks, { title: 'from the network', column: 'todo' })
      const fromElsewhere = createReplica()
      addTask(fromElsewhere.tasks, { title: 'from a plain origin', column: 'todo' })
      Y.applyUpdate(me.doc, Y.encodeStateAsUpdate(fromElsewhere.doc), { not: 'a provider' })
      Y.applyUpdate(me.doc, Y.encodeStateAsUpdate(fromNet.doc), provider)
      sync.set('synced')
      settle(2900)
      expect(out).toEqual([]) // the default settling period is 3 s, not less
      settle(100)
      expect(out).toHaveLength(1)
      expect(out[0]!.remote.added).toBe(1)
    } finally {
      provider.destroy()
    }
  })
})
