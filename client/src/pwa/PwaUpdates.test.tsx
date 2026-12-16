// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PwaUpdates } from './PwaUpdates.tsx'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | null = null
let host: HTMLElement | null = null
afterEach(() => {
  vi.unstubAllEnvs()
  delete (window as any).__TAURI_INTERNALS__
  delete (window as any).Capacitor
  act(() => root?.unmount())
  host?.remove()
})
function mount(el: React.ReactElement) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(el))
}

describe('PwaUpdates', () => {
  it('registers nothing when disabled (development)', () => {
    const register = vi.fn(async () => {})
    mount(<PwaUpdates enabled={false} register={register} />)
    expect(register).not.toHaveBeenCalled()
    expect(host!.textContent).toBe('')
  })

  it('shows nothing until an update is ready, then a Reload button that applies it', async () => {
    const apply = vi.fn()
    let offer: (a: () => void) => void = () => {}
    const register = vi.fn(async (o: typeof offer) => void (offer = o))
    mount(<PwaUpdates enabled register={register} />)
    expect(host!.textContent).toBe('')
    act(() => offer(apply))
    expect(host!.textContent).toContain('new version')
    expect(apply).not.toHaveBeenCalled() // never applied without a click
    act(() => host!.querySelector('button')!.click())
    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('stays quiet when registration fails', async () => {
    const register = vi.fn(async () => { throw new Error('blocked') })
    mount(<PwaUpdates enabled register={register} />)
    await act(async () => {})
    expect(host!.textContent).toBe('')
  })

  describe('default enablement (no explicit "enabled")', () => {
    it('registers in a production browser build', () => {
      vi.stubEnv('PROD', true)
      const register = vi.fn(async () => {})
      mount(<PwaUpdates register={register} />)
      expect(register).toHaveBeenCalledTimes(1)
    })

    it('does not register inside the Tauri desktop shell, even in production', () => {
      vi.stubEnv('PROD', true)
      ;(window as any).__TAURI_INTERNALS__ = {}
      const register = vi.fn(async () => {})
      mount(<PwaUpdates register={register} />)
      expect(register).not.toHaveBeenCalled()
    })

    it('does not register inside the Android (Capacitor) shell, even in production', () => {
      vi.stubEnv('PROD', true)
      ;(window as any).Capacitor = { isNativePlatform: () => true }
      const register = vi.fn(async () => {})
      mount(<PwaUpdates register={register} />)
      expect(register).not.toHaveBeenCalled()
    })

    it('does not register in development', () => {
      vi.stubEnv('PROD', false)
      const register = vi.fn(async () => {})
      mount(<PwaUpdates register={register} />)
      expect(register).not.toHaveBeenCalled()
    })
  })
})
