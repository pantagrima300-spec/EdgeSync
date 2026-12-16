import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// The phone layout lives in CSS, so these tests pin the rules that were measured in an emulated phone
// (docs/mobile.md): 44px touch targets, 16px inputs, always-visible card actions, swipeable lanes.
const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')

/** Body of the first `@media <query> { ... }` block (handles one level of nested braces). */
function mediaBlock(query: string): string {
  const start = css.indexOf(`@media ${query}`)
  expect(start, `@media ${query}`).toBeGreaterThanOrEqual(0)
  let i = css.indexOf('{', start)
  const from = i + 1
  for (let depth = 1; depth > 0; ) {
    i++
    if (css[i] === '{') depth++
    else if (css[i] === '}') depth--
  }
  return css.slice(from, i)
}

describe('phone layout', () => {
  it('the viewport covers the notch area so safe-area insets apply', () => {
    expect(html).toMatch(/<meta name="viewport"[^>]*viewport-fit=cover/)
    expect(mediaBlock('(max-width: 640px)')).toContain('env(safe-area-inset-')
  })

  it('columns become swipeable snapping lanes on narrow screens', () => {
    const m = mediaBlock('(max-width: 640px)')
    expect(m).toMatch(/\.columns\s*\{[^}]*scroll-snap-type:\s*x mandatory/)
    expect(m).toMatch(/\.columns\s*\{[^}]*grid-auto-columns:\s*\d+%/)
    expect(m).toMatch(/\.column\s*\{[^}]*scroll-snap-align:\s*start/)
  })

  it('touch devices get 44px targets, visible card actions and 16px inputs', () => {
    const m = mediaBlock('(pointer: coarse)')
    expect(m).toMatch(/\.card-actions\s*\{[^}]*opacity:\s*1/)
    expect(m).toMatch(/\.card-actions button\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/)
    expect(m).toMatch(/\.card-title\s*\{[^}]*min-height:\s*44px/)
    expect(m).toMatch(/\.add-form input\s*\{[^}]*min-height:\s*44px/)
    expect(m).toMatch(/\.theme-switch select\s*\{[^}]*font-size:\s*16px/)
    expect(m).toMatch(/\.notes textarea\s*\{?[^}]*font-size:\s*16px|\.notes textarea[^{]*\{[^}]*font-size:\s*16px/)
  })
})
