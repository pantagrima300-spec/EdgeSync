import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { acquireWorkspace, DESTROY_GRACE_MS, destroyAllWorkspaces, releaseWorkspace } from './registry.ts'
import { tick } from '../test/helpers.ts'

afterEach(() => destroyAllWorkspaces())

describe('workspace registry', () => {
  it('shares one handle between acquirers', () => {
    const a = acquireWorkspace('reg-shared')
    const b = acquireWorkspace('reg-shared')
    expect(a).toBe(b)
  })

  it('survives a StrictMode-style release + reacquire in the same tick', async () => {
    const first = acquireWorkspace('reg-strict')
    releaseWorkspace('reg-strict')
    const second = acquireWorkspace('reg-strict')
    expect(second).toBe(first)
    await tick(DESTROY_GRACE_MS + 50)
    // still alive: not destroyed, hydration can complete
    await second.whenHydrated
    expect(second.getStorageState().status).toBe('saved')
  })

  it('destroys after the grace period and builds a fresh doc on next acquire', async () => {
    const first = acquireWorkspace('reg-fresh')
    await first.whenHydrated
    releaseWorkspace('reg-fresh')
    await tick(DESTROY_GRACE_MS + 50)
    const second = acquireWorkspace('reg-fresh')
    expect(second).not.toBe(first)
  })

  it('keeps the doc alive while any holder remains', async () => {
    const a = acquireWorkspace('reg-multi')
    acquireWorkspace('reg-multi')
    releaseWorkspace('reg-multi')
    await tick(DESTROY_GRACE_MS + 50)
    expect(acquireWorkspace('reg-multi')).toBe(a)
  })
})
