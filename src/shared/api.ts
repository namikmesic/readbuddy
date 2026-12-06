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

// --- AI session ----------------------------------------------------------------------
// One continuous conversation per book. Every question is tagged with where it
// was asked (its anchor), so each part of the conversation traces back to a
// passage or to the pages that were on screen.

/** A rectangle on a page, as fractions of the page size (0–1), so it survives zooming. */
export interface PageRect {
  page: number
  x: number
  y: number
  w: number
  h: number
}

/** Where a question was asked: a selected passage, or the pages on screen. */
export interface Anchor {
  kind: 'selection' | 'view'
  pages: number[]
  /** The selected passage (selection only). */
  text?: string
  /** Highlight rectangles for the passage (selection only). */
  rects?: PageRect[]
}

/** One message in the book's conversation, as stored. */
export interface Turn {
  id: number
  role: 'user' | 'assistant'
  /** User: the question as typed. Assistant: the answer. */
  text: string
  /** Quick action behind a question ('explain' | 'simpler' | 'analogy'). */
  action?: string
  /** Assistant: why the answer failed or stopped. */
  error?: string
  /** User turns: where the question was asked. */
  anchor?: Anchor
  createdAt: number
  /** False once compacted: Claude now sees it only through memory notes. */
  inWindow: boolean
  /** User turns: memory notes that were recalled into this question. */
  recalled?: { pages: number[]; passage?: string }[]
  /** Set on turns in a side thread: the id of the main-conversation question it follows up on. */
  threadId?: number
  /** User turns: ids of the reader's own notes that were included with this question. */
  readerNotes?: number[]
  /** Assistant turns: changes Claude made to the reader's notes while answering. */
  noteChanges?: NoteChange[]
  /** Assistant turns: every tool call Claude made, in order (see ToolStep). */
  toolSteps?: ToolStep[]
}

/** One tool call Claude made while answering, as the chat shows it. */
export interface ToolStep {
  /** The tool's name, e.g. 'find_notes'. */
  tool: string
  /** Where it happened: the length of the answer's text at that moment. The chat
   *  shows the step between the text before and after it. */
  at: number
  /** 'running': Claude is still writing the call (only seen live, never stored). */
  status: 'running' | 'ok' | 'error'
  /** One line, e.g. 'Searched your notes for "kernel": 2 found'. */
  summary: string
  /** Shown when the row is expanded (what was found, the error). */
  detail?: string
  /** A change to a note: index into the turn's noteChanges (shown as a card with Undo). */
  change?: number
}

/** Everything the backend needs to answer one question. */
export interface AskRequest {
  requestId: string
  bookId: string
  book: { title: string; chapter?: string }
  anchor: Anchor
  question: string
  action?: string
  /** Ask in the side thread on this main question (its turn id); omit for the main conversation. */
  threadId?: number
  /** In a thread: pages on screen that aren't the thread's place. The question stays
   *  about the thread's place, but Claude is told where the reader is now (and gets
   *  those pages' text), since they often read on while following up. */
  viewing?: number[]
  /** Text of pages that may be relevant. The backend only sends Claude the ones
   *  it hasn't already sent earlier in the conversation. */
  pages: { page: number; text: string }[]
}

export interface AskStarted {
  userTurnId: number
  assistantTurnId: number
  /** Memory notes the recall hook brought into this question. */
  recalled: { pages: number[]; passage?: string }[]
  /** The reader's own notes included with this question. */
  readerNotes: number[]
}

// --- Reader notes ---------------------------------------------------------------------
// The reader's own notes and to-dos, anchored to a place in the book like questions.
// (Not to be confused with memory notes, which Claude writes when compacting.)

export interface ReaderNote {
  id: number
  anchor: Anchor
  /** Chapter title from the PDF outline, when it has one. */
  chapter?: string
  text: string
  /** A to-do (has a checkbox) rather than a plain note. */
  todo: boolean
  done: boolean
  createdAt: number
  /** Changes when the text or the to-do flag changes (not when it's ticked off). */
  updatedAt: number
  /** The words were last written by Claude (it added the note or changed its text). */
  byClaude: boolean
}

/** One change Claude made to a reader note (with its tools), shown as a card in the
 *  chat with Undo. `before`/`after` hold what the reader would see. */
export interface NoteChange {
  action: 'added' | 'updated' | 'deleted'
  noteId: number
  pages: number[]
  before?: { text: string; todo: boolean; done: boolean; byClaude: boolean }
  after?: { text: string; todo: boolean; done: boolean }
  /** The reader pressed Undo. */
  undone?: boolean
}

