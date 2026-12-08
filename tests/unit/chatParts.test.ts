import { describe, expect, it } from 'vitest'
import type { Anchor, NoteChange, ToolStep, Turn } from '../../src/shared/api'
import { goToPlace, pageLabel, pagesToOffer, passageMarks, samePlace } from '../../src/renderer/src/ai/places'
import { answerParts, changeLabel, changeLines } from '../../src/renderer/src/ai/steps'

const passage = (pages: number[], text = 'the text', rects = [{ page: pages[0], x: 0, y: 0, w: 1, h: 0.1 }]): Anchor => ({ kind: 'selection', pages, text, rects })
const view = (pages: number[]): Anchor => ({ kind: 'view', pages })

describe('places', () => {
  it('pageLabel: one page, a run, or a list', () => {
    expect(pageLabel([4])).toBe('p. 4')
    expect(pageLabel([6, 4, 5, 5])).toBe('pp. 4–6')
    expect(pageLabel([9, 4])).toBe('pp. 4, 9')
  })

  it('samePlace: same pages in any order; passages also need the same text', () => {
    expect(samePlace(view([2, 1]), view([1, 2]))).toBe(true)
    expect(samePlace(passage([3]), passage([3]))).toBe(true)
    expect(samePlace(passage([3]), passage([3], 'other'))).toBe(false)
    expect(samePlace(view([3]), passage([3]))).toBe(false)
    expect(samePlace(view([3]), undefined)).toBe(false)
  })

  it('pagesToOffer: a passage brings the page before; a thread adds the pages read on to', () => {
    expect(pagesToOffer(passage([5]), [])).toEqual([4, 5])
    expect(pagesToOffer(passage([1]), [])).toEqual([1])
    expect(pagesToOffer(view([7, 8]), [])).toEqual([7, 8])
    expect(pagesToOffer(passage([5]), [7, 6])).toEqual([4, 5, 6, 7])
  })

  it('passageMarks: one highlight per passage asked about, the first question wins', () => {
    const a = passage([2])
    const turns = [
      { id: 1, role: 'user', text: 'q', anchor: a, createdAt: 0, inWindow: true },
      { id: 2, role: 'assistant', text: 'a', createdAt: 0, inWindow: true },
      { id: 3, role: 'user', text: 'q2', anchor: { ...a }, createdAt: 0, inWindow: true },
      { id: 4, role: 'user', text: 'q3', anchor: view([2]), createdAt: 0, inWindow: true },
      { id: 5, role: 'user', text: 'q4', anchor: passage([3], 'x', []), createdAt: 0, inWindow: true }
    ] as Turn[]
    expect(passageMarks(turns)).toEqual([{ id: 1, rects: a.kind === 'selection' ? a.rects : [] }])
  })

  it('goToPlace: the passage where it is laid out, else its first page', () => {
    const went: string[] = []
    const book = { scrollToContentY: (y: number) => went.push(`y ${y}`), goToPage: (p: number) => went.push(`page ${p}`) }
    goToPlace(passage([7, 6]), () => 420, book) // laid out: scroll to it
    goToPlace(passage([7, 6]), () => null, book) // page not rendered yet: its first page
    goToPlace(view([5, 4]), () => 1, book) // pages: the first of them
    goToPlace(passage([3], 'x', []), () => 1, book) // no rects to find
    expect(went).toEqual(['y 420', 'page 6', 'page 4', 'page 3'])
  })
})

const step = (at: number, extra: Partial<ToolStep> = {}): ToolStep => ({ tool: 'find_notes', at, status: 'ok', summary: 's', ...extra })

describe('answerParts', () => {
  it('splits the text at each step', () => {
    expect(answerParts('Let me look.Found it.', [step(12)])).toEqual([
      { kind: 'text', start: 0, end: 12 },
      { kind: 'steps', steps: [0] },
      { kind: 'text', start: 12, end: 21 }
    ])
  })

  it('steps with no text (or only spaces) between them share one part', () => {
    expect(answerParts('Ok. ', [step(3), step(4), step(4)])).toEqual([
      { kind: 'text', start: 0, end: 3 },
      { kind: 'steps', steps: [0, 1, 2] }
    ])
  })

  it('a step past the end, or out of order, is clamped', () => {
    expect(answerParts('abc', [step(9), step(1)])).toEqual([
      { kind: 'text', start: 0, end: 3 },
      { kind: 'steps', steps: [0, 1] }
    ])
  })

  it('no steps: just the text; no text: nothing', () => {
    expect(answerParts('hi', [])).toEqual([{ kind: 'text', start: 0, end: 2 }])
    expect(answerParts('', [])).toEqual([])
  })
})

const note = (text: string, todo = false, done = false) => ({ text, todo, done })
const change = (action: NoteChange['action'], before?: ReturnType<typeof note>, after?: ReturnType<typeof note>): NoteChange => ({
  action,
  noteId: 1,
  pages: [3],
  ...(before ? { before: { ...before, byClaude: false } } : {}),
  ...(after ? { after } : {})
})

describe('change cards', () => {
  it('say what happened', () => {
    expect(changeLabel(change('added', undefined, note('x')))).toBe('Added a note')
    expect(changeLabel(change('added', undefined, note('x', true)))).toBe('Added a to-do')
    expect(changeLabel(change('deleted', note('x')))).toBe('Deleted a note')
    expect(changeLabel(change('updated', note('x'), note('y')))).toBe('Changed a note')
    expect(changeLabel(change('updated', note('x', true), note('x', false)))).toBe('Changed a note')
    expect(changeLabel(change('updated', note('x', true), note('x', true, true)))).toBe('Ticked off a to-do')
    expect(changeLabel(change('updated', note('x', true, true), note('x', true)))).toBe('Reopened a to-do')
  })

  it('show the words: old struck through, new, or unchanged', () => {
    expect(changeLines(change('added', undefined, note('new')))).toEqual([['new', 'note-change-new']])
    expect(changeLines(change('deleted', note('old')))).toEqual([['old', 'note-change-old']])
    expect(changeLines(change('updated', note('old'), note('new')))).toEqual([
      ['old', 'note-change-old'],
      ['new', 'note-change-new']
    ])
    expect(changeLines(change('updated', note('same', true), note('same', true, true)))).toEqual([['same', 'note-change-same']])
    expect(changeLines(change('updated', note('x')))).toEqual([])
    expect(changeLines(change('added'))).toEqual([])
    expect(changeLines(change('deleted'))).toEqual([])
  })
})
