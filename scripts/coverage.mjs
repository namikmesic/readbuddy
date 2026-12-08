// Test coverage for the whole app, in one Istanbul report (coverage/coverage-final.json)
// that fallow reads for its CRAP scores (health.coverage in .fallowrc.json).
//
//   1. unit tests (Vitest) write Istanbul coverage directly: coverage/unit/
//   2. end-to-end tests run the real app from a build with embedded source maps
//      (READBUDDY_COVERAGE=1); the main process and the page write raw V8 coverage
//      to coverage/.v8/ (see tests/e2e/fixtures.ts)
//   3. this script maps the raw V8 coverage back to src/ through the source maps and
//      merges everything.
//
// Both halves are converted the same way (ast-v8-to-istanbul, which Vitest uses too:
// it reads functions and branches from the parsed code), so a function covered by unit
// and e2e tests gets the same location from both and merges into one entry. Mixing
// converters gave each function two slightly different entries, and fallow then can't
// tell which one is the function's coverage.
//
// On Linux without a display, run it under `xvfb-run -a` (the e2e tests open windows).

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import libCoverage from 'istanbul-lib-coverage'
import astV8ToIstanbul from 'ast-v8-to-istanbul'
import { parseAstAsync } from 'vitest/node'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const out = join(root, 'coverage')
const raw = join(out, '.v8')
const src = join(root, 'src') + sep
const built = join(root, 'out') + sep

function run(args, env = {}) {
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

/** Raw V8 results (from NODE_V8_COVERAGE files and page captures) for our built scripts. */
function rawResults() {
  if (!existsSync(raw)) return []
  return readdirSync(raw).flatMap((name) => {
    const { result } = JSON.parse(readFileSync(join(raw, name), 'utf8'))
    return result
      // Scripts loaded from disk report a file:// URL; the preload script, a plain path.
      .map((r) => ({ path: r.url.startsWith('file://') ? fileURLToPath(r.url) : r.url, functions: r.functions }))
      .filter((r) => r.path.startsWith(built))
  })
}

/** The built script and its embedded (inline) source map, read once per script. */
const scripts = new Map()
function script(path) {
  if (!scripts.has(path)) {
    const code = readFileSync(path, 'utf8')
    const inline = code.match(/\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,(\S+)\s*$/)
    if (!inline) throw new Error(`${path} has no inline source map: build with READBUDDY_COVERAGE=1`)
    const map = JSON.parse(Buffer.from(inline[1], 'base64').toString('utf8'))
    scripts.set(path, { code, map, ast: parseAstAsync(code) })
  }
  return scripts.get(path)
}

/** Maps one script's V8 coverage back to its sources; keeps only files in src/. */
async function toIstanbul({ path, functions }) {
  const { code, map, ast } = script(path)
  const data = await astV8ToIstanbul({ code, sourceMap: map, ast: await ast, coverage: { url: pathToFileURL(path).href, functions } })
  // Through JSON like the unit report: "to the end of the line" is Infinity in memory but
  // null once saved, and the merge matches entries by their exact location.
  return JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(data).filter(([file]) => file.startsWith(src)))))
}

const mergeOnly = process.argv.includes('--merge-only') // re-map the last run's raw data
if (!mergeOnly) {
  rmSync(out, { recursive: true, force: true })
  run([join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--coverage'])
  run([join(root, 'node_modules/@playwright/test/cli.js'), 'test'], { READBUDDY_COVERAGE: '1' })
}

const map = libCoverage.createCoverageMap(JSON.parse(readFileSync(join(out, 'unit/coverage-final.json'), 'utf8')))
for (const result of rawResults()) map.merge(await toIstanbul(result))

mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'coverage-final.json'), JSON.stringify(map.toJSON()))
const s = map.getCoverageSummary()
console.log(`\nCoverage: ${s.lines.pct}% lines, ${s.functions.pct}% functions, ${s.branches.pct}% branches`)
console.log('Written to coverage/coverage-final.json')
