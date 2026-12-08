import { defineConfig } from '@playwright/test'

// End-to-end tests: the real Electron app against a fake Anthropic API
// (tests/e2e/fakeAnthropic.ts). On Linux without a display, run under `xvfb-run -a`.
export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '*.spec.ts',
  globalSetup: './tests/e2e/globalSetup.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // Each test starts its own app with its own data folder and fake API, so tests can run
  // side by side; a few at a time keeps timing-sensitive UI steady on small machines.
  fullyParallel: true,
  workers: process.env['CI'] ? 2 : 3,
  retries: 0,
  reporter: [['list']],
  use: { trace: 'off' }
})
