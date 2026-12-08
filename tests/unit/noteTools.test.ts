import { describe, expect, it, vi } from 'vitest'
import type { Anchor } from '../../src/shared/api'

vi.mock('electron', () => import('./electronStub'))

const { runTool, runningLabel, undoChange } = await import('../../src/main/noteTools')
const readerNotes = await import('../../src/main/readerNotes')
const session = await import('../../src/main/session')

let n = 0
/** A fresh book per test, so notes don't leak between them. */
const book = (): string => `book-${++n}`
const passage: Anchor = { kind: 'selection', pages: [3], text: 'The kernel manages processes.', rects: [{ page: 3, x: 0.1, y: 0.2, w: 0.5, h: 0.02 }] }
const ctxFor = (bookId: string) => ({ bookId, anchor: passage, chapter: 'Ch. 1' })
const body = (content: string): Record<string, unknown> => JSON.parse(content) as Record<string, unknown>

describe('runTool: input checks', () => {
  it('rejects input that is not an object, or has unknown or mistyped fields, as INVALID_JSON', () => {
    const ctx = ctxFor(book())
    for (const [name, raw, problem] of [
      ['find_notes', 'pages 1', 'Not a JSON object'],
      ['find_notes', [1], 'Not a JSON object'],
      ['find_notes', { page: 1 }, 'unknown field "page"'],
      ['find_notes', { pages: [1, 'two'] }, '"pages" must be a list of integers'],
      ['add_note', { text: 'x', todo: 'yes', place: 'question' }, '"todo" must be true or false'],
      ['add_note', { text: 'x', todo: false, place: 'shelf' }, '"place" must be "question" or "page"'],
      ['update_note', { id: 1.5 }, '"id" must be an integer'],
      ['delete_note', { id: 1, text: 'x' }, 'unknown field "text"']
    ] as const) {
      const out = runTool(ctx, name, raw)
      expect(out.isError).toBe(true)
      expect(body(out.content)).toEqual({ INVALID_JSON: JSON.stringify(raw), problem })
      expect(out.summary).toMatch(/: the request was malformed$/)
    }
  })

  it('answers an unknown tool with an error', () => {
    const out = runTool(ctxFor(book()), 'burn_notes', {})
    expect(out).toMatchObject({ isError: true, summary: "Couldn't use burn_notes" })
    expect(body(out.content)).toEqual({ error: 'Unknown tool "burn_notes".' })
  })

  it('labels running calls', () => {
    expect(runningLabel('add_note')).toBe('Adding a note…')
    expect(runningLabel('other')).toBe('Using other…')
  })
})

describe('add_note', () => {
  it('attaches to the question’s place, or to a page', () => {
    const bookId = book()
    const here = runTool(ctxFor(bookId), 'add_note', { text: '  Look up paging ', todo: true, place: 'question' })
    expect(here).toMatchObject({ isError: false, summary: 'Added a to-do on p. 3' })
    expect(here.change).toMatchObject({ action: 'added', pages: [3], after: { text: 'Look up paging', todo: true, done: false } })
    const note = readerNotes.get(bookId, here.change!.noteId)!
    expect(note).toMatchObject({ chapter: 'Ch. 1', byClaude: true, anchor: passage })

    const samePage = runTool(ctxFor(bookId), 'add_note', { text: 'Same page', todo: false, place: 'page', page: 3 })
    expect(readerNotes.get(bookId, samePage.change!.noteId)).toMatchObject({ chapter: 'Ch. 1', anchor: { kind: 'view', pages: [3] } })
    const other = runTool(ctxFor(bookId), 'add_note', { text: 'Elsewhere', todo: false, place: 'page', page: 9 })
    expect(other.summary).toBe('Added a note on p. 9')
    expect(readerNotes.get(bookId, other.change!.noteId)!.chapter).toBeUndefined() // another page: chapter unknown
  })

  it('refuses empty text and a page place without a page', () => {
    const ctx = ctxFor(book())
    expect(body(runTool(ctx, 'add_note', { text: '  ', todo: false, place: 'shelf' }).content)).toEqual({ error: 'The note needs some text.' })
    expect(body(runTool(ctx, 'add_note', { text: 'x', todo: false, place: 'page', page: 0 }).content).error).toMatch(/give a page number/)
    expect(readerNotes.list(ctx.bookId)).toHaveLength(0)
  })
})

