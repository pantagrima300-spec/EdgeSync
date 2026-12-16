import type { MergeSummary } from '../crdt/mergeDigest.ts'

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`

function remoteParts(r: MergeSummary['remote']): string[] {
  const parts: string[] = []
  if (r.added) parts.push(`${r.added} added`)
  if (r.moved) parts.push(`${r.moved} moved`)
  if (r.renamed) parts.push(`${r.renamed} renamed`)
  if (r.removed) parts.push(`${r.removed} removed`)
  if (r.notes) parts.push('notes edited')
  return parts
}

/** Shown after a reconnect when there is something to say about the merge. Plain text only. */
export function MergeSummaryBanner({ summary, onDismiss }: { summary: MergeSummary; onDismiss: () => void }) {
  const hasOverwrite = summary.both.some((b) => /overwritten/.test(b.detail))
  return (
    <section className="merge-summary" aria-label="Merged after reconnecting" role="status">
      <h2>Merged after reconnecting</h2>
      <ul className="merge-lines">
        {summary.remoteTotal > 0 && (
          <li>
            <strong>{plural(summary.remoteTotal, 'change')} from others:</strong> {remoteParts(summary.remote).join(', ')}.
          </li>
        )}
        {summary.mine > 0 && (
          <li>
            <strong>Your {plural(summary.mine, 'offline change')}</strong> {summary.mine === 1 ? 'was' : 'were'} sent.
          </li>
        )}
        {summary.both.length === 0 ? (
          <li className="muted">Nothing was changed on both sides, so nothing was overwritten.</li>
        ) : (
          <li>
            <strong>Changed on both sides ({summary.both.length}):</strong>
            <ul className="merge-both">
              {summary.both.map((b, i) => (
                <li key={i}>
                  <span className="merge-label">{b.label}</span>: {b.detail}
                </li>
              ))}
            </ul>
            {hasOverwrite && <span className="muted">When two people change the same field, one value wins on every device and the other is overwritten.</span>}
          </li>
        )}
      </ul>
      <div className="share-banner-actions">
        <button type="button" className="btn-small" onClick={onDismiss}>Dismiss</button>
      </div>
    </section>
  )
}
