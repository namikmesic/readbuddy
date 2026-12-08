// Memory: how a book's conversation can outgrow Claude's context window without
// being forgotten.
//
// Compaction (when the live conversation gets big, or on request):
//   1. Take the oldest exchanges (a question plus its answer), keeping the most
//      recent ones live.
//   2. Group them by anchor: the passage they were about, or the set of pages
//      on screen. Grouping is exact, because every question was tagged when asked.
//   3. One request to Claude merges each group into that anchor's note (one
//      evolving note per anchor, never a pile of duplicates) and updates a short
//      running summary of the whole conversation.
//   4. Save notes, mark those turns as out of the window, in one transaction.
//
// What the summarizer sees: the questions as typed and the answers. Never the page
// text or recalled notes that were injected into questions, so recalled memory is
// never summarized back into memory (no snowball).
//
// Recall (before each question): notes for the same passage, the same pages, then
// neighbouring pages are injected into the question, unless they're already in
// the live conversation.
//
// Side threads live and die with the main question they follow up on: their
// exchanges are compacted once that question isn't among the ones kept live, and
// grouped by anchor like any other exchange, so they land in the same note.

import type Anthropic from '@anthropic-ai/sdk'
import type { DatabaseSync } from 'node:sqlite'
import type { Anchor } from '../shared/api'
import { getDb, inTransaction } from './db'

/** Compact when a request's prompt grows past this many tokens. */
export const COMPACT_AT_TOKENS = Number(process.env['READBUDDY_COMPACT_AT']) || 100_000
/** After compacting, keep roughly this much of the recent conversation live (characters ≈ 4 per token). */
const KEEP_CHARS = Number(process.env['READBUDDY_KEEP_CHARS']) || 40_000 * 4
/** Notes recalled into a single question, at most. */
const MAX_RECALLED = 5

export interface NoteRow {
  id: number
  key: string
  kind: 'passage' | 'pages'
  pages: string
  passage: string | null
  rects: string | null
  note: string
  source_turns: string
  updated_at: number
}

/** Which note an anchor belongs to. */
export function anchorKey(anchor: Anchor): { key: string; kind: 'passage' | 'pages' } {
  const pages = [...new Set(anchor.pages)].sort((a, b) => a - b)
  if (anchor.kind === 'selection' && anchor.text) {
    return { key: `passage:${pages[0]}:${hash(anchor.text)}`, kind: 'passage' }
  }
  return { key: `pages:${pages.join('-')}`, kind: 'pages' }
}

/** A small stable string hash (FNV-1a), to tell passages on the same page apart. */
function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

// --- Recall ----------------------------------------------------------------------

export interface Recalled {
  id: number
  version: number
  pages: number[]
  passage?: string
  note: string
}

/** Notes worth reminding Claude of for a question asked at `anchor` (in thread `threadId`, if any). */
export function recallFor(bookId: string, anchor: Anchor, threadId?: number): Recalled[] {
  const db = getDb()
  const notes = db.prepare('SELECT * FROM notes WHERE book_id = ?').all(bookId) as unknown as NoteRow[]
  if (!notes.length) return []

  // Notes already recalled somewhere in the live conversation (same version) are
  // still visible to Claude: don't repeat them. In a thread, Claude sees the main
  // conversation and the thread; other threads don't count.
  const live = new Set<string>()
  const rows = db
    .prepare('SELECT recalled FROM turns WHERE book_id = ? AND in_window = 1 AND recalled IS NOT NULL AND (thread_id IS NULL OR thread_id = ?)')
    .all(bookId, threadId ?? -1) as unknown as { recalled: string }[]
  for (const r of rows) for (const n of JSON.parse(r.recalled) as Recalled[]) live.add(`${n.id}@${n.version}`)

  const here = anchorKey(anchor).key
  const pages = new Set(anchor.pages)
  const near = new Set(anchor.pages.flatMap((p) => [p - 1, p + 1]))
  const scored = notes
    .filter((n) => !live.has(`${n.id}@${n.updated_at}`))
    .map((n) => {
      const np = JSON.parse(n.pages) as number[]
      // 0: the same passage, 1: the same pages, 2: a neighbouring page.
      const score = n.key === here ? 0 : np.some((p) => pages.has(p)) ? 1 : np.some((p) => near.has(p)) ? 2 : 3
      return { n, np, score }
    })
    .filter((x) => x.score < 3)
    .sort((a, b) => a.score - b.score || b.n.updated_at - a.n.updated_at)
    .slice(0, MAX_RECALLED)

  return scored.map(({ n, np }) => ({
    id: n.id,
    version: n.updated_at,
    pages: np,
    ...(n.passage ? { passage: n.passage } : {}),
    note: n.note
  }))
}

