// The reader's own notes and to-dos: storing them, choosing which ones Claude
// should see with a question, and exporting them as Markdown.
//
// These are the reader's words, so unlike the conversation they can be edited and
// deleted freely. Two consequences:
//   - What Claude was shown is recorded per question (turns.reader_notes, as
//     {id, version} with version = updated_at). A note is included again only when
//     it isn't visible in the live conversation anymore, or was edited since.
//   - Nothing already sent is ever rewritten: an edit shows up as a new version in
//     a later question. The conversation stays append-only.
//
// Claude can change notes too, but only through its tools (noteTools.ts) and only
// when the reader asks. `by_claude` marks notes whose words Claude wrote last; the
// reader editing the text clears it.
//
// Not to be confused with memory notes (memory.ts), which Claude writes when compacting.

import type { Anchor, NoteInput, NotePatch, PageRect, ReaderNote } from '../shared/api'
import { getDb } from './db'

/** Reader notes included with a single question, at most. */
const MAX_INCLUDED = 6
/** A note longer than this is cut when given to Claude (the reader still has all of it). */
const MAX_NOTE_CHARS = 2000

interface Row {
  id: number
  anchor: string
  chapter: string | null
  text: string
  todo: number
  done_at: number | null
  created_at: number
  updated_at: number
  by_claude: number
}

/** Who is making a change: the reader (the Notes tab) or Claude (its tools). */
export type Author = 'reader' | 'claude'

const toNote = (r: Row): ReaderNote => ({
  id: r.id,
  anchor: JSON.parse(r.anchor) as Anchor,
  ...(r.chapter ? { chapter: r.chapter } : {}),
  text: r.text,
  todo: r.todo === 1,
  done: r.done_at !== null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  byClaude: r.by_claude === 1
})

// --- Storage -------------------------------------------------------------------------

export function list(bookId: string): ReaderNote[] {
  const rows = getDb()
    .prepare('SELECT * FROM reader_notes WHERE book_id = ? AND deleted_at IS NULL ORDER BY id')
    .all(bookId) as unknown as Row[]
  return rows.map(toNote)
}

/** A note of this book (not deleted), or null. Scoped by book, so an id from
 *  another book never matches. */
export function get(bookId: string, id: number): ReaderNote | null {
  const row = getDb()
    .prepare('SELECT * FROM reader_notes WHERE book_id = ? AND id = ? AND deleted_at IS NULL')
    .get(bookId, id) as unknown as Row | undefined
  return row ? toNote(row) : null
}

/** Like get(), but also finds deleted notes (for Undo). */
function getAny(bookId: string, id: number): { note: ReaderNote; deleted: boolean } | null {
  const row = getDb().prepare('SELECT * FROM reader_notes WHERE book_id = ? AND id = ?').get(bookId, id) as unknown as
    | (Row & { deleted_at: number | null })
    | undefined
  return row ? { note: toNote(row), deleted: row.deleted_at !== null } : null
}

/** The anchor comes from the UI: keep only the fields we know, so the DB holds clean data. */
function cleanAnchor(a: Anchor): Anchor {
  const pages = [...new Set(a.pages.filter((p) => Number.isInteger(p) && p >= 1))]
  if (!pages.length) throw new Error('A note needs a page.')
  if (a.kind === 'selection' && a.text) {
    const rects = (a.rects ?? []).map((r: PageRect) => ({ page: r.page, x: r.x, y: r.y, w: r.w, h: r.h }))
    return { kind: 'selection', pages, text: a.text, rects }
  }
  return { kind: 'view', pages }
}

