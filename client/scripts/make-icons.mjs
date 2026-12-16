// Generates the PWA icons (public/icons/*.png) and public/favicon.svg: the EdgeSync mark, a gradient square with
// three bars (a board and notes). No image library: it rasterises with 4x4 supersampling and writes PNG by hand.
//   node scripts/make-icons.mjs
import { writeFileSync } from 'node:fs'
import { crc32, deflateSync } from 'node:zlib'

const A = [0x4a, 0x56, 0xd0] // --accent (light theme)
const B = [0x8a, 0x3f, 0xd1] // --accent-2 (light theme)

/** Coverage of a rounded rectangle (x0,y0,x1,y1,r) at a point, 0 or 1 (the caller supersamples). */
function inRoundRect(px, py, x0, y0, x1, y1, r) {
  if (px < x0 || px > x1 || py < y0 || py > y1) return false
  const cx = px < x0 + r ? x0 + r : px > x1 - r ? x1 - r : px
  const cy = py < y0 + r ? y0 + r : py > y1 - r ? y1 - r : py
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r
}

/** kind: 'any' (rounded square, transparent corners) or 'maskable' (full bleed; the glyph stays in the safe zone). */
function render(size, kind) {
  const S = size
  const glyphScale = kind === 'maskable' ? 0.78 : 1 // maskable icons are cropped to a circle: keep the mark well inside
  const bars = [0.46, 0.36, 0.26].map((w) => w * glyphScale)
  const barH = 0.075 * glyphScale
  const gap = 0.07 * glyphScale
  const totalH = 3 * barH + 2 * gap
  const left = 0.5 - bars[0] / 2
  const top = 0.5 - totalH / 2
  const px = Buffer.alloc(S * S * 4)
  const N = 4
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let sy = 0; sy < N; sy++) {
        for (let sx = 0; sx < N; sx++) {
          const u = (x + (sx + 0.5) / N) / S
          const v = (y + (sy + 0.5) / N) / S
          const inBg = kind === 'maskable' || inRoundRect(u, v, 0, 0, 1, 1, 0.22)
          if (!inBg) continue
          const t = (u + v) / 2 // diagonal gradient
          let c = [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t]
          for (let i = 0; i < 3; i++) {
            const y0 = top + i * (barH + gap)
            if (inRoundRect(u, v, left, y0, left + bars[i], y0 + barH, barH / 2)) c = [255, 255, 255]
          }
          r += c[0]; g += c[1]; b += c[2]; a += 255
        }
      }
      const n = N * N
      const covered = a / 255
      const o = (y * S + x) * 4
      if (covered > 0) {
        px[o] = Math.round(r / covered); px[o + 1] = Math.round(g / covered); px[o + 2] = Math.round(b / covered)
        px[o + 3] = Math.round((covered / n) * 255)
      }
    }
  }
  return px
}

function png(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0 // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0)
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6 // 8-bit RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}

const out = [
  ['public/icons/icon-192.png', 192, 'any'],
  ['public/icons/icon-512.png', 512, 'any'],
  ['public/icons/icon-maskable-512.png', 512, 'maskable'],
  ['public/icons/apple-touch-icon-180.png', 180, 'maskable'], // iOS rounds the corners itself and dislikes transparency
]
for (const [file, size, kind] of out) {
  writeFileSync(file, png(size, render(size, kind)))
  console.log('wrote', file)
}

const hex = (c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('')
writeFileSync('public/favicon.svg', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${hex(A)}"/><stop offset="1" stop-color="${hex(B)}"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><rect x="17" y="19" width="30" height="5" rx="2.5" fill="#fff"/><rect x="17" y="29.5" width="23" height="5" rx="2.5" fill="#fff"/><rect x="17" y="40" width="16" height="5" rx="2.5" fill="#fff"/></svg>\n`)
console.log('wrote public/favicon.svg')
