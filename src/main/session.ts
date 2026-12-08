// The book's conversation: storing turns, and turning them back into API messages.
//
// A user turn stores two things: the question as typed (for the chat UI), and
// `content`, the exact text Claude was sent (page text, passage, location,
// question). Replaying `content` byte for byte keeps the conversation an
// unchanged prefix from request to request, which is what makes prompt caching
// work across a long session.
//
// Side threads: a follow-up on one earlier question, kept out of the main
// conversation. Their turns carry `thread_id` (the main question's id). Claude gets
// the main conversation as usual, then a short header naming the question the
// thread is about, then the thread's own turns. So the main prefix (already
// cached by the last main question) is reused, and the main conversation never
// sees the thread.
//
// Answers that used tools (Claude changing the reader's notes) are more than one
// API message: Claude's tool calls, our tool results, then its reply. Those are
// stored in `blocks` exactly as they were sent and replayed as they are, minus
// thinking. (Thinking blocks are only needed while a tool round is still going;
// dropping all of them from finished answers is allowed and keeps every replay
// identical, which the API checks on newer models and caching relies on.)

import type Anthropic from '@anthropic-ai/sdk'
import { app } from 'electron'
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { Anchor, NoteChange, ToolStep, Turn } from '../shared/api'
import { getDb, inTransaction } from './db'
import { sessionSummary, type Recalled } from './memory'

interface Row {
  id: number
  role: 'user' | 'assistant'
  created_at: number
  text: string
  action: string | null
  error: string | null
  anchor: string | null
  content: string | null
  pages_sent: string | null
  in_window: number
  recalled: string | null
  thread_id: number | null
  reader_notes: string | null
  blocks: string | null
  note_changes: string | null
  tool_steps: string | null
}

const toTurn = (r: Row): Turn => ({
  id: r.id,
  role: r.role,
  text: r.text,
  createdAt: r.created_at,
  inWindow: r.in_window === 1,
  ...(r.recalled
    ? { recalled: (JSON.parse(r.recalled) as Recalled[]).map((n) => ({ pages: n.pages, ...(n.passage ? { passage: n.passage } : {}) })) }
    : {}),
  ...(r.action ? { action: r.action } : {}),
  ...(r.error ? { error: r.error } : {}),
  ...(r.anchor ? { anchor: JSON.parse(r.anchor) as Anchor } : {}),
  ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
  ...(r.reader_notes && r.role === 'user' ? { readerNotes: (JSON.parse(r.reader_notes) as { id: number }[]).map((n) => n.id) } : {}),
  ...(r.note_changes ? { noteChanges: JSON.parse(r.note_changes) as NoteChange[] } : {}),
  ...(r.tool_steps ? { toolSteps: JSON.parse(r.tool_steps) as ToolStep[] } : {})
})

/** "page 5", "pages 5–7" or "pages 3, 9". */
export function pageRange(pages: number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  if (sorted.length === 1) return `page ${sorted[0]}`
  const contiguous = sorted.every((p, i) => i === 0 || p === sorted[i - 1] + 1)
  return contiguous ? `pages ${sorted[0]}–${sorted[sorted.length - 1]}` : `pages ${sorted.join(', ')}`
}

/** SQL for "turns Claude sees in this conversation": the main one, plus the thread if any.
 *  (-1 matches no thread, so for the main conversation it's just `thread_id IS NULL`.) */
export const IN_CONVERSATION = '(thread_id IS NULL OR thread_id = ?)'

export function loadTurns(bookId: string): Turn[] {
  importLegacyThreads(bookId)
  const db = getDb()
  // An answer that was still streaming when the app quit.
  db.prepare(
    "UPDATE turns SET error = 'This answer was interrupted.' WHERE book_id = ? AND role = 'assistant' AND text = '' AND error IS NULL AND id NOT IN (SELECT value FROM json_each(?))"
  ).run(bookId, JSON.stringify([...streamingIds]))
  const rows = db.prepare('SELECT * FROM turns WHERE book_id = ? ORDER BY id').all(bookId) as unknown as Row[]
  return rows.map(toTurn)
}

/** Answers currently streaming (so they aren't mistaken for interrupted ones). */
export const streamingIds = new Set<number>()

