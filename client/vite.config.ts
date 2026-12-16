import react from '@vitejs/plugin-react'
import { configDefaults, defineConfig } from 'vitest/config'
import { pwaServiceWorker } from './pwa-plugin.ts'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), pwaServiceWorker()],
  test: {
    // CRDT/persistence tests run in plain Node with fake-indexeddb; component tests
    // opt in to jsdom per file with `// @vitest-environment jsdom`.
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    // e2e needs the Go toolchain; run it with `npm run test:e2e`.
    exclude: [...configDefaults.exclude, 'src/e2e/**'],
  },
})
