// App-wide settings that the backend needs before the window exists (so the
// theme is right from the first frame, no flash). Stored as a tiny JSON file.

import { app, nativeTheme } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Theme } from '../shared/api'

const file = (): string => join(app.getPath('userData'), 'settings.json')

interface Settings {
  theme: Theme
}

function load(): Settings {
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as Partial<Settings>
    const theme = raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : 'system'
    return { theme }
  } catch {
    return { theme: 'system' }
  }
}

let settings: Settings | null = null

export function getTheme(): Theme {
  return (settings ??= load()).theme
}

/** nativeTheme.themeSource drives everything: the page's prefers-color-scheme
 *  media queries, scrollbars, form controls and native dialogs all follow it. */
export function applyTheme(theme: Theme = getTheme()): void {
  nativeTheme.themeSource = theme
}

export function setTheme(theme: Theme): void {
  settings = { ...(settings ??= load()), theme }
  applyTheme(theme)
  try {
    writeFileSync(file(), JSON.stringify(settings, null, 2))
  } catch {
    // Not fatal: the theme just won't be remembered.
  }
}
