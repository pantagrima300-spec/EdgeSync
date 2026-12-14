import { useMemo, useSyncExternalStore } from 'react'
import type * as Y from 'yjs'
import { createYStore, type YStore } from './ystore.ts'

const noopSubscribe = () => () => {}

/**
 * The current string value of a Y.Text, re-rendering only when the text changes.
 *
 * Strings compare by value, so useSyncExternalStore already bails out when a transaction
 * fires but the text is unchanged. No `reconcile` is needed. Local edits made through the
 * textarea also flow back through here: the UI renders what the CRDT says, so the
 * document is the single source of truth.
 */
export function useYText(ytext: Y.Text | null): string {
  const store = useMemo<YStore<string>>(() => {
    if (!ytext) return { subscribe: noopSubscribe, getSnapshot: () => '' }
    return createYStore<string>({
      observe(onChange) {
        const handler = () => onChange()
        ytext.observe(handler)
        return () => ytext.unobserve(handler)
      },
      read: () => ytext.toString(),
    })
  }, [ytext])

  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}
