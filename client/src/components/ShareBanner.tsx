import { useState } from 'react'
import type { PendingShare } from '../share/shareTarget.ts'

/** Shown inside a workspace when something was shared to EdgeSync. Nothing is written until "Add". */
export function ShareBanner({ share, canAdd, onAdd, onDismiss }: {
  share: PendingShare
  canAdd: boolean
  onAdd: (title: string) => string | null
  onDismiss: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  return (
    <section className="share-banner" aria-label="Shared to EdgeSync">
      <p className="share-banner-text">
        <strong>Shared to EdgeSync:</strong> <span className="share-banner-title">{share.title}</span>
        {share.shortened && <span className="muted"> (shortened to fit a task title)</span>}
      </p>
      {!canAdd && <p className="muted">This workspace is read-only, so it cannot be added here.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="share-banner-actions">
        {canAdd && (
          <button type="button" className="btn-primary" onClick={() => setError(onAdd(share.title))}>
            Add to To Do
          </button>
        )}
        <button type="button" className="btn-small" onClick={onDismiss}>Dismiss</button>
      </div>
    </section>
  )
}

/** On the workspace list: the share is waiting for a workspace to be opened. */
export function PendingShareHint({ share }: { share: PendingShare }) {
  return (
    <p className="callout" role="status">
      Shared to EdgeSync: “{share.title}”. Open a workspace to add it as a task.
    </p>
  )
}
