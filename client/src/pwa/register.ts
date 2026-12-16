// Registers the service worker and reports when a newer version is waiting. The page decides when to apply it.
export type ApplyUpdate = () => void

interface SwContainer {
  controller: unknown
  register(url: string): Promise<ServiceWorkerRegistration>
  addEventListener(type: 'controllerchange', listener: () => void): void
}

export async function registerServiceWorker(
  onUpdateReady: (apply: ApplyUpdate) => void,
  container: SwContainer | undefined = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker,
  reload: () => void = () => location.reload(),
): Promise<void> {
  if (!container) return
  // A worker taking control on the very first visit is not an update; only reload when we replaced a previous one.
  const hadController = !!container.controller
  let reloading = false
  container.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return
    reloading = true
    reload()
  })

  const reg = await container.register('/sw.js')
  const offer = (worker: ServiceWorker | null) => {
    if (!worker || !container.controller) return
    onUpdateReady(() => worker.postMessage({ type: 'SKIP_WAITING' }))
  }
  offer(reg.waiting)
  reg.addEventListener('updatefound', () => {
    const installing = reg.installing
    installing?.addEventListener('statechange', () => {
      if (installing.state === 'installed') offer(installing)
    })
  })
}
