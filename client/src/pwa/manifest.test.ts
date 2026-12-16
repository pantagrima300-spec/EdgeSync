import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const pub = (p: string) => resolve(process.cwd(), 'public', p.replace(/^\//, ''))
const manifest = JSON.parse(readFileSync(pub('manifest.webmanifest'), 'utf8'))
const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')

function pngSize(file: string) {
  const b = readFileSync(file)
  expect(b.subarray(1, 4).toString()).toBe('PNG')
  return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`
}

describe('web app manifest', () => {
  it('has what browsers need to offer installation', () => {
    expect(manifest.name).toBeTruthy()
    expect(manifest.short_name).toBeTruthy()
    expect(manifest.display).toBe('standalone')
    expect(manifest.start_url).toBe('/')
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i)
  })

  it('declares 192 and 512 PNG icons plus a maskable one, and each file exists at the declared size', () => {
    const icons = manifest.icons as Array<{ src: string; sizes: string; type: string; purpose?: string }>
    expect(icons.some((i) => i.sizes === '192x192' && i.purpose === 'any')).toBe(true)
    expect(icons.some((i) => i.sizes === '512x512' && i.purpose === 'any')).toBe(true)
    expect(icons.some((i) => i.purpose === 'maskable')).toBe(true)
    for (const i of icons) {
      expect(existsSync(pub(i.src)), i.src).toBe(true)
      expect(pngSize(pub(i.src)), i.src).toBe(i.sizes)
    }
  })

  it('is linked from index.html along with the apple touch icon and a theme-color meta', () => {
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"')
    const apple = /rel="apple-touch-icon" href="([^"]+)"/.exec(html)?.[1]
    expect(apple && existsSync(pub(apple))).toBe(true)
    expect(pngSize(pub(apple!))).toBe('180x180')
    expect(html).toMatch(/<meta name="theme-color" content="#[0-9a-f]{6}"/i)
  })
})

describe('share target', () => {
  it('declares a GET share target that maps title, text and url', () => {
    const st = manifest.share_target
    expect(st.action).toBe('/share-target')
    expect(st.method).toBe('GET')
    expect(st.params).toEqual({ title: 'title', text: 'text', url: 'url' })
    expect(manifest.scope).toBe('/') // the action must be inside the manifest scope
  })
})
