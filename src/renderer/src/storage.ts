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

const SETTINGS_KEY = 'readbuddy.ruler.v1'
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
  const saved = { ...DEFAULT_RULER, ...read<RulerSettings>(SETTINGS_KEY) }
  // Styles that no longer exist (underline, tint) fall back to the default.
  if (saved.style !== 'spotlight' && saved.style !== 'paper') saved.style = DEFAULT_RULER.style
  if (saved.step !== 'sentence' && saved.step !== 'line') saved.step = DEFAULT_RULER.step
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