export function insertTurn(
  bookId: string,
  t: {
    role: 'user' | 'assistant'
    text?: string
    action?: string
    anchor?: Anchor
    content?: string
    pagesSent?: number[]
    recalled?: Recalled[]
    threadId?: number
    /** Reader notes included in `content`, with the version that was included. */
    readerNotes?: { id: number; version: number }[]
  }
): number {
  const result = getDb()
    .prepare(
      'INSERT INTO turns (book_id, role, created_at, text, action, anchor, content, pages_sent, recalled, thread_id, reader_notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      bookId,
      t.role,
      Date.now(),
      t.text ?? '',
      t.action ?? null,
      t.anchor ? JSON.stringify(t.anchor) : null,
      t.content ?? null,
      t.pagesSent ? JSON.stringify(t.pagesSent) : null,
      t.recalled?.length ? JSON.stringify(t.recalled) : null,
      t.threadId ?? null,
      t.readerNotes?.length ? JSON.stringify(t.readerNotes) : null
    )
  return Number(result.lastInsertRowid)
}

export function finishAnswer(id: number, text: string, error?: string): void {
  getDb().prepare('UPDATE turns SET text = ?, error = ? WHERE id = ?').run(text, error ?? null, id)
}

/** Save an answer's progress after each tool round: the API messages so far (thinking
 *  removed), the tool steps and note changes (for the chat), and which note versions
 *  Claude has now seen (so they aren't sent to it again while this answer is in the
 *  live conversation). */
export function saveToolRound(
  id: number,
  blocks: Anthropic.Beta.BetaMessageParam[],
  steps: ToolStep[],
  changes: NoteChange[],
  seen: { id: number; version: number }[]
): void {
  const orNull = (list: unknown[]): string | null => (list.length ? JSON.stringify(list) : null)
  getDb()
    .prepare('UPDATE turns SET blocks = ?, tool_steps = ?, note_changes = ?, reader_notes = ? WHERE id = ?')
    .run(JSON.stringify(blocks), orNull(steps), orNull(changes), orNull(seen), id)
}

export function noteChanges(bookId: string, id: number): NoteChange[] {
  const row = getDb().prepare('SELECT note_changes FROM turns WHERE book_id = ? AND id = ?').get(bookId, id) as
    | { note_changes: string | null }
    | undefined
  return row?.note_changes ? (JSON.parse(row.note_changes) as NoteChange[]) : []
}

export function setNoteChanges(bookId: string, id: number, changes: NoteChange[]): void {
  getDb().prepare('UPDATE turns SET note_changes = ? WHERE book_id = ? AND id = ?').run(JSON.stringify(changes), bookId, id)
}

export function deleteTurns(bookId: string, ids: number[]): void {
  const stmt = getDb().prepare('DELETE FROM turns WHERE book_id = ? AND id = ?')
  for (const id of ids) stmt.run(bookId, id)
}

/** Pages whose text is already in the live conversation (so it isn't sent twice).
 *  In a thread, that's the main conversation's pages plus the thread's own. */
export function pagesInWindow(bookId: string, threadId?: number): Set<number> {
  const rows = getDb()
    .prepare(
      `SELECT pages_sent FROM turns WHERE book_id = ? AND role = 'user' AND in_window = 1 AND pages_sent IS NOT NULL AND ${IN_CONVERSATION}`
    )
    .all(bookId, threadId ?? -1) as unknown as { pages_sent: string }[]
  return new Set(rows.flatMap((r) => JSON.parse(r.pages_sent) as number[]))
}

/** The main-conversation question a thread hangs off, or null if `id` isn't one
 *  (threads only start from main questions, never from inside another thread). */
export function threadRoot(bookId: string, id: number): Row | null {
  const row = getDb()
    .prepare("SELECT * FROM turns WHERE book_id = ? AND id = ? AND role = 'user' AND thread_id IS NULL")
    .get(bookId, id) as unknown as Row | undefined
  return row ?? null
}

/** The live conversation as API messages, oldest first, up to (not including) `beforeId`.
 *  With `threadId`: the main conversation, then the thread header, then the thread. */
export function apiMessages(bookId: string, beforeId: number, threadId?: number): Anthropic.Beta.BetaMessageParam[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM turns WHERE book_id = ? AND in_window = 1 AND thread_id IS NULL AND id < ? ORDER BY id')
    .all(bookId, beforeId) as unknown as Row[]
  const out: Anthropic.Beta.BetaMessageParam[] = []
  // Once compacted, the conversation starts with the running summary. It only
  // changes at compaction, so it doesn't disturb caching in between.
  const summary = sessionSummary(bookId)
  if (summary) {
    out.push({
      role: 'user',
      content: `<conversation_summary>\nOur conversation about this book so far, summarized (details of earlier exchanges live in memory notes, recalled when we return to those pages):\n${summary}\n</conversation_summary>`
    })
  }
  const replay = (list: Row[]): void => {
    for (const r of list) {
      if (r.role === 'user') out.push({ role: 'user', content: r.content ?? r.text })
      // An answer that used tools: its messages as stored. It may end with our tool
      // results (if it was stopped after a tool ran); the next question then joins
      // that user message, which the API allows (results first, then the text).
      else if (r.blocks) out.push(...(JSON.parse(r.blocks) as Anthropic.Beta.BetaMessageParam[]))
      // Failed or empty answers are left out; two user messages in a row are fine
      // (the API joins them into one).
      else if (r.text.trim()) out.push({ role: 'assistant', content: r.text })
    }
  }
  replay(rows)
  if (threadId === undefined) return out

  const thread = db
    .prepare('SELECT * FROM turns WHERE book_id = ? AND thread_id = ? AND id < ? ORDER BY id')
    .all(bookId, threadId, beforeId) as unknown as Row[]
  out.push({ role: 'user', content: threadHeader(bookId, threadId, thread) })
  replay(thread.filter((r) => r.in_window === 1))
  return out
}

