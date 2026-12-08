// The tests drive the built app in out/, so build it first: a test run never uses a
// stale build. With READBUDDY_COVERAGE=1 the build embeds source maps (see
// electron.vite.config.ts).
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

export default function globalSetup(): void {
  const root = resolve(__dirname, '../..')
  execFileSync(process.execPath, [resolve(root, 'node_modules/electron-vite/bin/electron-vite.js'), 'build'], {
    cwd: root,
    stdio: 'inherit'
  })
}
