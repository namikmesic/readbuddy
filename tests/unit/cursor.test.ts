import { describe, expect, it } from 'vitest'
import type { Line, PageLines } from '../../src/renderer/src/ruler/lines'
import { ReadingCursor, type MoveKind } from '../../src/renderer/src/ruler/cursor'
import type { Cursor } from '../../src/renderer/src/ruler/position'
import type { StepMode, Unit } from '../../src/renderer/src/ruler/units'

// Line mode: one unit per line. Page 1 has three lines, page 2 is a figure (no text),
// page 3 has two. Each unit says where it is, so the tests can read moves at a glance.
const unit = (page: number, line: number): Unit => ({ rows: [{ line, x0: 5, x1: 95 }], paraStart: line === 0, text: `p${page} l${line}` })
const UNITS: Record<number, Unit[]> = { 1: [unit(1, 0), unit(1, 1), unit(1, 2)], 2: [], 3: [unit(3, 0), unit(3, 1)] }
const line = (top: number): Line => ({ top, bottom: top + 10, left: 0, right: 100, colLeft: 0, colRight: 100, size: 10 }) as Line
const LINES: PageLines = { width: 100, height: 100, lines: [line(10), line(30), line(50)] }

/** A cursor over fake pages, recording what it tells the view and which pages it warms up. */
function setUp(o: { firstVisible?: Cursor | null; lost?: boolean; whileLoading?: () => void } = {}) {
  const moves: string[] = []
  const warmed: number[] = []
  let mode: StepMode = 'line'
  let lost = o.lost ?? false
  const pages = {
    numPages: 3,
    unitsOf: async (p: number) => (o.whileLoading?.(), UNITS[p] ?? []),
    unitsSync: (p: number) => UNITS[p],
    linesOf: async (p: number) => (warmed.push(p), LINES),
    linesSync: () => LINES
  }
  const screen = {
    firstVisible: async () => (o.firstVisible === undefined ? { page: 3, unit: 0 } : o.firstVisible),
    cursorAt: async (page: number, x: number) => (x < 0 ? null : { page, unit: 1 })
  }
  const cursor = new ReadingCursor(pages, screen, () => mode, {
    moved: (cur: Cursor, kind: MoveKind) => moves.push(`${kind} ${UNITS[cur.page]![cur.unit]!.text}`),
    lost: () => lost
  })
  return {
    cursor,
    moves,
    warmed,
    setMode: (m: StepMode) => (mode = m),
    setLost: (l: boolean) => (lost = l)
  }
}

describe('ReadingCursor: stepping', () => {
  it('the first step starts from what is on screen', async () => {
    const { cursor, moves } = setUp()
    await cursor.step(1, false)
    expect(moves).toEqual(['step p3 l0'])
  })

  it('steps in order, across a page with no text', async () => {
    const { cursor, moves } = setUp({ firstVisible: { page: 1, unit: 1 } })
    await cursor.placeAtView()
    // Not awaited one by one: the queue keeps them in order.
    void cursor.step(1, false)
    void cursor.step(1, false)
    await cursor.step(-1, false)
    expect(moves).toEqual(['placed p1 l1', 'step p1 l2', 'step p3 l0', 'step p1 l2'])
  })

  it('a reader who lost the ruler starts again from the screen', async () => {
    const { cursor, moves, setLost } = setUp({ firstVisible: { page: 1, unit: 0 } })
    await cursor.goTo({ page: 3, index: 1 })
    setLost(true)
    await cursor.step(1, false)
    expect(moves).toEqual(['opened p3 l1', 'step p1 l0'])
  })

  it('a step that finishes after the step mode changed is dropped', async () => {
    let changeMode = (): void => {}
    const { cursor, moves, setMode } = setUp({ firstVisible: { page: 1, unit: 0 }, whileLoading: () => changeMode() })
    await cursor.placeAtView()
    changeMode = () => setMode('sentence') // while the step waits for the page
    await cursor.step(1, false)
    expect(moves).toEqual(['placed p1 l0'])
  })
})

describe('ReadingCursor: placing and saving', () => {
  it('nothing on screen, a click off the text, an empty page: no move', async () => {
    const { cursor, moves } = setUp({ firstVisible: null })
    await cursor.placeAtView()
    await cursor.placeAtPoint(-1, 0, 1)
    await cursor.goTo({ page: 2, index: 0 })
    await cursor.step(1, false)
    expect(moves).toEqual([])
    expect(cursor.at).toBeNull()
  })

  it('a click puts it on the unit there', async () => {
    const { cursor, moves } = setUp()
    await cursor.placeAtPoint(10, 20, 3)
    expect(moves).toEqual(['placed p3 l1'])
  })

  it('the position survives a mode change (keep), and the anchor is the unit', async () => {
    const { cursor } = setUp()
    await cursor.goTo({ page: 1, index: 2, x: 5 })
    expect(cursor.position).toEqual({ page: 1, index: 2, x: 5 })
    cursor.clear()
    expect(cursor.position).toBeNull()
    expect(cursor.anchor()).toBeNull()
    cursor.keep({ page: 1, index: 1 })
    expect(cursor.at).toEqual({ page: 1, unit: 1 })
    expect(cursor.anchor()).toEqual({ kind: 'selection', pages: [1], text: 'p1 l1', rects: [{ page: 1, x: 0.05, y: 0.3, w: 0.9, h: 0.1 }] })
  })

  it('warms up the pages on either side', async () => {
    const { cursor, warmed } = setUp()
    await cursor.goTo({ page: 1, index: 0 })
    await cursor.goTo({ page: 3, index: 0 })
    expect(warmed).toEqual([2, 2])
  })
})