/** The <memory> block that goes into a question. */
export function memoryBlock(recalled: Recalled[]): string {
  const label = (pages: number[]): string => (pages.length === 1 ? `page ${pages[0]}` : `pages ${pages.join(', ')}`)
  const notes = recalled.map((r) => {
    const about = r.passage ? ` passage="${r.passage.replace(/["<>]/g, '').slice(0, 160)}"` : ''
    return `<note about="${label(r.pages)}"${about}>\n${r.note}\n</note>`
  })
  return `<memory>\nNotes from earlier in our conversation about this part of the book (older messages were compacted into these):\n${notes.join('\n')}\n</memory>`
}

// --- Compaction ------------------------------------------------------------------

interface TurnRow {
  id: number
  role: 'user' | 'assistant'
  text: string
  action: string | null
  anchor: string | null
  content: string | null
  thread_id: number | null
  /** Answers that used tools: the API messages (tool calls and results count toward size). */
  blocks: string | null
}

interface Exchange {
  question: TurnRow
  answers: TurnRow[]
  anchor: Anchor
  /** Null in the main conversation; otherwise the main question the thread follows up on. */
  threadId: number | null
}

/** What compaction must leave alone. */
export interface Keep {
  /** The thread a question is being asked in right now (stays live). */
  thread?: number
  /** Answers still streaming (they look unanswered, but aren't failed). */
  streaming: Set<number>
}

const SUMMARIZER_SYSTEM = `You maintain the memory of a reading companion. A reader has a long conversation with an AI about a book. Older parts of that conversation are being moved out of the AI's context into notes, one note per place in the book (a passage the reader selected, or pages they were viewing).

For each group you receive, write the updated note for that place:
- Merge the existing note (if any) with the new exchanges into one note. Don't repeat yourself; keep what still matters.
- Capture what the reader asked, what was explained (key facts, definitions, worked examples, numbers), what clicked (analogies that worked, explanations they found clearer), and anything left open or confusing.
- Write it so the AI can pick up naturally next time the reader is here. Be concise: usually 60–180 words, plain text or short bullet lists.

Also update the conversation summary: a short overview (under 150 words) of the whole conversation so far, merging the existing summary with the new exchanges. Cover the reader's goals, their level, how they like explanations, and the main threads. Not a list of every question.

Return every group key exactly as given.`

/** Live exchanges (a question and its answers), oldest first, main conversation and
 *  threads mixed. Threads interleave with the main conversation by id, so an answer
 *  belongs to the latest question *of its own conversation*. */
function liveExchanges(bookId: string): Exchange[] {
  const rows = getDb()
    .prepare('SELECT id, role, text, action, anchor, content, thread_id, blocks FROM turns WHERE book_id = ? AND in_window = 1 ORDER BY id')
    .all(bookId) as unknown as TurnRow[]
  const exchanges: Exchange[] = []
  const latest = new Map<number | null, Exchange>()
  for (const r of rows) {
    if (r.role === 'user') {
      const anchor = r.anchor ? (JSON.parse(r.anchor) as Anchor) : ({ kind: 'view', pages: [1] } as Anchor)
      const e: Exchange = { question: r, answers: [], anchor, threadId: r.thread_id }
      exchanges.push(e)
      latest.set(r.thread_id, e)
    } else {
      latest.get(r.thread_id)?.answers.push(r)
    }
  }
  return exchanges
}

/** Main exchanges to compact (everything but the `keep` most recent), plus thread
 *  exchanges whose main question isn't staying live, minus what `keep` protects. */
