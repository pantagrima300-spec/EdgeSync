import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { renderServiceWorker, shellFiles } from './src/pwa/render-sw.ts'

function listFiles(dir: string, base = ''): string[] {
  return readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(dir, join(base, e.name)) : [join(base, e.name)],
  )
}

/** After a production build, writes dist/sw.js from src/pwa/sw.template.js with this build's file list and id. */
export function pwaServiceWorker(): Plugin {
  let outDir = 'dist'
  return {
    name: 'edgesync-pwa-sw',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      outDir = config.build.outDir
    },
    closeBundle() {
      const files = shellFiles(listFiles(outDir))
      const hash = createHash('sha256')
      for (const f of files) hash.update(f).update(readFileSync(join(outDir, f)))
      const template = readFileSync(join(import.meta.dirname, 'src/pwa/sw.template.js'), 'utf8')
      writeFileSync(join(outDir, 'sw.js'), renderServiceWorker(template, hash.digest('hex').slice(0, 12), files))
    },
  }
}
