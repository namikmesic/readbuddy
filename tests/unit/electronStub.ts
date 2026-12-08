// Main-process modules import `electron` for app paths. Unit tests run in plain Node,
// so they get this stand-in: a fresh, empty data folder per test file.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const userData = mkdtempSync(join(tmpdir(), 'readbuddy-unit-'))

export const app = { getPath: (_name: string): string => userData }
