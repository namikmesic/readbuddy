// Small persistence helpers on top of localStorage.
//
// Fine for preferences and "where was I" per book. The AI conversation and memory
// live in SQLite in the main process (src/main/db.ts).

import type { RulerPosition } from './ruler/position'
import { DEFAULT_RULER, type RulerSettings } from './ruler/ruler'

interface BookState {
  page: number
  scale: string // PDF.js scale value: "page-width", "page-fit" or a number like "1.25"
  spread: number // 0 single page, 1 two pages, 2 two pages with cover alone
  ruler?: RulerPosition
}

const SETTINGS_KEY = 'readbuddy.ruler.v2'
const bookKey = (fingerprint: string): string => `readbuddy.book.${fingerprint}`

function read<T>(key: string): Partial<T> | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as Partial<T>) : null
  } catch {
    return null
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage full or unavailable: not worth interrupting reading over.
  }
}

export function loadRulerSettings(): RulerSettings {
  const raw = read<RulerSettings>(SETTINGS_KEY) ?? {}
  // Keep only what still exists: older versions had styles, line counts etc.
  const saved: RulerSettings = { ...DEFAULT_RULER }
  if (typeof raw.enabled === 'boolean') saved.enabled = raw.enabled
  if (raw.step === 'line' || raw.step === 'sentence' || raw.step === 'paragraph') saved.step = raw.step
  if (raw.follow === 'fixed' || raw.follow === 'edges') saved.follow = raw.follow
  if (typeof raw.edgeAt === 'number') saved.edgeAt = raw.edgeAt
  if (typeof raw.blur === 'number') saved.blur = Math.min(20, Math.max(1, raw.blur))
  return saved
}

export function saveRulerSettings(settings: RulerSettings): void {
  write(SETTINGS_KEY, settings)
}

// Single-key shortcuts (R, A, N, J/K, 1–3, [ ]) can be turned off in Settings
// (WCAG 2.1.4: speech-input users trigger them by accident). On by default.
const SINGLE_KEYS_KEY = 'readbuddy.singleKeys'

export function loadSingleKeys(): boolean {
  try {
    return localStorage.getItem(SINGLE_KEYS_KEY) !== 'off'
  } catch {
    return true
  }
}

export function saveSingleKeys(on: boolean): void {
  try {
    localStorage.setItem(SINGLE_KEYS_KEY, on ? 'on' : 'off')
  } catch {
    // not remembered; fine
  }
}

export function loadBookState(fingerprint: string): Partial<BookState> | null {
  return read<BookState>(bookKey(fingerprint))
}

const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; state: BookState }>()
/** Debounced per book: called on every scroll/ruler move, written at most twice a second. */
export function saveBookState(fingerprint: string, state: BookState): void {
  clearTimeout(pending.get(fingerprint)?.timer)
  const timer = setTimeout(() => {
    pending.delete(fingerprint)
    write(bookKey(fingerprint), state)
  }, 500)
  pending.set(fingerprint, { timer, state })
}

// Closing or quitting: write what's still waiting.
window.addEventListener('pagehide', () => {
  for (const [fingerprint, { timer, state }] of pending) {
    clearTimeout(timer)
    write(bookKey(fingerprint), state)
  }
  pending.clear()
})