function select(bookId: string, keepMain: (main: Exchange[]) => number, keep: Keep): Exchange[] {
  const all = liveExchanges(bookId)
  const main = all.filter((e) => e.threadId === null)
  const n = keepMain(main)
  const compactMain = main.slice(0, main.length - n)
  const liveRoots = new Set(main.slice(main.length - n).map((e) => e.question.id))
  const compactThreads = all.filter(
    (e) =>
      e.threadId !== null &&
      !liveRoots.has(e.threadId) &&
      e.threadId !== keep.thread &&
      !e.answers.some((a) => keep.streaming.has(a.id))
  )
  return [...compactMain, ...compactThreads].sort((a, b) => a.question.id - b.question.id)
}

/** Only answered exchanges become notes. Failed ones in the compacted range carry
 *  nothing worth keeping: they just leave the window. (A streaming exchange is
 *  always the last one, which both selections keep live.) */
const answered = (e: Exchange): boolean => e.answers.some((a) => a.text.trim())

/** Automatic compaction: keep the last two main exchanges, plus as many more recent
 *  ones as fit in KEEP_CHARS; compact the rest. */
export function selectForAuto(bookId: string, keep: Keep): Exchange[] {
  const size = (e: Exchange): number =>
    (e.question.content ?? e.question.text).length + e.answers.reduce((n, a) => n + (a.blocks ?? a.text).length, 0)
  return select(
    bookId,
    (main) => {
      let n = Math.min(2, main.length)
      let kept = main.slice(main.length - n).reduce((sum, e) => sum + size(e), 0)
      while (n < main.length && kept + size(main[main.length - n - 1]) <= KEEP_CHARS) {
        kept += size(main[main.length - n - 1])
        n++
      }
      return n
    },
    keep
  )
}

/** "Compact now" from the menu: everything except the last main exchange (and its thread). */
export function selectForManual(bookId: string, keep: Keep): Exchange[] {
  return select(bookId, (main) => Math.min(1, main.length), keep)
}

/** Exchanges about one place in the book, and that place's note so far. */
interface Group {
  kind: 'passage' | 'pages'
  anchor: Anchor
  exchanges: Exchange[]
  existing?: NoteRow
}

/** Keeps the summarizer's input well-formed: text can't open or close our tags. */
const esc = (s: string): string => s.replace(/</g, '‹').replace(/>/g, '›')

function exchangeXml(e: Exchange): string {
  const q = e.question.action ? `${e.question.text} [quick action: ${e.question.action}]` : e.question.text
  // Follow-ups from a side thread: the reader dug deeper into an earlier answer.
  const lines = [`<exchange${e.threadId !== null ? ' kind="follow-up"' : ''}>\n<question>${esc(q)}</question>`]
  for (const a of e.answers) if (a.text.trim()) lines.push(`<answer>\n${esc(a.text)}\n</answer>`)
  lines.push('</exchange>')
  return lines.join('\n')
}

function groupXml(key: string, g: Group): string {
  const pages = [...new Set(g.anchor.pages)].sort((a, b) => a - b).join(', ')
  const lines = [`<group key="${key}" kind="${g.kind}" pages="${pages}">`]
  if (g.kind === 'passage' && g.anchor.text) lines.push(`<passage>${esc(g.anchor.text)}</passage>`)
  lines.push(g.existing ? `<existing_note>\n${esc(g.existing.note)}\n</existing_note>` : '<existing_note>(none)</existing_note>')
  lines.push(...g.exchanges.map(exchangeXml), '</group>')
  return lines.join('\n')
}

/** The summarizer's input: each group's place, existing note, and exchanges.
 *  Questions as typed, never `content` (which holds injected pages and memory). */
function summarizerPrompt(title: string, summary: string | null, groups: Map<string, Group>): string {
  return [
    `<book title="${esc(title)}">`,
    summary ? `<conversation_summary>\n${esc(summary)}\n</conversation_summary>` : '<conversation_summary>(none yet)</conversation_summary>',
    ...[...groups].map(([key, g]) => groupXml(key, g)),
    '</book>'
  ].join('\n\n')
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['notes', 'summary'],
  properties: {
    notes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'note'],
        properties: { key: { type: 'string' }, note: { type: 'string' } }
      }
    },
    summary: { type: 'string' }
  }
}

const turnIdsOf = (list: Exchange[]): number[] => list.flatMap((e) => [e.question.id, ...e.answers.map((a) => a.id)])

