import { defineConfig } from 'vitest/config'

// Unit tests: plain functions and modules, no Electron window (that's tests/e2e/).
export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['json'],
      reportsDirectory: 'coverage/unit'
    }
  }
})
