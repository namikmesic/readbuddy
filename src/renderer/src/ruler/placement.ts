// Where the ruler's text is on screen, and what's under a click: the DOM side of
// position.ts (which is pure page geometry). Positions are in the scroll container's
// content coordinates, so they scroll with the pages.

import type { PageUnits } from './pageUnits'
import { findUnit, lineAt, paperBox, type Cursor } from './position'
import type { Unit } from './units'
import type { ViewerLike } from './veils'

type PaperPlace = ReturnType<typeof paperBox>

/** Where text is relative to what's on screen. */
type Where = 'visible' | 'above' | 'below'

/** Pure: where a box (top/bottom in content coordinates) is relative to the visible part. */
export function whereIs(box: { top: number; bottom: number }, view: { scrollTop: number; clientHeight: number }): Where {
  if (box.bottom <= view.scrollTop) return 'above'
  return box.top >= view.scrollTop + view.clientHeight ? 'below' : 'visible'
}

/** The first unit starting this far down the screen, or below, counts as "at the top". */
const TOP_MARGIN = 0.08

export class Placement {
  constructor(
    private readonly container: HTMLElement,
    private readonly viewer: ViewerLike,
    private readonly text: PageUnits
  ) {}

  /** The unit under a cursor, if its page is loaded. */
  private unitAt(cur: Cursor): Unit | undefined {
    return this.text.unitsSync(cur.page)?.[cur.unit]
  }

  /** Where the paper goes for a cursor (null while its page isn't laid out or loaded). */
  paper(cur: Cursor): PaperPlace | null {
    const pl = this.text.linesSync(cur.page)
    const view = this.viewer.getPageView(cur.page - 1)
    const unit = this.unitAt(cur)
    if (!pl || !view || !unit) return null
    const box = view.div.getBoundingClientRect()
    const cBox = this.container.getBoundingClientRect()
    const origin = {
      x: box.left - cBox.left + this.container.scrollLeft + view.div.clientLeft,
      y: box.top - cBox.top + this.container.scrollTop + view.div.clientTop
    }
    return paperBox(pl, unit, origin, view.viewport.width / pl.width) // k = PDF.js zoom, px per page unit
  }

  /** Is a cursor's text on screen, or above or below it (null: not placed yet)? */
  where(cur: Cursor): Where | null {
    const g = this.paper(cur)
    return g && whereIs(g.hole, this.container)
  }

  /** The first unit near the top of what's on screen (looking at most 3 pages on). */
  async firstVisible(): Promise<Cursor | null> {
    const viewTop = this.container.scrollTop + this.container.clientHeight * TOP_MARGIN
    const start = this.viewer.currentPageNumber
    for (let page = start; page <= Math.min(start + 2, this.text.numPages); page++) {
      const units = await this.text.unitsOf(page)
      const unit = units.findIndex((_, i) => (this.paper({ page, unit: i })?.hole.top ?? -Infinity) >= viewTop)
      if (unit >= 0) return { page, unit }
    }
    return null
  }

  /** The unit under a click on a page: the closest line, then the unit covering that spot on it. */
  async cursorAt(page: number, clientX: number, clientY: number): Promise<Cursor | null> {
    const view = this.viewer.getPageView(page - 1)
    if (!view) return null
    const [pl, units] = await Promise.all([this.text.linesOf(page), this.text.unitsOf(page)])
    const k = view.viewport.width / pl.width
    const box = view.div.getBoundingClientRect()
    const x = (clientX - box.left - view.div.clientLeft) / k
    const y = (clientY - box.top - view.div.clientTop) / k
    const line = lineAt(pl, x, y)
    return line >= 0 ? { page, unit: findUnit(units, line, x) } : null
  }
}
