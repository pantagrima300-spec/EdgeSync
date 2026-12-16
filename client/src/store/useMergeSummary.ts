import { useEffect, useState } from 'react'
import type { WorkspaceDoc } from '../crdt/doc.ts'
import { watchMerges, type MergeSummary } from '../crdt/mergeDigest.ts'
import { getSync } from '../crdt/registry.ts'

/** The latest reconnect-merge summary for this workspace, and a way to dismiss it. Nothing for local-only workspaces. */
export function useMergeSummary(workspaceId: string, handle: WorkspaceDoc | null): readonly [MergeSummary | null, () => void] {
  const [summary, setSummary] = useState<MergeSummary | null>(null)
  useEffect(() => {
    if (!handle) return
    const sync = getSync(workspaceId)
    if (!sync) return
    return watchMerges(handle, sync, setSummary)
  }, [workspaceId, handle])
  return [summary, () => setSummary(null)] as const
}
