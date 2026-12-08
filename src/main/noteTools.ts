// Claude's tools for the reader's notes: find, add, update, delete.
//
// How tool use works, in short: every request lists these tools (name, description,
// JSON schema of the input). When Claude wants one, its reply ends with
// stop_reason "tool_use" and a tool_use block like
//   { name: "update_note", input: { id: 12, text: "..." } }
// We run it here, against the database, and send the outcome back as a tool_result.
// Claude then carries on (maybe another tool, maybe its answer). The loop lives in
// ai.ts; this file is only "what the tools are" and "what running one does".
//
// Rules that keep the reader's notes theirs:
//   - Claude is told to change notes only when the reader asks (system prompt + the
//     descriptions below). Every change shows up in the chat as a card with Undo.
//   - Ids are checked against the book (readerNotes.get is scoped by book).
//   - Claude's input is untrusted: it's validated here before anything runs. (With
//     eager input streaming the API doesn't validate it for us, and a cut-off input
//     can still parse as a smaller, wrong object.)

import type Anthropic from '@anthropic-ai/sdk'
import type { Anchor, NoteChange, ReaderNote, UndoResult } from '../shared/api'
import * as readerNotes from './readerNotes'
import * as session from './session'

/** Notes returned by one find_notes call, at most. */
const MAX_FOUND = 40

// --- Definitions ----------------------------------------------------------------------
// Sent with every request, so they must never change between requests of a book's
// conversation: the tool list is part of the cached prefix (and of what thinking
// blocks are bound to). Treat edits here like a system prompt change.

const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[]): Anthropic.Beta.BetaTool => ({
  name,
  description,
  // strict: the API constrains Claude's input to the schema.
  strict: true,
  // Stream the input as it's written (no buffering on the server). We validate it ourselves.
  eager_input_streaming: true,
  input_schema: { type: 'object', additionalProperties: false, properties, required }
})

export const NOTE_TOOLS: Anthropic.Beta.BetaTool[] = [
  tool(
    'find_notes',
    "Search the reader's own notes and to-dos in this book. Use it to find the note the reader means before you update or delete it (you need its id), or when they ask what notes they have. Filter by pages, by words in the note or its passage, or both; with no filter it returns all notes. Notes shown to you in <reader_notes> already carry their id.",
    {
      pages: { type: 'array', items: { type: 'integer' }, description: 'Only notes on any of these page numbers.' },
      query: { type: 'string', description: 'Only notes containing all of these words (case-insensitive), in the note text or the passage it is about.' }
    },
    []
  ),
  tool(
    'add_note',
    "Add a note or to-do to the reader's notes. Only when the reader asks you to (\"add a note\", \"make this a to-do\", \"remind me to…\"). Write it the way the reader would: short, in their voice, about the book. By default it's attached to where they asked (their selected passage, or the pages they're looking at).",
    {
      text: { type: 'string', description: 'The note itself (plain text).' },
      todo: { type: 'boolean', description: 'true for a to-do (gets a checkbox), false for a plain note.' },
      place: {
        type: 'string',
        enum: ['question', 'page'],
        description: '"question": attach it to where the reader asked (their passage or pages). "page": attach it to the page given in `page`.'
      },
      page: { type: 'integer', description: 'With place "page": the page number.' }
    },
    ['text', 'todo', 'place']
  ),
  tool(
    'update_note',
    "Change one of the reader's notes: its text, whether it's a to-do, or tick a to-do done/undone. Only when the reader asks. Give just the fields to change. When rewriting, keep what the reader wrote unless they asked you to change it.",
    {
      id: { type: 'integer', description: 'The note id (from <reader_notes> or find_notes).' },
      text: { type: 'string', description: 'The new text (replaces the old one).' },
      todo: { type: 'boolean', description: 'Make it a to-do (true) or a plain note (false).' },
      done: { type: 'boolean', description: 'Tick the to-do done (true) or open it again (false).' }
    },
    ['id']
  ),
  tool(
    'delete_note',
    "Delete one of the reader's notes. Only when the reader clearly asks for that note to go. The reader can undo it.",
    { id: { type: 'integer', description: 'The note id (from <reader_notes> or find_notes).' } },
    ['id']
  )
]