/** Group exchanges by their place (anchor key), each with that place's existing note. */
function groupByPlace(db: DatabaseSync, bookId: string, exchanges: Exchange[]): Map<string, Group> {
  const existingNote = db.prepare('SELECT * FROM notes WHERE book_id = ? AND key = ?')
  const groups = new Map<string, Group>()
  for (const e of exchanges) {
    const { key, kind } = anchorKey(e.anchor)
    let group = groups.get(key)
    if (!group) {
      const existing = existingNote.get(bookId, key) as unknown as NoteRow | undefined
      group = { kind, anchor: e.anchor, exchanges: [], ...(existing ? { existing } : {}) }
      groups.set(key, group)
    }
    group.exchanges.push(e)
  }
  return groups
}

/** One Claude call: a note per group and the updated running summary. Throws unless
 *  every group came back with a note (then nothing changes; try again later). */
async function summarize(
  client: Anthropic,
  model: string,
  prompt: string,
  keys: Iterable<string>
): Promise<{ notes: Map<string, string>; summary: string }> {
  const response = await client.beta.messages.create({
    model,
    max_tokens: 16000,
    system: SUMMARIZER_SYSTEM,
    messages: [{ role: 'user', content: prompt }],
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default'
  })
  if (response.stop_reason === 'refusal') throw new Error('The summarizer declined to write notes.')
  if (response.stop_reason === 'max_tokens') throw new Error('The notes were cut off (too long).')
  const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
  const result = JSON.parse(text) as { notes: { key: string; note: string }[]; summary: string }
  const notes = new Map(result.notes.map((n) => [n.key, n.note.trim()]))
  for (const key of keys) if (!notes.get(key)) throw new Error(`No note came back for ${key}.`)
  return { notes, summary: result.summary.trim() }
}

/** Write a group's merged note: its pages and source turns grow, its text is replaced. */
function saveNote(db: DatabaseSync, bookId: string, key: string, g: Group, note: string, now: number): void {
  const old = <T>(json: string | undefined): T[] => (json ? (JSON.parse(json) as T[]) : [])
  const sources = [...old<number>(g.existing?.source_turns), ...turnIdsOf(g.exchanges)]
  const pages = [...new Set([...old<number>(g.existing?.pages), ...g.anchor.pages])].sort((a, b) => a - b)
  db.prepare(
    `INSERT INTO notes (book_id, key, kind, pages, passage, rects, note, source_turns, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (book_id, key) DO UPDATE SET
       pages = excluded.pages, note = excluded.note, source_turns = excluded.source_turns, updated_at = excluded.updated_at`
  ).run(
    bookId,
    key,
    g.kind,
    JSON.stringify(pages),
    g.kind === 'passage' ? (g.anchor.text ?? null) : null,
    g.anchor.rects ? JSON.stringify(g.anchor.rects) : null,
    note,
    JSON.stringify(sources),
    now
  )
}

/** Compact `exchanges` into notes with `model`. Returns how many notes were written. */
export async function compactExchanges(
  client: Anthropic,
  model: string,
  bookId: string,
  title: string,
  exchanges: Exchange[]
): Promise<number> {
  const db = getDb()
  const retire = db.prepare('UPDATE turns SET in_window = 0 WHERE book_id = ? AND id = ?')
  const retireAll = (ids: number[]): void => ids.forEach((id) => retire.run(bookId, id))
  const failed = turnIdsOf(exchanges.filter((e) => !answered(e)))
  const useful = exchanges.filter(answered)
  // Nothing answered: just let the failed questions go, no notes to write.
  if (!useful.length) {
    inTransaction(db, () => retireAll(failed))
    return 0
  }

  const groups = groupByPlace(db, bookId, useful)
  const { notes, summary } = await summarize(client, model, summarizerPrompt(title, sessionSummary(bookId), groups), groups.keys())
  const now = Date.now()
  inTransaction(db, () => {
    retireAll(failed)
    for (const [key, g] of groups) {
      saveNote(db, bookId, key, g, notes.get(key)!, now)
      retireAll(turnIdsOf(g.exchanges))
    }
    db.prepare(
      `INSERT INTO session_state (book_id, summary, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (book_id) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at`
    ).run(bookId, summary, now)
  })
  return groups.size
}

/** The running summary, if the conversation has been compacted before. */
export function sessionSummary(bookId: string): string | null {
  const row = getDb().prepare('SELECT summary FROM session_state WHERE book_id = ?').get(bookId) as { summary: string } | undefined
  return row?.summary ?? null
}
