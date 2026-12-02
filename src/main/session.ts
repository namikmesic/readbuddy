// The book's conversation: storing turns, and turning them back into API messages.
//
// A user turn stores two things: the question as typed (for the chat UI), and
// `content`, the exact text Claude was sent (page text, passage, location,
// question). Replaying `content` byte for byte keeps the conversation an
// unchanged prefix from request to request, which is what makes prompt caching
// work across a long session.

import type Anthropic from '@anthropic-ai/sdk'
import { app } from 'electron'
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { Anchor, Turn } from '../shared/api'
import { getDb } from './db'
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
  ...(r.anchor ? { anchor: JSON.parse(r.anchor) as Anchor } : {})
})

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
  }
): number {
  const result = getDb()
    .prepare(
      'INSERT INTO turns (book_id, role, created_at, text, action, anchor, content, pages_sent, recalled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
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
      t.recalled?.length ? JSON.stringify(t.recalled) : null
    )
  return Number(result.lastInsertRowid)
}

export function finishAnswer(id: number, text: string, error?: string): void {
  getDb().prepare('UPDATE turns SET text = ?, error = ? WHERE id = ?').run(text, error ?? null, id)
}

export function deleteTurns(bookId: string, ids: number[]): void {
  const stmt = getDb().prepare('DELETE FROM turns WHERE book_id = ? AND id = ?')
  for (const id of ids) stmt.run(bookId, id)
}

/** Pages whose text is already in the live conversation (so it isn't sent twice). */
export function pagesInWindow(bookId: string): Set<number> {
  const rows = getDb()
    .prepare("SELECT pages_sent FROM turns WHERE book_id = ? AND role = 'user' AND in_window = 1 AND pages_sent IS NOT NULL")
    .all(bookId) as unknown as { pages_sent: string }[]
  return new Set(rows.flatMap((r) => JSON.parse(r.pages_sent) as number[]))
}

/** The live conversation as API messages, oldest first, up to (not including) `beforeId`. */
export function apiMessages(bookId: string, beforeId: number): Anthropic.Beta.BetaMessageParam[] {
  const rows = getDb()
    .prepare('SELECT * FROM turns WHERE book_id = ? AND in_window = 1 AND id < ? ORDER BY id')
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
  for (const r of rows) {
    if (r.role === 'user') out.push({ role: 'user', content: r.content ?? r.text })
    // Failed or empty answers are left out; two user messages in a row are fine.
    else if (r.text.trim()) out.push({ role: 'assistant', content: r.text })
  }
  return out
}

// --- One-time import of the old per-passage threads (JSON files) ---------------------

interface LegacyThread {
  createdAt: number
  anchor: { page: number; text: string; rects: Anchor['rects'] }
  messages: { role: 'user' | 'assistant'; text: string; action?: string; error?: string }[]
}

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
      db.exec('BEGIN')
      for (const t of threads) {
        const anchor: Anchor = { kind: 'selection', pages: [t.anchor.page], text: t.anchor.text, rects: t.anchor.rects }
        for (const m of t.messages) {
          if (m.role === 'user') {
            const content = `I selected this passage on page ${t.anchor.page}:\n<passage>\n${t.anchor.text}\n</passage>\n\n${m.text}`
            insertTurn(bookId, { role: 'user', text: m.text, action: m.action, anchor, content, pagesSent: [] })
          } else {
            const id = insertTurn(bookId, { role: 'assistant', text: m.text })
            if (m.error) finishAnswer(id, m.text, m.error)
          }
        }
      }
      db.exec('COMMIT')
    } catch {
      try {
        db.exec('ROLLBACK')
      } catch {
        // nothing to roll back
      }
      return // leave the file for another try
    }
  }
  renameSync(file, `${file}.imported`)
}