// --- Validating input -----------------------------------------------------------------

type Input = Record<string, unknown>

class InvalidInput extends Error {}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)

function only(input: Input, allowed: string[]): void {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new InvalidInput(`unknown field "${key}"`)
}
function int(input: Input, key: string, required: boolean): number | undefined {
  const v = input[key]
  if (v === undefined && !required) return undefined
  if (!isInt(v)) throw new InvalidInput(`"${key}" must be an integer`)
  return v
}
function str(input: Input, key: string, required: boolean): string | undefined {
  const v = input[key]
  if (v === undefined && !required) return undefined
  if (typeof v !== 'string') throw new InvalidInput(`"${key}" must be a string`)
  return v
}
function bool(input: Input, key: string, required: boolean): boolean | undefined {
  const v = input[key]
  if (v === undefined && !required) return undefined
  if (typeof v !== 'boolean') throw new InvalidInput(`"${key}" must be true or false`)
  return v
}

// --- Running a tool -------------------------------------------------------------------

/** What a tool needs to know about the question being answered. */
export interface ToolContext {
  bookId: string
  /** Where the reader asked (for add_note's place "question"). */
  anchor: Anchor
  /** Chapter of that place, if known. */
  chapter?: string
}

export interface ToolOutcome {
  /** The tool_result's text. */
  content: string
  isError: boolean
  /** A change to show in the chat (with Undo). */
  change?: NoteChange
  /** Notes (with their version) whose current text is now visible to Claude in this result. */
  seen: readonly ReaderNote[]
  /** For the reader: one line about what happened, and optional details. */
  summary: string
  detail?: string
}

/** While Claude is still writing a call: what the chat shows. */
export function runningLabel(name: string): string {
  return (
    { find_notes: 'Searching your notes…', add_note: 'Adding a note…', update_note: 'Changing a note…', delete_note: 'Deleting a note…' }[name] ??
    `Using ${name}…`
  )
}

const FAILED: Record<string, string> = {
  find_notes: "Couldn't search your notes",
  add_note: "Couldn't add a note",
  update_note: "Couldn't change a note",
  delete_note: "Couldn't delete a note"
}

const pagesLabel = (pages: number[]): string => {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  return sorted.length === 1 ? `p. ${sorted[0]}` : `pp. ${sorted.join(', ')}`
}
const short = (s: string, n = 70): string => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

/** How a note looks to Claude in a tool result. */
const forClaude = (n: ReaderNote): Record<string, unknown> => ({
  id: n.id,
  pages: [...n.anchor.pages].sort((a, b) => a - b),
  ...(n.anchor.kind === 'selection' && n.anchor.text ? { passage: n.anchor.text.slice(0, 200) } : {}),
  ...(n.chapter ? { chapter: n.chapter } : {}),
  ...(n.todo ? { todo: n.done ? 'done' : 'open' } : {}),
  ...(n.byClaude ? { written_by: 'claude' } : {}),
  text: n.text
})

const state = (n: ReaderNote): { text: string; todo: boolean; done: boolean } => ({ text: n.text, todo: n.todo, done: n.done })
const json = (v: unknown): string => JSON.stringify(v)

/** The fields that are set (optional tool inputs arrive as undefined when left out). */
const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>

/** A problem Claude can fix (no such note, nothing to change): told in plain words. */
class ToolFailure extends Error {}

const noSuchNote = (id: number): ToolFailure => new ToolFailure(`There's no note with id ${id} in this book. Use find_notes to look it up.`)

