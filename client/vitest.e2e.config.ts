import { defineConfig } from 'vitest/config'

// End-to-end tests: real Go relay binary + real y-websocket clients. Needs Go on PATH.
// Run with `npm run test:e2e`; `npm test` never includes these.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/e2e/**/*.e2e.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 90_000, // first `go build` can be slow
    fileParallelism: false,
  },
})
