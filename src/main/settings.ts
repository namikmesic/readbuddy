// App-wide settings that the backend needs before the window exists (so the
// theme is right from the first frame, no flash), plus the recent books list.
// Stored as a tiny JSON file.

import { app, nativeTheme } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { RecentBook, Theme } from '../shared/api'

const file = (): string => join(app.getPath('userData'), 'settings.json')

/** How many books the start screen remembers. */
const MAX_RECENT = 6

interface Settings {
  theme: Theme
  /** Paths of books opened before, newest first. */
  recent: string[]
}

function load(): Settings {
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as Partial<Settings>
    const theme = raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : 'system'
    const recent = Array.isArray(raw.recent) ? raw.recent.filter((p): p is string => typeof p === 'string') : []
    return { theme, recent }
  } catch {
    return { theme: 'system', recent: [] }
  }
}

let settings: Settings | null = null

function save(next: Settings): void {
  settings = next
  try {
    writeFileSync(file(), JSON.stringify(settings, null, 2))
  } catch {
    // Not fatal: the setting just won't be remembered.
  }
}

export function getTheme(): Theme {
  return (settings ??= load()).theme
}

/** nativeTheme.themeSource drives everything: the page's prefers-color-scheme
 *  media queries, scrollbars, form controls and native dialogs all follow it. */
export function applyTheme(theme: Theme = getTheme()): void {
  nativeTheme.themeSource = theme
}

export function setTheme(theme: Theme): void {
  save({ ...(settings ??= load()), theme })
  applyTheme(theme)
}

// --- Recent books ------------------------------------------------------------------
// Only paths, never file contents. The UI can ask to open one of these, but not any
// path it likes: recentOpen checks the path is in this list (isRecent), so a
// compromised page still can't read arbitrary files through it.

export function addRecent(path: string): void {
  const current = (settings ??= load())
  save({ ...current, recent: [path, ...current.recent.filter((p) => p !== path)].slice(0, MAX_RECENT) })
}

export function isRecent(path: string): boolean {
  return (settings ??= load()).recent.includes(path)
}

/** The list for the start screen. Books that were moved or deleted are skipped
 *  (and kept in the file, in case the drive is just unplugged). */
export function listRecent(): RecentBook[] {
  const home = homedir()
  return (settings ??= load()).recent
    .filter((p) => existsSync(p))
    .map((path) => {
      const folder = dirname(path)
      return { name: basename(path), path, folder: folder.startsWith(home) ? `~${folder.slice(home.length)}` : folder }
    })
}
