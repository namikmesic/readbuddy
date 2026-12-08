// Playwright fixtures for driving the real app: Electron with the built `out/`, a fresh
// user-data folder per test, and the fake Anthropic API.
//
// Coverage (READBUDDY_COVERAGE=1): the main process writes V8 coverage on exit through
// NODE_V8_COVERAGE; the page's coverage is collected through Chromium's profiler. The page
// is reloaded once coverage is on, so start-up code is measured too, and the book is then
// opened the way macOS "Open With" does it (`open-file`), because a command-line book is
// only handed to the first page load. scripts/coverage.mjs turns all of it into one report.

import { test as base, expect, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { FakeAnthropic } from './fakeAnthropic'

export { expect }

const ROOT = resolve(__dirname, '../..')
export const FIXTURES = join(ROOT, 'tests/fixtures')
export const BOOK = join(FIXTURES, 'csapp-like.pdf')
const COVERAGE = process.env['READBUDDY_COVERAGE'] === '1'
const RAW_COVERAGE_DIR = join(ROOT, 'coverage/.v8')

// In Node, the electron package exports the path of its binary.
const electronBinary = createRequire(__filename)('electron') as string

interface LaunchOptions {
  /** A PDF to open, or null for the start screen. Default: the test book. */
  book?: string | null
  /** API key in the environment. Default: a dummy key; null for none. */
  apiKey?: string | null
  /** Extra environment variables (e.g. READBUDDY_COMPACT_AT). */
  env?: Record<string, string>
  /** Window size. Default 1400×900. */
  size?: { width: number; height: number }
}

interface Launched {
  app: ElectronApplication
  win: Page
  /** Page errors seen so far (uncaught exceptions in the UI). */
  errors: string[]
  /** Quit the app (and save the page's coverage). */
  close(): Promise<void>
}

interface Fixtures {
  fake: FakeAnthropic
  /** The fake API's base URL. */
  apiUrl: string
  /** The user-data folder: the same for every launch in one test, so restarts keep data. */
  userData: string
  launch(options?: LaunchOptions): Promise<Launched>
}

/** The app's environment: the fake API, a key (or none), coverage collection. */
function appEnv(apiUrl: string, o: LaunchOptions): Record<string, string> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ANTHROPIC_BASE_URL: apiUrl, ...o.env }
  delete env['ANTHROPIC_API_KEY']
  if (o.apiKey !== null) env['ANTHROPIC_API_KEY'] = o.apiKey ?? 'sk-ant-test'
  if (COVERAGE) env['NODE_V8_COVERAGE'] = RAW_COVERAGE_DIR
  return env
}

/** The page's coverage, saved in the same shape as NODE_V8_COVERAGE files, so one
 *  converter handles both. */
async function saveRendererCoverage(win: Page): Promise<void> {
  const result = await win.coverage.stopJSCoverage().catch(() => [])
  mkdirSync(RAW_COVERAGE_DIR, { recursive: true })
  writeFileSync(join(RAW_COVERAGE_DIR, `renderer-${randomUUID()}.json`), JSON.stringify({ result }))
}

async function start(userData: string, apiUrl: string, o: LaunchOptions): Promise<Launched> {
  // Containers run tests as root, where Chromium refuses to start with its sandbox.
  const args = process.getuid?.() === 0 ? ['--no-sandbox'] : []
  const app = await _electron.launch({ executablePath: electronBinary, args: [...args, `--user-data-dir=${userData}`, ROOT], cwd: ROOT, env: appEnv(apiUrl, o) })
  const win = await app.firstWindow()
  const errors: string[] = []
  win.on('pageerror', (e) => errors.push(e.message))
  await win.setViewportSize(o.size ?? { width: 1400, height: 900 })
  if (COVERAGE) {
    // Coverage starts after the first load, so reload to cover startup too.
    await win.coverage.startJSCoverage({ resetOnNavigation: false })
    await win.reload()
  }
  await win.waitForSelector('#viewerContainer', { state: 'attached' })
  const book = o.book === undefined ? BOOK : o.book
  if (book) {
    await app.evaluate(({ app }, path) => void app.emit('open-file', { preventDefault() {} }, path), book)
    await win.waitForSelector('.textLayer span')
  }
  let closed = false
  return {
    app,
    win,
    errors,
    async close() {
      if (closed) return
      closed = true
      if (COVERAGE) await saveRendererCoverage(win)
      await app.close()
    }
  }
}

export const test = base.extend<Fixtures>({
  fake: async ({}, use) => {
    const fake = new FakeAnthropic()
    await use(fake)
    await fake.stop()
  },
  apiUrl: async ({ fake }, use) => {
    await use(await fake.start())
  },
  userData: async ({}, use, info) => {
    await use(info.outputPath('userdata'))
  },
  launch: async ({ apiUrl, userData }, use) => {
    const open: Launched[] = []
    await use(async (options = {}) => {
      const launched = await start(userData, apiUrl, options)
      open.push(launched)
      return launched
    })
    for (const l of open) await l.close()
  }
})
