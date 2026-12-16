import { describe, expect, it, vi } from 'vitest'
import { registerServiceWorker } from './register.ts'

type L = () => void
function fake(opts: { controller?: boolean; waiting?: boolean } = {}) {
  const cc: L[] = []
  const regL: Record<string, L> = {}
  const worker = { postMessage: vi.fn(), state: 'installing', listeners: {} as Record<string, L>, addEventListener(t: string, f: L) { this.listeners[t] = f } }
  const reg: any = { waiting: opts.waiting ? worker : null, installing: null, addEventListener: (t: string, f: L) => (regL[t] = f) }
  const container = { controller: opts.controller ? {} : null, register: vi.fn(async () => reg), addEventListener: (_: string, f: L) => cc.push(f) }
  return { container, reg, worker, cc, regL }
}

describe('registerServiceWorker', () => {
  it('does nothing when service workers are unsupported', async () => {
    await expect(registerServiceWorker(vi.fn(), undefined)).resolves.toBeUndefined()
  })

  it('registers /sw.js', async () => {
    const f = fake()
    await registerServiceWorker(vi.fn(), f.container)
    expect(f.container.register).toHaveBeenCalledWith('/sw.js')
  })

  it('offers an update when a worker is already waiting under a controlled page, and applying it sends SKIP_WAITING', async () => {
    const f = fake({ controller: true, waiting: true })
    const offer = vi.fn()
    await registerServiceWorker(offer, f.container)
    expect(offer).toHaveBeenCalledTimes(1)
    expect(f.worker.postMessage).not.toHaveBeenCalled()
    offer.mock.calls[0]![0]()
    expect(f.worker.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
  })

  it('offers an update when a new worker finishes installing', async () => {
    const f = fake({ controller: true })
    const offer = vi.fn()
    await registerServiceWorker(offer, f.container)
    expect(offer).not.toHaveBeenCalled()
    f.reg.installing = f.worker
    f.regL.updatefound!()
    f.worker.state = 'installing'
    f.worker.listeners.statechange!()
    expect(offer).not.toHaveBeenCalled()
    f.worker.state = 'installed'
    f.worker.listeners.statechange!()
    expect(offer).toHaveBeenCalledTimes(1)
  })

  it('does not call the first install an update (no controller yet)', async () => {
    const f = fake({ controller: false })
    const offer = vi.fn()
    await registerServiceWorker(offer, f.container)
    f.reg.installing = f.worker
    f.regL.updatefound!()
    f.worker.state = 'installed'
    f.worker.listeners.statechange!()
    expect(offer).not.toHaveBeenCalled()
  })

  it('reloads once when a new worker takes over a controlled page, never on the first visit', async () => {
    const upgrade = fake({ controller: true })
    const reload = vi.fn()
    await registerServiceWorker(vi.fn(), upgrade.container, reload)
    upgrade.cc[0]!()
    upgrade.cc[0]!()
    expect(reload).toHaveBeenCalledTimes(1)

    const first = fake({ controller: false })
    const reload2 = vi.fn()
    await registerServiceWorker(vi.fn(), first.container, reload2)
    first.cc[0]!() // clients.claim() on first install
    expect(reload2).not.toHaveBeenCalled()
  })
})
