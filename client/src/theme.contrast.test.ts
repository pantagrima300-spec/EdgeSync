// Computes WCAG 2 contrast for every text/background pairing the stylesheet uses, in each theme, straight from
// index.css (so editing a colour there that breaks readability fails this test). Only plain #rrggbb variables are
// checked; colours built with color-mix() (glows, tints) are decoration on top of these and carry no text.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('./index.css', import.meta.url), 'utf8')

function vars(selector: RegExp): Record<string, string> {
  const m = selector.exec(css)
  if (!m) throw new Error(`no CSS block for ${selector}`)
  const out: Record<string, string> = {}
  for (const [, name, value] of m[1].matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[name] = value.toLowerCase()
  return out
}

const THEMES = {
  light: vars(/:root,\s*\[data-theme='light'\]\s*\{([^}]*)\}/),
  dark: vars(/\n\[data-theme='dark'\]\s*\{([^}]*)\}/),
  neon: vars(/\n\[data-theme='neon'\]\s*\{([^}]*)\}/),
}

const lin = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
function luminance(hex: string) {
  const n = parseInt(hex.slice(1), 16)
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
}
export function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

// [foreground, background, minimum ratio, why]
const TEXT = 4.5 // WCAG AA, normal text
const UI = 3 // WCAG AA, graphics and component boundaries
const PAIRS: Array<[string, string, number, string]> = [
  ['text', 'bg', TEXT, 'body text'],
  ['text', 'surface', TEXT, 'text on cards and panels'],
  ['text', 'surface-2', TEXT, 'text on columns and callouts'],
  ['muted', 'bg', TEXT, 'secondary text on the page'],
  ['muted', 'surface', TEXT, 'secondary text on cards (status pills, labels)'],
  ['muted', 'surface-2', TEXT, 'secondary text on columns and callouts'],
  ['on-accent', 'accent', TEXT, 'label on a filled primary button'],
  ['bad', 'bg', TEXT, 'error text on the page'],
  ['bad', 'surface', TEXT, 'error text and the error pill'],
  ['bad', 'surface-2', TEXT, 'error text on columns'],
  ['accent', 'surface', UI, 'focus ring and button outline on panels'],
  ['accent', 'bg', UI, 'focus ring on the page'],
  ['accent-2', 'bg', UI, 'decorative second edge colour (neon) stays visible'],
  ['ok', 'surface', UI, 'status dot'],
  ['warn', 'surface', UI, 'status dot'],
  ['bad', 'surface', UI, 'status dot'],
]

describe('theme contrast (WCAG AA)', () => {
  for (const [name, v] of Object.entries(THEMES)) {
    describe(name, () => {
      it('defines every colour the rules use', () => {
        for (const k of ['bg', 'surface', 'surface-2', 'text', 'muted', 'border', 'accent', 'accent-2', 'on-accent', 'ok', 'warn', 'bad']) {
          expect(v[k], `--${k}`).toMatch(/^#[0-9a-f]{6}$/)
        }
      })
      for (const [fg, bg, min, why] of PAIRS) {
        it(`${fg} on ${bg} is at least ${min}:1 (${why})`, () => {
          expect(contrast(v[fg], v[bg])).toBeGreaterThanOrEqual(min)
        })
      }
    })
  }

  it('the no-JavaScript dark fallback uses exactly the dark theme colours', () => {
    const m = /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{([^}]*)\}/.exec(css)
    expect(m).toBeTruthy()
    const fallback: Record<string, string> = {}
    for (const [, name, value] of m![1].matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) fallback[name] = value.toLowerCase()
    for (const [k, value] of Object.entries(fallback)) expect(THEMES.dark[k], `--${k}`).toBe(value)
    expect(Object.keys(fallback).sort()).toEqual(Object.keys(THEMES.dark).sort())
  })

  it('the contrast function is right on known values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5)
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 1) // the classic just-below-AA grey
  })
})
