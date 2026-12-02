// Types shared by the backend (main process) and the UI (renderer).
// Defined once, used on both sides of the bridge — the payoff of one language.

export interface OpenedBook {
  /** File name for display, e.g. "sicp.pdf" */
  name: string
  /** Absolute path on disk */
  path: string
  /** Raw file bytes. PDF.js parses these in the UI. */
  data: Uint8Array
}

// --- AI threads -------------------------------------------------------------------

/** A rectangle on a page, as fractions of the page size (0–1), so it survives zooming. */
export interface PageRect {
  page: number
  x: number
  y: number
  w: number
  h: number
}

/** The passage a thread is about. */
export interface Anchor {
  page: number
  text: string
  rects: PageRect[]
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  text: string
  /** Quick action that produced a user message ('explain' | 'simpler' | 'analogy'). */
  action?: string
  /** Set when the answer failed or was cut short. */
  error?: string
}

export interface Thread {
  id: string
  anchor: Anchor
  messages: ChatMessage[]
  createdAt: number
}

/** What's saved per book. */
export interface BookThreads {
  version: 1
  threads: Thread[]
}

/** Everything the backend needs to answer one question. */
export interface AskRequest {
  requestId: string
  book: { title: string; chapter?: string }
  /** Text of the pages around the passage, in reading order. */
  context: { page: number; text: string }[]
  anchor: Anchor
  /** The whole thread so far; the last message is the new question (role 'user'). */
  messages: ChatMessage[]
}

export type AiEvent =
  | { type: 'delta'; requestId: string; text: string }
  | { type: 'done'; requestId: string; refused: boolean; servedBy: string }
  | { type: 'error'; requestId: string; message: string; needsKey?: boolean }

/** Appearance: follow the system, or force light / dark. */
export type Theme = 'system' | 'light' | 'dark'

export type SetKeyResult = { ok: true } | { ok: false; error: string }

/** The API the preload script exposes to the UI as `window.readbuddy`. */
export interface ReadBuddyApi {
  /** Show the native "Open" dialog. The chosen book arrives via onBookOpened. */
  showOpenDialog(): Promise<void>
  /** Called whenever a book is opened (dialog, File menu, or command line). */
  onBookOpened(callback: (book: OpenedBook) => void): void
  /** Menu commands the UI handles (e.g. 'ai-settings'). */
  onCommand(callback: (command: string) => void): void

  ai: {
    /** Is an API key configured (saved in the app, or ANTHROPIC_API_KEY)? */
    hasKey(): Promise<boolean>
    /** Check the key with Anthropic, then store it encrypted. */
    setKey(key: string): Promise<SetKeyResult>
    clearKey(): Promise<void>
    /** Start answering; the answer streams back through onEvent. */
    ask(request: AskRequest): Promise<void>
    cancel(requestId: string): void
    onEvent(callback: (event: AiEvent) => void): void
  }

  theme: {
    get(): Promise<Theme>
    set(theme: Theme): Promise<void>
    /** Called when the theme changes (e.g. from the View menu). */
    onChange(callback: (theme: Theme) => void): void
  }

  threads: {
    load(bookId: string): Promise<BookThreads | null>
    save(bookId: string, data: BookThreads): Promise<void>
  }
}

/** IPC channel names, kept in one place so main and preload can't drift apart. */
export const IPC = {
  showOpenDialog: 'book:show-open-dialog',
  bookOpened: 'book:opened',
  rendererReady: 'app:renderer-ready',
  command: 'app:command',
  aiHasKey: 'ai:has-key',
  aiSetKey: 'ai:set-key',
  aiClearKey: 'ai:clear-key',
  aiAsk: 'ai:ask',
  aiCancel: 'ai:cancel',
  aiEvent: 'ai:event',
  themeGet: 'theme:get',
  themeSet: 'theme:set',
  themeChanged: 'theme:changed',
  threadsLoad: 'threads:load',
  threadsSave: 'threads:save'
} as const