// --- The tools ------------------------------------------------------------------------
// Each validates its input (InvalidInput: doesn't match the schema; ToolFailure: valid,
// but can't be done) and returns the outcome of a call that worked.

type Handler = (ctx: ToolContext, input: Input) => ToolOutcome

function findNotes(ctx: ToolContext, input: Input): ToolOutcome {
  only(input, ['pages', 'query'])
  const pages = input['pages']
  if (pages !== undefined && !(Array.isArray(pages) && pages.every(isInt))) throw new InvalidInput('"pages" must be a list of integers')
  const query = str(input, 'query', false)
  const found = readerNotes.find(ctx.bookId, defined({ pages: pages as number[] | undefined, query: query || undefined }))
  const shown = found.slice(0, MAX_FOUND)
  const filters = [query ? `for “${short(query, 40)}”` : '', pages?.length ? `on ${pagesLabel(pages as number[])}` : ''].filter(Boolean).join(' ')
  const more = found.length - shown.length
  return {
    content: json({ count: found.length, notes: shown.map(forClaude), ...(more > 0 ? { more } : {}) }),
    isError: false,
    seen: shown,
    summary: `${filters ? `Searched your notes ${filters}` : 'Looked through all your notes'}: ${found.length === 0 ? 'none found' : `${found.length} found`}`,
    ...(shown.length ? { detail: shown.map((n) => `${pagesLabel(n.anchor.pages)} · ${short(n.text)}`).join('\n') } : {})
  }
}

/** Where add_note puts the note: where the reader asked, or a page Claude names. */
function placeFor(ctx: ToolContext, place: string | undefined, page: number | undefined): { anchor: Anchor; chapter?: string } {
  if (place === 'question') return defined({ anchor: ctx.anchor, chapter: ctx.chapter }) as { anchor: Anchor; chapter?: string }
  if (place !== 'page') throw new InvalidInput('"place" must be "question" or "page"')
  if (page === undefined || page < 1) throw new ToolFailure('With place "page", give a page number (1 or more).')
  // Same page as the question: same chapter. Otherwise we don't know it here.
  const chapter = ctx.anchor.pages.includes(page) ? ctx.chapter : undefined
  return defined({ anchor: { kind: 'view', pages: [page] } as Anchor, chapter }) as { anchor: Anchor; chapter?: string }
}

function addNote(ctx: ToolContext, input: Input): ToolOutcome {
  only(input, ['text', 'todo', 'place', 'page'])
  const text = str(input, 'text', true)!.trim()
  const todo = bool(input, 'todo', true)!
  const place = str(input, 'place', true)
  const page = int(input, 'page', false)
  if (!text) throw new ToolFailure('The note needs some text.')
  const where = placeFor(ctx, place, page)
  const note = readerNotes.add(ctx.bookId, { ...where, text, todo }, 'claude')
  return {
    content: json({ added: forClaude(note) }),
    isError: false,
    change: { action: 'added', noteId: note.id, pages: note.anchor.pages, after: state(note) },
    seen: [note],
    summary: `Added a ${note.todo ? 'to-do' : 'note'} on ${pagesLabel(note.anchor.pages)}`
  }
}

function updateNote(ctx: ToolContext, input: Input): ToolOutcome {
  only(input, ['id', 'text', 'todo', 'done'])
  const id = int(input, 'id', true)!
  const fields = defined({ text: str(input, 'text', false), todo: bool(input, 'todo', false), done: bool(input, 'done', false) })
  if (!Object.keys(fields).length) throw new ToolFailure('Nothing to change: give text, todo or done.')
  if (fields.text !== undefined && !fields.text.trim()) throw new ToolFailure("The text can't be empty. To remove a note, use delete_note.")
  const before = readerNotes.get(ctx.bookId, id)
  if (!before) throw noSuchNote(id)
  if (fields.done !== undefined && !(fields.todo ?? before.todo)) throw new ToolFailure('Only a to-do can be ticked done. Set todo: true as well to make it one.')
  const after = readerNotes.update(ctx.bookId, id, fields, 'claude')!
  const where = pagesLabel(after.anchor.pages)
  if (after.text === before.text && after.todo === before.todo && after.done === before.done) {
    // A no-op: tell Claude, show it quietly, and there's nothing to undo.
    return {
      content: json({ updated: forClaude(after), note: 'Nothing changed: it already looked like that.' }),
      isError: false,
      seen: [after],
      summary: `The note on ${where} already looked like that`,
      detail: short(after.text, 200)
    }
  }
  return {
    content: json({ updated: forClaude(after) }),
    isError: false,
    change: { action: 'updated', noteId: id, pages: after.anchor.pages, before: { ...state(before), byClaude: before.byClaude }, after: state(after) },
    seen: [after],
    summary: `Changed the note on ${where}`
  }
}

