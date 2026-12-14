import { useMemo, useSyncExternalStore } from 'react'
import type * as Y from 'yjs'
import { createYStore, type YStore } from './ystore.ts'

const noopSubscribe = () => () => {}

/**
 * Subscribe a component to a Y.Map and everything nested inside it.
 *
 * `observeDeep` (not `observe`) is deliberate: each task is a nested Y.Map, and editing
 * a task's title fires on the CHILD map. Plain `observe` on the parent only reports keys
 * added or removed, so title edits and moves would never re-render.
 *
 * @param project   turns the map into the value the component needs. Must be STABLE
 *                  (module-level function or useCallback), or the store is rebuilt each render.
 * @param empty     value returned while `ymap` is null (e.g. before the doc is acquired).
 *                  Must be a stable constant.
 * @param reconcile optional: return `prev` when `next` is equivalent, so unchanged
 *                  references survive and React.memo children skip re-rendering.
 */
export function useYMap<V, T>(
  ymap: Y.Map<V> | null,
  project: (map: Y.Map<V>) => T,
  empty: T,
  reconcile?: (prev: T, next: T) => T,
): T {
  const store = useMemo<YStore<T>>(() => {
    if (!ymap) return { subscribe: noopSubscribe, getSnapshot: () => empty }
    return createYStore<T>({
      observe(onChange) {
        // One named handler so unobserveDeep removes exactly this registration.
        const handler = () => onChange()
        ymap.observeDeep(handler)
        return () => ymap.unobserveDeep(handler)
      },
      read: () => project(ymap),
      reconcile,
    })
  }, [ymap, project, empty, reconcile])

  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}
