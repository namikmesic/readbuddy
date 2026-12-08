import { describe, expect, it } from 'vitest'
import type { Line, PageLines } from '../../src/renderer/src/ruler/lines'
import { findUnit, lineAt, paperBox, stepFrom, unitRects } from '../../src/renderer/src/ruler/position'
import type { Unit } from '../../src/renderer/src/ruler/units'

// A unit covering [x0, x1] of each listed line.
const unit = (rows: [number, number, number][], paraStart = false): Unit => ({
  rows: rows.map(([line, x0, x1]) => ({ line, x0, x1 })),
  paraStart,
  text: ''
})

describe('findUnit', () => {
  // Line 0 holds two sentences: the first ends at x=50, the second starts there.
  const units = [unit([[0, 0, 50]], true), unit([[0, 50, 100], [1, 0, 30]]), unit([[1, 30, 100]]), unit([[3, 0, 100]])]

  it('picks the unit covering x on the line', () => {
    expect(findUnit(units, 0, 10)).toBe(0)
    expect(findUnit(units, 0, 70)).toBe(1)
    expect(findUnit(units, 1, 60)).toBe(2)
  })

  it('without x, the first unit on the line', () => {
    expect(findUnit(units, 1)).toBe(1)
  })

  it('x outside every unit on the line: still the first unit on it', () => {
    expect(findUnit(units, 0, 500)).toBe(0)
  })

  it('a line in no unit: the next unit after it, else the last', () => {
    expect(findUnit(units, 2)).toBe(3)
    expect(findUnit(units, 9)).toBe(3)
    expect(findUnit([], 0)).toBe(0)
  })
})

describe('stepFrom', () => {
  // Page 1: sentence A ends on line 0, sentence B also ends on line 0 (short),
  // C on line 1, then a new paragraph D. Page 2 is empty (a figure), page 3 has E.
  const pages: Record<number, Unit[]> = {
    1: [unit([[0, 0, 40]], true), unit([[0, 40, 60]]), unit([[0, 60, 100], [1, 0, 50]]), unit([[2, 0, 80]], true)],
    2: [],
    3: [unit([[0, 0, 80]], true)]
  }
  const unitsOf = async (page: number): Promise<Unit[]> => pages[page] ?? []
  const step = (page: number, u: number, dir: 1 | -1, paragraph = false) => stepFrom({ page, unit: u }, dir, paragraph, 3, unitsOf)

  it('skips a sentence that would not move the paper edge', async () => {
    expect(await step(1, 0, 1)).toEqual({ page: 1, unit: 2 })
  })

  it('crosses pages, skipping pages without text', async () => {
    expect(await step(1, 3, 1)).toEqual({ page: 3, unit: 0 })
    expect(await step(3, 0, -1)).toEqual({ page: 1, unit: 3 })
  })

  it('stops at the start and end of the book', async () => {
    expect(await step(3, 0, 1)).toBeNull()
    expect(await step(1, 0, -1)).toBeNull()
  })

  it('paragraph steps go to paragraph starts', async () => {
    expect(await step(1, 0, 1, true)).toEqual({ page: 1, unit: 3 })
    expect(await step(1, 2, -1, true)).toEqual({ page: 1, unit: 0 })
    expect(await step(1, 3, -1, true)).toEqual({ page: 1, unit: 0 })
  })
})

// Lines as lineAt and unitRects see them: a box, its column, the font size.
const line = (top: number, colLeft = 0, colRight = 100): Line =>
  ({ top, bottom: top + 10, left: colLeft, right: colRight, colLeft, colRight, size: 10 }) as Line
const page: PageLines = { width: 200, height: 100, lines: [line(10), line(30), line(30, 110, 200)] }

describe('lineAt', () => {
  it('the line under the point, in the right column', () => {
    expect(lineAt(page, 50, 35)).toBe(1)
    expect(lineAt(page, 150, 35)).toBe(2)
  })

  it('between lines: the nearer one', () => {
    expect(lineAt(page, 50, 22)).toBe(0)
    expect(lineAt(page, 50, 27)).toBe(1)
  })

  it('far from any line: none', () => {
    expect(lineAt(page, 50, 90)).toBe(-1)
  })
})

describe('unitRects', () => {
  it('rows as fractions of the page', () => {
    expect(unitRects(4, page, unit([[0, 20, 100], [1, 0, 50]]))).toEqual([
      { page: 4, x: 0.1, y: 0.1, w: 0.4, h: 0.1 },
      { page: 4, x: 0, y: 0.3, w: 0.25, h: 0.1 }
    ])
  })
})

describe('paperBox', () => {
  it('spans the page width, padded around the unit, at the zoom', () => {
    // Page at (100, 1000) on screen content, zoom 2. Unit = lines 0 and 1 (tops 10, 30).
    const g = paperBox(page, unit([[0, 20, 100], [1, 0, 50]]), { x: 100, y: 1000 }, 2)
    expect(g.size).toBe(20)
    expect(g.hole).toEqual({ left: 100, right: 500, top: 1000 + 20 - 5, bottom: 1000 + 80 + 5 })
    expect(g.text).toEqual({ left: 100 - 12, right: 100 + 200 + 12, top: 1015, bottom: 1085 })
  })
})