function deleteNote(ctx: ToolContext, input: Input): ToolOutcome {
  only(input, ['id'])
  const id = int(input, 'id', true)!
  const note = readerNotes.get(ctx.bookId, id)
  if (!note) throw noSuchNote(id)
  readerNotes.remove(ctx.bookId, id)
  return {
    content: json({ deleted: id }),
    isError: false,
    change: { action: 'deleted', noteId: id, pages: note.anchor.pages, before: { ...state(note), byClaude: note.byClaude } },
    seen: [],
    summary: `Deleted the note on ${pagesLabel(note.anchor.pages)}`
  }
}

const HANDLERS: Record<string, Handler> = { find_notes: findNotes, add_note: addNote, update_note: updateNote, delete_note: deleteNote }

/** Run one tool call. Never throws for Claude's mistakes: those come back as an
 *  error result, so Claude can correct itself. */
export function runTool(ctx: ToolContext, name: string, raw: unknown): ToolOutcome {
  const failed = FAILED[name] ?? `Couldn't use ${name}`
  const fail = (message: string): ToolOutcome => ({ content: json({ error: message }), isError: true, seen: [], summary: failed, detail: message })
  const handler = HANDLERS[name]
  if (!handler) return fail(`Unknown tool "${name}".`)
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new InvalidInput('Not a JSON object')
    return handler(ctx, raw as Input)
  } catch (err) {
    if (err instanceof ToolFailure) return fail(err.message)
    if (!(err instanceof InvalidInput)) return fail(err instanceof Error ? err.message : String(err))
    // Input that doesn't match the schema: send it back as the API docs suggest, so
    // Claude sees what arrived and can retry.
    return {
      content: json({ INVALID_JSON: json(raw), problem: err.message }),
      isError: true,
      seen: [],
      summary: `${failed}: the request was malformed`,
      detail: `${err.message}. Claude was told and can try again.`
    }
  }
}

// --- Undo ---------------------------------------------------------------------------------

/** Undo change number `index` of answer `turnId` (the reader pressed Undo on its card). */
export function undoChange(bookId: string, turnId: number, index: number): UndoResult {
  const changes = session.noteChanges(bookId, turnId)
  const change = changes[index]
  if (!change) return { ok: false, error: 'That change is gone.' }
  if (change.undone) return { ok: true }
  let problem: string | null = null
  if (change.action === 'added') {
    const note = readerNotes.get(bookId, change.noteId)
    const a = change.after!
    if (note && (note.text !== a.text || note.todo !== a.todo || note.done !== a.done)) {
      problem = 'You changed that note since, so it stays. Delete it in the Notes tab if you want it gone.'
    } else if (note) readerNotes.remove(bookId, change.noteId)
  } else if (change.action === 'deleted') problem = readerNotes.undelete(bookId, change.noteId)
  else problem = readerNotes.revert(bookId, change.noteId, change.before!, change.after!)
  if (problem) return { ok: false, error: problem }
  changes[index] = { ...change, undone: true }
  session.setNoteChanges(bookId, turnId, changes)
  return { ok: true }
}