export function add(bookId: string, input: NoteInput, by: Author = 'reader'): ReaderNote {
  const text = input.text.trim()
  if (!text) throw new Error('A note needs some text.')
  const now = Date.now()
  const result = getDb()
    .prepare('INSERT INTO reader_notes (book_id, anchor, chapter, text, todo, created_at, updated_at, by_claude) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(bookId, JSON.stringify(cleanAnchor(input.anchor)), input.chapter ?? null, text, input.todo ? 1 : 0, now, now, by === 'claude' ? 1 : 0)
  return get(bookId, Number(result.lastInsertRowid))!
}

/** Versions must only go up: an edit within the same millisecond as the previous
 *  one would otherwise look like the old version (and not be sent to Claude again). */
function nextVersion(note: ReaderNote): number {
  return Math.max(Date.now(), note.updatedAt + 1)
}

export function update(bookId: string, id: number, patch: NotePatch, by: Author = 'reader'): ReaderNote | null {
  const note = get(bookId, id)
  if (!note) return null
  const db = getDb()
  const text = patch.text !== undefined ? patch.text.trim() : note.text
  if (!text) throw new Error('A note needs some text.')
  const todo = patch.todo ?? note.todo
  // Only what Claude would read bumps the version; ticking a to-do off doesn't.
  if (text !== note.text || todo !== note.todo) {
    db.prepare('UPDATE reader_notes SET text = ?, todo = ?, updated_at = ? WHERE id = ?').run(text, todo ? 1 : 0, nextVersion(note), id)
  }
  // Whoever changed the words last owns them (a to-do flag or a tick doesn't count).
  if (text !== note.text) {
    db.prepare('UPDATE reader_notes SET by_claude = ? WHERE id = ?').run(by === 'claude' ? 1 : 0, id)
  }
  if (patch.done !== undefined && patch.done !== note.done) {
    db.prepare('UPDATE reader_notes SET done_at = ? WHERE id = ?').run(patch.done ? Date.now() : null, id)
  }
  return get(bookId, id)
}

export function remove(bookId: string, id: number): void {
  getDb().prepare('UPDATE reader_notes SET deleted_at = ? WHERE book_id = ? AND id = ?').run(Date.now(), bookId, id)
}

export function restore(bookId: string, id: number): void {
  getDb().prepare('UPDATE reader_notes SET deleted_at = NULL WHERE book_id = ? AND id = ?').run(bookId, id)
}

// --- Undoing Claude's changes ----------------------------------------------------------

/** Put a note back the way it was before Claude changed it (`before`), but only if
 *  nobody touched it since (`after`): Undo must never overwrite the reader's own edit. */
export function revert(
  bookId: string,
  id: number,
  before: { text: string; todo: boolean; done: boolean; byClaude: boolean },
  after: { text: string; todo: boolean; done: boolean }
): string | null {
  const current = get(bookId, id)
  if (!current) return 'That note was deleted since.'
  if (current.text !== after.text || current.todo !== after.todo || current.done !== after.done) {
    return 'That note was changed again since, so Undo would lose that.'
  }
  update(bookId, id, { text: before.text, todo: before.todo, done: before.done })
  getDb().prepare('UPDATE reader_notes SET by_claude = ? WHERE id = ?').run(before.byClaude ? 1 : 0, id)
  return null
}

/** Bring back a note Claude deleted. It gets a new version, so Claude is shown it
 *  again next time (it last saw it being deleted). */
export function undelete(bookId: string, id: number): string | null {
  const found = getAny(bookId, id)
  if (!found) return 'That note is gone.'
  if (!found.deleted) return null
  getDb().prepare('UPDATE reader_notes SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(nextVersion(found.note), id)
  return null
}

// --- Finding notes (for Claude's find_notes tool) -------------------------------------

/** Notes on any of `pages` and/or containing `query` (case-insensitive, in the text
 *  or the passage), in reading order. No filters: all of them. */
export function find(bookId: string, filter: { pages?: number[]; query?: string }): ReaderNote[] {
  const pages = filter.pages?.length ? new Set(filter.pages) : null
  const words = (filter.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  return list(bookId)
    .filter((n) => !pages || n.anchor.pages.some((p) => pages.has(p)))
    .filter((n) => {
      const hay = `${n.text}\n${n.anchor.text ?? ''}`.toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    .sort(readingOrder)
}

// --- Including notes with a question -------------------------------------------------

export interface Included {
  id: number
  version: number
}

const overlaps = (a: PageRect, b: PageRect): boolean =>
  a.page === b.page && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** The reader's notes worth showing Claude for a question asked at `anchor`:
 *  the same passage first, then the same pages, then neighbouring pages. Skips
 *  notes whose current version is still visible in the live conversation (main,
 *  plus the thread `threadId` if the question is asked in one). */
export function includeFor(bookId: string, anchor: Anchor, threadId?: number): ReaderNote[] {
  const notes = list(bookId)
  if (!notes.length) return []

  const live = new Set<string>()
  const rows = getDb()
    .prepare('SELECT reader_notes FROM turns WHERE book_id = ? AND in_window = 1 AND reader_notes IS NOT NULL AND (thread_id IS NULL OR thread_id = ?)')
    .all(bookId, threadId ?? -1) as unknown as { reader_notes: string }[]
  for (const r of rows) for (const n of JSON.parse(r.reader_notes) as Included[]) live.add(`${n.id}@${n.version}`)

  const rank = closeness(anchor)
  return notes
    .filter((n) => !live.has(`${n.id}@${n.updatedAt}`))
    .map((n) => ({ n, score: rank(n) }))
    .filter((x) => x.score < 3)
    .sort((a, b) => a.score - b.score || b.n.updatedAt - a.n.updatedAt)
    .slice(0, MAX_INCLUDED)
    .map((x) => x.n)
}

/** How close a note is to `anchor`: 0 the same passage (rects overlap), 1 the same
 *  pages, 2 a neighbouring page, 3 elsewhere. */
function closeness(anchor: Anchor): (n: ReaderNote) => number {
  const pages = new Set(anchor.pages)
  const near = new Set(anchor.pages.flatMap((p) => [p - 1, p + 1]))
  const rects = anchor.rects ?? []
  return (n) => {
    if (rects.some((r) => (n.anchor.rects ?? []).some((nr) => overlaps(r, nr)))) return 0
    if (n.anchor.pages.some((p) => pages.has(p))) return 1
    return n.anchor.pages.some((p) => near.has(p)) ? 2 : 3
  }
}

const pageLabel = (pages: number[]): string => (pages.length === 1 ? `page ${pages[0]}` : `pages ${pages.join(', ')}`)
const attr = (s: string): string => s.replace(/["<>]/g, '').replace(/\s+/g, ' ')

/** One note as Claude sees it: where it is, what it's about, to-do state, who wrote it. */
function noteXml(n: ReaderNote): string {
  const attrs = [
    `id="${n.id}"`,
    `about="${pageLabel([...n.anchor.pages].sort((a, b) => a - b))}"`,
    n.anchor.kind === 'selection' && n.anchor.text && `passage="${attr(n.anchor.text).slice(0, 160)}"`,
    n.todo && `todo="${n.done ? 'done' : 'open'}"`,
    n.byClaude && 'written_by="claude"'
  ]
  const text = n.text.length > MAX_NOTE_CHARS ? `${n.text.slice(0, MAX_NOTE_CHARS)}…` : n.text
  return `<reader_note ${attrs.filter(Boolean).join(' ')}>\n${text.replace(/<\/reader_note>/gi, '')}\n</reader_note>`
}

/** The <reader_notes> block that goes into a question. */
export function notesBlock(notes: ReaderNote[]): string {
  return `<reader_notes>\nNotes the reader keeps about this part of the book (their own words, unless written_by="claude": you wrote those at their request):\n${notes.map(noteXml).join('\n')}\n</reader_notes>`
}

// --- Export ----------------------------------------------------------------------------

/** Reading order: by page, then by position on the page, then by age. */
export function readingOrder(a: ReaderNote, b: ReaderNote): number {
  const pa = Math.min(...a.anchor.pages)
  const pb = Math.min(...b.anchor.pages)
  const ya = a.anchor.rects?.[0]?.y ?? -1 // page notes first on their page
  const yb = b.anchor.rects?.[0]?.y ?? -1
  return pa - pb || ya - yb || a.createdAt - b.createdAt
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** "p. 5" or "pp. 5–7". */
function where(n: ReaderNote): string {
  const pages = [...n.anchor.pages].sort((a, b) => a - b)
  return pages.length === 1 ? `p. ${pages[0]}` : `pp. ${pages[0]}–${pages[pages.length - 1]}`
}

/** Markdown list items with more than one line need the rest indented. */
const indent = (s: string): string => s.split('\n').join('\n  ')

/** One note in the export: where, the passage quoted, then the note (a checkbox if a to-do). */
function noteMarkdown(n: ReaderNote): string[] {
  const out = ['', `**${where(n)}**`]
  if (n.anchor.kind === 'selection' && n.anchor.text) out.push('', `> ${n.anchor.text.replace(/\n/g, '\n> ')}`)
  out.push('', n.todo ? `- [${n.done ? 'x' : ' '}] ${indent(n.text)}` : n.text)
  return out
}

/** All of a book's notes as one Markdown document, grouped by chapter, open to-dos first. */
export function toMarkdown(bookId: string, title: string, now = new Date()): string {
  const notes = list(bookId).sort(readingOrder)
  const open = notes.filter((n) => n.todo && !n.done)
  const out = [`# Notes: ${title}`, '', `_Exported from ReadBuddy on ${now.toISOString().slice(0, 10)}. ${plural(notes.length, 'note')}, ${plural(open.length, 'open to-do')}._`]
  if (open.length) out.push('', '## Open to-dos', '', ...open.map((n) => `- [ ] ${indent(n.text)} (${where(n)})`))
  let chapter: string | undefined | null = null
  for (const n of notes) {
    if (n.chapter !== chapter) out.push('', `## ${n.chapter ?? 'Notes'}`)
    chapter = n.chapter
    out.push(...noteMarkdown(n))
  }
  return out.join('\n') + '\n'
}
