import { describe, expect, it } from 'vitest'
import type { Anchor, AskStarted, ToolStep, Turn } from '../../src/shared/api'
import {
  finishTurn,
  followUps,
  lastExchange,
  newTurns,
  rootAnswer,
  rootOf,
  turnsOf,
  updateInWindow
} from '../../src/renderer/src/ai/conversation'
import { NextPlace } from '../../src/renderer/src/ai/nextPlace'

const passage = (pages: number[]): Anchor => ({ kind: 'selection', pages, text: 'the text', rects: [] })
const turn = (id: number, role: Turn['role'], extra: Partial<Turn> = {}): Turn =>
  ({ id, role, text: `t${id}`, createdAt: 0, inWindow: true, ...extra })

// Main: 1 → 2, 5 → 6. Thread on 1: 3 → 4, 7 → 8 (stored after 5 and 6, as they would be).
const book: Turn[] = [
  turn(1, 'user', { anchor: passage([4]) }),
  turn(2, 'assistant'),
  turn(3, 'user', { threadId: 1, anchor: passage([4]) }),
  turn(4, 'assistant', { threadId: 1 }),
  turn(5, 'user', { anchor: passage([9]) }),
  turn(6, 'assistant'),
  turn(7, 'user', { threadId: 1, anchor: passage([4]) }),
  turn(8, 'assistant', { threadId: 1 })
]

describe('conversation', () => {
  it('turnsOf: the main conversation never includes thread turns, and a thread only its own', () => {
    expect(turnsOf(book, null).map((t) => t.id)).toEqual([1, 2, 5, 6])
    expect(turnsOf(book, 1).map((t) => t.id)).toEqual([3, 4, 7, 8])
  })

  it('rootOf / rootAnswer: a thread hangs off a main question; its answer is the next main turn', () => {
    expect(rootOf(book, null)).toBeUndefined()
    const root = rootOf(book, 1)!
    expect(root.id).toBe(1)
    expect(rootAnswer(book, root)?.id).toBe(2)
    // Its answer was deleted (retry): the next main turn is a question, not its answer.
    expect(rootAnswer(book.filter((t) => t.id !== 2), root)).toBeUndefined()
  })

  it('followUps counts the questions in a thread', () => {
    expect(followUps(book, 1)).toBe(2)
    expect(followUps(book, 5)).toBe(0)
  })

  it('lastExchange: only a question and its answer at the end can be retried', () => {
    expect(lastExchange(turnsOf(book, null))?.map((t) => t.id)).toEqual([5, 6])
    expect(lastExchange([turn(1, 'user', { anchor: passage([1]) })])).toBeNull() // no answer yet
    expect(lastExchange([turn(1, 'user'), turn(2, 'assistant')])).toBeNull() // no place to ask about
  })

})

describe('a turn', () => {
  it('newTurns: the stored question (with recalled memory and notes) and the empty answer', () => {
    const started: AskStarted = { userTurnId: 10, assistantTurnId: 11, recalled: [], readerNotes: [] }
    const [q, a] = newTurns(started, 'Why?', passage([2]), null)
    expect(q).toMatchObject({ id: 10, role: 'user', text: 'Why?', inWindow: true })
    expect(q).not.toHaveProperty('recalled')
    expect(q).not.toHaveProperty('threadId')
    expect(a).toMatchObject({ id: 11, role: 'assistant', text: '' })
    const [tq, ta] = newTurns({ ...started, recalled: [{ pages: [2] }], readerNotes: [3] }, 'More?', passage([2]), 1)
    expect(tq).toMatchObject({ threadId: 1, recalled: [{ pages: [2] }], readerNotes: [3] })
    expect(ta.threadId).toBe(1)
  })

  it('finishTurn: errors, refusals with nothing written, and calls that never ran', () => {
    const done = (refused: boolean, error?: string) => ({ type: 'done' as const, requestId: 'r', refused, servedBy: 'model', ...(error ? { error } : {}) })
    const ended = (t: Turn, e: Parameters<typeof finishTurn>[1]): Turn => (finishTurn(t, e), t)
    expect(ended(turn(1, 'assistant', { text: '' }), { type: 'error', requestId: 'r', message: 'boom' }).error).toBe('boom')
    expect(ended(turn(1, 'assistant', { text: '' }), done(true)).error).toBe('Claude declined to answer this one.')
    expect(ended(turn(1, 'assistant'), done(true)).error).toBeUndefined() // it wrote something first
    expect(ended(turn(1, 'assistant'), done(false, 'cut off')).error).toBe('cut off')
    expect(ended(turn(1, 'assistant', { text: '' }), done(false)).error).toBeUndefined()

    const steps: ToolStep[] = [
      { tool: 'find_notes', at: 0, status: 'ok', summary: 'a' },
      { tool: 'add_note', at: 3, status: 'running', summary: 'b' }
    ]
    expect(ended(turn(1, 'assistant', { toolSteps: steps }), done(false)).toolSteps).toEqual([steps[0]])
    expect(ended(turn(1, 'assistant'), done(false)).toolSteps).toBeUndefined()
  })

  it('updateInWindow changes only the flag, on the same objects', () => {
    const turns = [turn(1, 'user'), turn(2, 'assistant', { text: 'still streaming' })]
    const streaming = turns[1]
    updateInWindow(turns, [turn(1, 'user', { inWindow: false })])
    expect(turns.map((t) => t.inWindow)).toEqual([false, true]) // 2 wasn't in the fresh load: unchanged
    expect(turns[1]).toBe(streaming)
  })
})

describe('NextPlace', () => {
  it('with nothing chosen: the pages on screen (page 1 before any are known)', () => {
    const next = new NextPlace()
    expect(next.current(undefined, [3, 4])).toEqual({ kind: 'view', pages: [3, 4] })
    expect(next.current(undefined, [])).toEqual({ kind: 'view', pages: [1] })
  })

  it('in a thread: always the thread’s place', () => {
    const next = new NextPlace()
    next.choose(passage([9]))
    expect(next.current(passage([4]), [9])).toEqual(passage([4]))
  })

  it('a chosen passage stays even off screen; one kept after asking goes once off screen', () => {
    const next = new NextPlace()
    next.choose(passage([4]))
    expect(next.current(undefined, [20])).toEqual(passage([4]))
    next.asked(passage([4]), false)
    expect(next.kept).toBe(true)
    expect(next.current(undefined, [4, 5])).toEqual(passage([4])) // still on screen
    expect(next.current(undefined, [20])).toEqual({ kind: 'view', pages: [20] })
    expect(next.kept).toBe(false)
  })

  it('nothing is kept after a question in a thread, or about pages', () => {
    const next = new NextPlace()
    next.asked(passage([4]), true)
    expect(next.current(undefined, [4])).toEqual({ kind: 'view', pages: [4] })
    next.asked({ kind: 'view', pages: [4] }, false)
    expect(next.kept).toBe(false)
  })
})
