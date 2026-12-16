import { useEffect, useState } from 'react'
import { isDesktopApp } from './env.ts'
import { registerServiceWorker, type ApplyUpdate } from './register.ts'

/** Registers the service worker (production only) and shows a banner when a new version is ready. */
export function PwaUpdates({
  enabled = import.meta.env.PROD && !isDesktopApp(),
  register = registerServiceWorker,
}: {
  enabled?: boolean
  register?: (onUpdateReady: (apply: ApplyUpdate) => void) => Promise<void>
}) {
  const [apply, setApply] = useState<ApplyUpdate | null>(null)
  useEffect(() => {
    if (!enabled) return
    register((fn) => setApply(() => fn)).catch(() => {
      // No service worker (unsupported browser, blocked, or plain HTTP): the app works as before, just not offline-installable.
    })
  }, [enabled, register])

  if (!apply) return null
  return (
    <div className="update-banner" role="status">
      <span>A new version of EdgeSync is ready.</span>
      <button type="button" className="btn-small" onClick={apply}>
        Reload
      </button>
    </div>
  )
}