describe('update_note and delete_note', () => {
  it('changes text, to-do and done; a no-op is reported without a change', () => {
    const bookId = book()
    const ctx = ctxFor(bookId)
    const id = readerNotes.add(bookId, { anchor: passage, text: 'Read ch. 2', todo: false }).id

    expect(body(runTool(ctx, 'update_note', { id }).content).error).toMatch(/Nothing to change/)
    expect(body(runTool(ctx, 'update_note', { id, text: ' ' }).content).error).toMatch(/can't be empty/)
    expect(body(runTool(ctx, 'update_note', { id: 999, text: 'x' }).content).error).toMatch(/no note with id 999/)
    expect(body(runTool(ctx, 'update_note', { id, done: true }).content).error).toMatch(/Only a to-do can be ticked/)

    const ticked = runTool(ctx, 'update_note', { id, todo: true, done: true })
    expect(ticked.change).toMatchObject({ action: 'updated', before: { todo: false, done: false, byClaude: false }, after: { todo: true, done: true } })
    expect(ticked.summary).toBe('Changed the note on p. 3')

    const same = runTool(ctx, 'update_note', { id, text: 'Read ch. 2' })
    expect(same.change).toBeUndefined()
    expect(same.summary).toBe('The note on p. 3 already looked like that')
    expect(body(same.content).note).toMatch(/Nothing changed/)
  })

  it('deletes a note of this book only', () => {
    const bookId = book()
    const id = readerNotes.add(bookId, { anchor: passage, text: 'Gone soon', todo: false }).id
    expect(body(runTool(ctxFor(book()), 'delete_note', { id }).content).error).toMatch(/no note with id/) // another book
    const out = runTool(ctxFor(bookId), 'delete_note', { id })
    expect(out).toMatchObject({ isError: false, summary: 'Deleted the note on p. 3', change: { action: 'deleted', before: { text: 'Gone soon' } } })
    expect(readerNotes.get(bookId, id)).toBeNull()
  })
})

describe('find_notes', () => {
  it('filters by pages and words, and caps what it shows', () => {
    const bookId = book()
    for (let i = 1; i <= 45; i++) readerNotes.add(bookId, { anchor: { kind: 'view', pages: [i] }, text: `note ${i}${i === 7 ? ' about caches' : ''}`, todo: i === 7 })
    const all = runTool(ctxFor(bookId), 'find_notes', {})
    expect(all.summary).toBe('Looked through all your notes: 45 found')
    expect(body(all.content)).toMatchObject({ count: 45, more: 5 })
    expect(all.seen).toHaveLength(40)

    const hit = runTool(ctxFor(bookId), 'find_notes', { pages: [7, 8], query: 'caches' })
    expect(hit.summary).toBe('Searched your notes for “caches” on pp. 7, 8: 1 found')
    expect(body(hit.content).notes).toEqual([{ id: hit.seen[0]!.id, pages: [7], todo: 'open', text: 'note 7 about caches' }])
    expect(hit.detail).toBe('p. 7 · note 7 about caches')

    const none = runTool(ctxFor(bookId), 'find_notes', { query: 'nothing like this' })
    expect(none.summary).toMatch(/none found$/)
    expect(none.detail).toBeUndefined()
  })
})

describe('undoChange', () => {
  /** Store an answer turn carrying `changes`, as ai.ts does after a tool round. */
  function answerWith(bookId: string, changes: ReturnType<typeof runTool>['change'][]): number {
    session.insertTurn(bookId, { role: 'user', text: 'q', content: 'q', anchor: passage })
    const answerId = session.insertTurn(bookId, { role: 'assistant' })
    session.setNoteChanges(bookId, answerId, changes.filter((c) => c !== undefined))
    return answerId
  }

  it('reverts adds, edits and deletes, once, and never over the reader’s own edit', () => {
    const bookId = book()
    const ctx = ctxFor(bookId)
    const added = runTool(ctx, 'add_note', { text: 'Claude wrote this', todo: false, place: 'question' }).change!
    const keep = readerNotes.add(bookId, { anchor: passage, text: 'Mine', todo: false })
    const edited = runTool(ctx, 'update_note', { id: keep.id, text: 'Mine, reworded' }).change!
    const doomed = readerNotes.add(bookId, { anchor: passage, text: 'Delete me', todo: false })
    const deleted = runTool(ctx, 'delete_note', { id: doomed.id }).change!
    const turn = answerWith(bookId, [added, edited, deleted])

    expect(undoChange(bookId, turn, 9)).toEqual({ ok: false, error: 'That change is gone.' })
    expect(undoChange(bookId, turn, 0)).toEqual({ ok: true })
    expect(readerNotes.get(bookId, added.noteId)).toBeNull()
    expect(undoChange(bookId, turn, 0)).toEqual({ ok: true }) // already undone
    expect(undoChange(bookId, turn, 1)).toEqual({ ok: true })
    expect(readerNotes.get(bookId, keep.id)!.text).toBe('Mine')
    expect(undoChange(bookId, turn, 2)).toEqual({ ok: true })
    expect(readerNotes.get(bookId, doomed.id)!.text).toBe('Delete me')
    expect(session.noteChanges(bookId, turn).every((c) => c.undone)).toBe(true)
  })

  it('keeps a note Claude added if the reader changed it since', () => {
    const bookId = book()
    const added = runTool(ctxFor(bookId), 'add_note', { text: 'Draft', todo: false, place: 'question' }).change!
    readerNotes.update(bookId, added.noteId, { text: 'My version' })
    const turn = answerWith(bookId, [added])
    expect(undoChange(bookId, turn, 0)).toMatchObject({ ok: false, error: expect.stringMatching(/You changed that note since/) })
    expect(readerNotes.get(bookId, added.noteId)!.text).toBe('My version')
  })
})
