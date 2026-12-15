import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@renderer': resolve(__dirname, 'src/renderer/src'),
      '@shared': resolve(__dirname, 'src/shared'),
    },
  },
  test: {
    environment: 'node',
    testTimeout: 15000,
    include: ['src/**/*.test.ts'],
    exclude: ['node_modules', 'out', 'dist', 'e2e', '.e2e-tmp'],
  },
})
