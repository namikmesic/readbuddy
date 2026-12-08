import { describe, expect, it } from 'vitest'
import { scrollTarget } from '../../src/renderer/src/ruler/motion'

// A 1000px-tall, 800px-wide view, scrolled to y=2000, of a 10000px book.
const view = { scrollTop: 2000, scrollLeft: 0, scrollHeight: 10000, clientHeight: 1000, clientWidth: 800 }
const box = (top: number, bottom: number, left = 0, right = 800) => ({ top, bottom, left, right })

describe('scrollTarget', () => {
  it("'fixed' puts the paper edge at the chosen height", () => {
    // Edge (hole bottom 3000) at 60%: scrollTop = 3000 - 600.
    expect(scrollTarget(box(2980, 3000), box(2980, 3000), view, 'fixed', 60)).toEqual({ left: 0, top: 2400 })
  })

  it('a unit taller than the space above the edge keeps its first line in view', () => {
    expect(scrollTarget(box(2000, 3000), box(2000, 3000), view, 'fixed', 60)).toEqual({ left: 0, top: 2000 - 60 })
  })

  it("'edges' stays put while the unit is comfortably on screen", () => {
    expect(scrollTarget(box(2400, 2420), box(2400, 2420), view, 'edges', 60)).toBeNull()
  })

  it("'edges' scrolls once the unit nears the bottom or top", () => {
    expect(scrollTarget(box(2950, 2970), box(2950, 2970), view, 'edges', 60)).toEqual({ left: 0, top: 2370 })
    expect(scrollTarget(box(2010, 2030), box(2010, 2030), view, 'edges', 60)).toEqual({ left: 0, top: 1430 })
  })

  it('never scrolls past the top or the bottom of the book', () => {
    expect(scrollTarget(box(100, 120), box(100, 120), view, 'fixed', 60)).toEqual({ left: 0, top: 0 })
    expect(scrollTarget(box(9980, 10000), box(9980, 10000), view, 'fixed', 30)).toEqual({ left: 0, top: 9000 })
  })

  it('zoomed in: scrolls sideways to the text when it is off to the side', () => {
    expect(scrollTarget(box(2400, 2420), box(2400, 2420, 900, 1500), view, 'edges', 60)).toEqual({ left: 900, top: 2000 })
  })
})
