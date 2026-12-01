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

/** The API the preload script exposes to the UI as `window.readbuddy`. */
export interface ReadBuddyApi {
  /** Show the native "Open" dialog. The chosen book arrives via onBookOpened. */
  showOpenDialog(): Promise<void>
  /** Called whenever a book is opened (dialog, File menu, or command line). */
  onBookOpened(callback: (book: OpenedBook) => void): void
}

/** IPC channel names, kept in one place so main and preload can't drift apart. */
export const IPC = {
  showOpenDialog: 'book:show-open-dialog',
  bookOpened: 'book:opened',
  rendererReady: 'app:renderer-ready'
} as const
