// The reading cursor: which unit (line, sentence or paragraph) you're on, and how it
// moves: a step, a jump to a saved place, a click, "start here". No drawing: it tells
// the ruler (ruler.ts) that it moved and why, and the ruler draws the paper there and
// decides how the view follows.
//
// All moves are queued: loading a page's lines is async, and moves must land in order.
// A step that finishes after the step mode changed is dropped (unit indexes depend on it).

import type { Anchor } from '../../../shared/api'
import type { PageUnits } from './pageUnits'
import type { Placement } from './placement'
import { findUnit, stepFrom, unitRects, type Cursor, type RulerPosition } from './position'
import type { StepMode } from './units'

/** Why the cursor moved: a step (keys), placed by the reader (click, "start here"), or
 *  opened at a saved place. The ruler follows each differently. */
export type MoveKind = 'step' | 'placed' | 'opened'

type Pages = Pick<PageUnits, 'numPages' | 'unitsOf' | 'unitsSync' | 'linesOf' | 'linesSync'>
type Screen = Pick<Placement, 'firstVisible' | 'cursorAt'>

interface CursorView {
  /** The cursor moved to `cur`: draw it there. */
  moved(cur: Cursor, kind: MoveKind): void
  /** Has the reader lost the cursor (scrolled away, and it's off screen)? Then the next
   *  step starts again from what's on screen. */
  lost(cur: Cursor): boolean
}

export class ReadingCursor {
  private cur: Cursor | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly pages: Pages,
    private readonly screen: Screen,
    private readonly mode: () => StepMode,
    private readonly view: CursorView
  ) {}

  /** Where the cursor is (null before it's placed, or after a new book). */
  get at(): Cursor | null {
    return this.cur
  }

  /** The reading position, in a form that survives switching sentence/line mode. */
  get position(): RulerPosition | null {
    const row = this.cur && this.pages.unitsSync(this.cur.page)?.[this.cur.unit]?.rows[0]
    return this.cur && row ? { page: this.cur.page, index: row.line, x: Math.round(row.x0) } : null
  }

  /** The unit under the cursor, as a passage to ask about. */
  anchor(): Anchor | null {
    const cur = this.cur
    const pl = cur && this.pages.linesSync(cur.page)
    const unit = cur && this.pages.unitsSync(cur.page)?.[cur.unit]
    if (!cur || !pl || !unit) return null
    return { kind: 'selection', pages: [cur.page], text: unit.text, rects: unitRects(cur.page, pl, unit) }
  }

  /** A new book: no position yet. */
  clear(): void {
    this.cur = null
  }

  /** The step mode changed: stay on the same spot in the text (`saved`: the position
   *  before the change). Its page is loaded already, so this happens right away. */
  keep(saved: RulerPosition): void {
    const units = this.pages.unitsSync(saved.page)
    if (units) this.cur = { page: saved.page, unit: findUnit(units, saved.index, saved.x) }
  }

  /** One step forward (1) or back (-1): a unit in the current step mode, or a paragraph. */
  step(dir: 1 | -1, paragraph: boolean): Promise<void> {
    return this.enqueue(async () => {
      const numPages = this.pages.numPages
      if (!numPages) return
      const mode = this.mode()
      // Lost it (or never placed)? Start again from what's on screen.
      if (!this.cur || this.view.lost(this.cur)) return this.moveTo(await this.screen.firstVisible(), 'step')
      const target = await stepFrom(this.cur, dir, paragraph, numPages, (page) => this.pages.unitsOf(page))
      if (this.mode() === mode) this.moveTo(target, 'step')
    })
  }

  /** On the first unit near the top of what's on screen. */
  placeAtView(): Promise<void> {
    return this.enqueue(async () => this.moveTo(await this.screen.firstVisible(), 'placed'))
  }

  /** On the unit under a click. */
  placeAtPoint(clientX: number, clientY: number, page: number): Promise<void> {
    return this.enqueue(async () => this.moveTo(await this.screen.cursorAt(page, clientX, clientY), 'placed'))
  }

  /** On a saved position (nothing, if that page has no text). */
  goTo(pos: RulerPosition): Promise<void> {
    return this.enqueue(async () => {
      const units = await this.pages.unitsOf(pos.page)
      if (units.length) this.moveTo({ page: pos.page, unit: findUnit(units, pos.index, pos.x) }, 'opened')
    })
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const run = this.queue.then(op, op)
    this.queue = run.catch(() => {})
    return run
  }

  private moveTo(cur: Cursor | null, kind: MoveKind): void {
    if (!cur) return
    this.cur = cur
    this.view.moved(cur, kind)
    // Warm up the neighbours so crossing a page boundary is instant.
    if (cur.page < this.pages.numPages) void this.pages.linesOf(cur.page + 1)
    if (cur.page > 1) void this.pages.linesOf(cur.page - 1)
  }
}
