// Small persistence helpers on top of localStorage.
//
// Fine for preferences and "where was I" per book. Highlights and AI chats will
// live in a real database (SQLite in the main process) later.

import { DEFAULT_RULER, type RulerPosition, type RulerSettings } from './ruler/ruler'

export interface BookState {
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
  // Strength/blur were tuned for the old spotlight; start the paper from its own defaults.
  return saved
}

export function saveRulerSettings(settings: RulerSettings): void {
  write(SETTINGS_KEY, settings)
}

export function loadBookState(fingerprint: string): Partial<BookState> | null {
  return read<BookState>(bookKey(fingerprint))
}

let pending: ReturnType<typeof setTimeout> | undefined
/** Debounced: called on every scroll/ruler move, written at most twice a second. */
export function saveBookState(fingerprint: string, state: BookState): void {
  clearTimeout(pending)
  pending = setTimeout(() => write(bookKey(fingerprint), state), 500)
}
