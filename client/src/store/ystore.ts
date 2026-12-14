// A tiny adapter that turns "a Yjs type I can observe + a function that reads it" into
// the { subscribe, getSnapshot } pair React's useSyncExternalStore expects.
//
// useSyncExternalStore's contract, and why this file exists:
//   * getSnapshot() MUST return the identical value (===) when nothing changed, or React
//     loops forever. `new Array` / `.toString()` on every call would violate that for arrays.
//   * subscribe() must return a cleanup that removes exactly what it added.
//
// Strategy: cache the last value. While subscribed, an observer marks the cache dirty and
// notifies React; getSnapshot recomputes only when dirty. While NOT subscribed (React
// reads during render, before subscribing), no observer is watching, so we recompute and
// let `reconcile` hand back the previous reference if nothing meaningfully changed.
export interface YStore<T> {
  subscribe(listener: () => void): () => void
  getSnapshot(): T
}

export interface YStoreOptions<T> {
  /** Attach ONE observer to the Yjs type; return a function that detaches that same observer. */
  observe(onChange: () => void): () => void
  read(): T
  /** Return `prev` (same reference) if `next` is equivalent; may also reuse unchanged parts. */
  reconcile?(prev: T, next: T): T
}

export function createYStore<T>({ observe, read, reconcile }: YStoreOptions<T>): YStore<T> {
  const listeners = new Set<() => void>()
  let detach: (() => void) | undefined
  let cached: T
  let initialized = false
  let dirty = true

  const recompute = (): T => {
    const next = read()
    cached = initialized && reconcile ? reconcile(cached, next) : next
    initialized = true
    dirty = false
    return cached
  }

  const onChange = () => {
    dirty = true
    for (const listener of [...listeners]) listener()
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) {
        detach = observe(onChange)
        dirty = true // anything between render and subscribe must be re-read
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          detach?.()
          detach = undefined
          dirty = true
        }
      }
    },
    getSnapshot() {
      // Trust the cache only while an observer is guaranteed to invalidate it.
      return !dirty && detach ? cached : recompute()
    },
  }
}
