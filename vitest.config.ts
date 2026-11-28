import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'test/fixtures/**'],
    // E2E-Tests bauen echte Nuxt-Apps (je Fixture 20–60 s)
    testTimeout: 30_000,
    hookTimeout: 240_000,
  },
})
