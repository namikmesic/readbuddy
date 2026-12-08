import { describe, expect, it } from 'vitest'
import { selectionRects } from '../../src/renderer/src/ai/highlights'

// Two pages on screen, 500×1000 px, one below the other with a 20 px gap.
const pages = [
  { page: 3, box: { left: 100, top: 0, width: 500, height: 1000 } },
  { page: 4, box: { left: 100, top: 1020, width: 500, height: 1000 } }
]
const r = (left: number, top: number, width: number, height = 20) => ({ left, top, width, height })

describe('selectionRects', () => {
  it('pieces of one line merge into one rectangle, in page fractions', () => {
    const [line, ...rest] = selectionRects([r(150, 100, 100), r(252, 101, 98)], pages)
    expect(rest).toEqual([])
    expect(line.page).toBe(3)
    expect([line.x, line.y, line.w, line.h].map((v) => Number(v.toFixed(3)))).toEqual([0.1, 0.1, 0.4, 0.021])
  })

  it('separate lines and pages stay separate', () => {
    const rects = selectionRects([r(150, 980 - 20, 100), r(150, 1040, 100)], pages)
    expect(rects.map((x) => x.page)).toEqual([3, 4])
    expect(selectionRects([r(150, 100, 100), r(150, 130, 100)], pages)).toHaveLength(2)
  })

  it('drops specks, the tall end-of-content filler, and rectangles off the pages', () => {
    const rects = selectionRects([r(150, 100, 100), r(150, 130, 0.5), r(150, 160, 100, 900), r(10, 100, 50)], pages)
    expect(rects).toHaveLength(1)
  })

  it('nothing selected on a page: no rectangles', () => {
    expect(selectionRects([], pages)).toEqual([])
  })
})