export type UndoResult = { ok: true } | { ok: false; error: string }

export interface NoteInput {
  anchor: Anchor
  chapter?: string
  text: string
  todo: boolean
}

export interface NotePatch {
  text?: string
  todo?: boolean
  done?: boolean
}

export type AiEvent =
  | { type: 'delta'; requestId: string; text: string }
  | { type: 'memory'; bookId: string; state: 'compacting' | 'done' | 'error'; notes?: number; message?: string }
  | { type: 'done'; requestId: string; refused: boolean; servedBy: string; error?: string }
  /** Claude's tool calls so far (the whole list each time, running ones included),
   *  and the note changes they made. `notesChanged`: reload the Notes tab. */
  | { type: 'steps'; requestId: string; bookId: string; turnId: number; steps: ToolStep[]; changes: NoteChange[]; notesChanged: boolean }
  | { type: 'error'; requestId: string; message: string; needsKey?: boolean }

/** A book opened before, for the start screen's Recent list. */
export interface RecentBook {
  /** File name, e.g. "sicp.pdf" */
  name: string
  /** Absolute path on disk (what the backend opens). */
  path: string
  /** The folder it's in, for display ("~/books"). */
  folder: string
}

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

  recent: {
    /** Books opened before, newest first (only ones still on disk). */
    list(): Promise<RecentBook[]>
    /** Open one of them. The backend only opens paths that are in its own list. */
    open(path: string): Promise<void>
  }

  ai: {
    /** Is an API key configured (saved in the app, or ANTHROPIC_API_KEY)? */
    hasKey(): Promise<boolean>
    /** Check the key with Anthropic, then store it encrypted. */
    setKey(key: string): Promise<SetKeyResult>
    clearKey(): Promise<void>
    /** Store the question and start answering; the answer streams back through onEvent. */
    ask(request: AskRequest): Promise<AskStarted>
    cancel(requestId: string): void
    /** Move older turns into memory notes now (normally automatic). */
    compact(bookId: string, title: string): Promise<void>
    onEvent(callback: (event: AiEvent) => void): void
    /** Undo change number `index` of an answer's note changes. */
    undoNoteChange(bookId: string, turnId: number, index: number): Promise<UndoResult>
  }

  theme: {
    get(): Promise<Theme>
    set(theme: Theme): Promise<void>
    /** Called when the theme changes (e.g. from the View menu). */
    onChange(callback: (theme: Theme) => void): void
  }

  notes: {
    /** The book's notes (not deleted), oldest first. */
    list(bookId: string): Promise<ReaderNote[]>
    add(bookId: string, note: NoteInput): Promise<ReaderNote>
    update(bookId: string, id: number, patch: NotePatch): Promise<ReaderNote | null>
    /** Soft delete, so it can be undone. */
    remove(bookId: string, id: number): Promise<void>
    restore(bookId: string, id: number): Promise<void>
    /** Save the notes as a Markdown file (asks where). Returns the path, or null if cancelled. */
    exportMarkdown(bookId: string, title: string): Promise<string | null>
  }

  session: {
    /** The book's conversation, oldest first. */
    load(bookId: string): Promise<Turn[]>
    /** Remove turns (used to retry a failed answer). */
    deleteTurns(bookId: string, ids: number[]): Promise<void>
  }
}

/** IPC channel names, kept in one place so main and preload can't drift apart. */
export const IPC = {
  showOpenDialog: 'book:show-open-dialog',
  bookOpened: 'book:opened',
  rendererReady: 'app:renderer-ready',
  recentList: 'recent:list',
  recentOpen: 'recent:open',
  command: 'app:command',
  aiHasKey: 'ai:has-key',
  aiSetKey: 'ai:set-key',
  aiClearKey: 'ai:clear-key',
  aiAsk: 'ai:ask',
  aiCancel: 'ai:cancel',
  aiCompact: 'ai:compact',
  aiEvent: 'ai:event',
  aiUndoNoteChange: 'ai:undo-note-change',
  themeGet: 'theme:get',
  themeSet: 'theme:set',
  themeChanged: 'theme:changed',
  notesList: 'notes:list',
  notesAdd: 'notes:add',
  notesUpdate: 'notes:update',
  notesRemove: 'notes:remove',
  notesRestore: 'notes:restore',
  notesExport: 'notes:export',
  sessionLoad: 'session:load',
  sessionDeleteTurns: 'session:delete-turns'
} as const