/** " (about the passage on page 12)" / " (while viewing pages 3–4)", for the thread header. */
function placeOf(root: Row | null): string {
  const anchor = root?.anchor ? (JSON.parse(root.anchor) as Anchor) : null
  if (!anchor) return ''
  return anchor.kind === 'selection' ? ` (about the passage on ${pageRange(anchor.pages)})` : ` (while viewing ${pageRange(anchor.pages)})`
}

/** Where Claude finds its answer to the thread's question: above while that's live;
 *  once compacted out of the main conversation, quoted here. */
function rootAnswer(bookId: string, root: Row): string | null {
  if (root.in_window === 1) return 'Your answer to it is in the conversation above.'
  const answer = getDb()
    .prepare('SELECT role, text FROM turns WHERE book_id = ? AND thread_id IS NULL AND id > ? ORDER BY id LIMIT 1')
    .get(bookId, root.id) as { role: string; text: string } | undefined
  if (answer?.role !== 'assistant' || !answer.text.trim()) return null
  return `Your answer back then:\n<earlier_answer>\n${answer.text}\n</earlier_answer>`
}

/** Tells Claude which earlier exchange the thread follows up on. Built from the
 *  database rather than stored: it only changes when compaction does (the
 *  question leaves the live conversation, so its answer gets quoted here), which
 *  keeps the replayed prefix stable between compactions. */
function threadHeader(bookId: string, threadId: number, thread: Row[]): string {
  const root = threadRoot(bookId, threadId)
  const lines = [
    '<side_thread>',
    'From here on, the reader opened a side thread to follow up on one earlier exchange. This thread stays out of the main conversation; keep your answers focused on it.',
    `Their earlier question${placeOf(root)}: "${root?.text ?? ''}"`,
    root && rootAnswer(bookId, root),
    thread.some((r) => r.in_window === 0) && 'Earlier messages in this thread were saved to memory notes about this place in the book.',
    '</side_thread>'
  ]
  return lines.filter(Boolean).join('\n')
}

// --- One-time import of the old per-passage threads (JSON files) ---------------------

interface LegacyThread {
  createdAt: number
  anchor: { page: number; text: string; rects: Anchor['rects'] }
  messages: { role: 'user' | 'assistant'; text: string; action?: string; error?: string }[]
}

/** Store one old thread as main-conversation turns, as if asked about its passage. */
function importThread(bookId: string, t: LegacyThread): void {
  const anchor: Anchor = { kind: 'selection', pages: [t.anchor.page], text: t.anchor.text, rects: t.anchor.rects }
  for (const m of t.messages) {
    if (m.role === 'user') {
      const content = `I selected this passage on page ${t.anchor.page}:\n<passage>\n${t.anchor.text}\n</passage>\n\n${m.text}`
      insertTurn(bookId, { role: 'user', text: m.text, action: m.action, anchor, content, pagesSent: [] })
      continue
    }
    const id = insertTurn(bookId, { role: 'assistant', text: m.text })
    if (m.error) finishAnswer(id, m.text, m.error)
  }
}

/** Old versions kept one JSON file of threads per book. Imported once, into a book
 *  with no conversation yet; then renamed to *.imported. A file that can't be read
 *  is left for another try. */
function importLegacyThreads(bookId: string): void {
  const safe = bookId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120)
  const file = join(app.getPath('userData'), 'books', `${safe}.json`)
  if (!existsSync(file)) return
  const db = getDb()
  const existing = db.prepare('SELECT COUNT(*) AS n FROM turns WHERE book_id = ?').get(bookId) as { n: number }
  if (existing.n === 0) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { threads?: LegacyThread[] }
      const threads = (data.threads ?? []).filter((t) => t.messages.length).sort((a, b) => a.createdAt - b.createdAt)
      inTransaction(db, () => threads.forEach((t) => importThread(bookId, t)))
    } catch {
      return // leave the file for another try
    }
  }
  renameSync(file, `${file}.imported`)
}
