// The reading ruler: a sheet of paper under what you're reading, except it
// knows where the lines, sentences and paragraphs actually are.
//
// How it's drawn. A transparent layer sits on top of the PDF.js pages inside the
// scroll container, so it scrolls with the pages for free (pointer-events: none
// lets clicks and text selection pass through). In it, the "paper": a blurred copy
// of each page laid exactly over it (veils.ts). Pages already read stay sharp, the
// current page is frosted from the paper edge down, pages after it fully frosted.
//
// The paper always spans whole lines: it starts under the last line of the current
// unit, even if the next sentence begins on that line. Which unit comes next is
// position.ts; loading a page's lines and units is pageUnits.ts. This file is the
// cursor, and turning it into pixels and motion.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { Anchor } from '../../../shared/api'
import { PageUnits } from './pageUnits'
import { Motion, scrollTarget } from './motion'
import { findUnit, lineAt, paperBox, stepFrom, unitRects, type Cursor } from './position'
import type { StepMode, Unit } from './units'
import { Veils, type ViewerLike } from './veils'

export interface RulerSettings {
  enabled: boolean
  /** Move the paper by a line, a sentence or a paragraph. */
  step: StepMode
  /** 1–20 px: how strongly the text under the paper is blurred. */
  blur: number
  /** 'fixed': the paper edge stays at one height on screen and the book slides
   *  up underneath. 'edges': the paper moves down; the book scrolls near the edge. */
  follow: 'fixed' | 'edges'
  /** Where the paper edge sits on screen, % from the top (30–85). */
  edgeAt: number
}

export const DEFAULT_RULER: RulerSettings = {
  enabled: false,
  step: 'sentence',
  // Enough to make the text under the paper unreadable while the page's shape
  // still shows through. No tint: the paper is pure frosted glass.
  blur: 5, // 20% along the 1–20 slider
  follow: 'fixed',
  // Slightly below center: the text you're reading sits just above the edge.
  edgeAt: 60
}

/** A saved reading position: a line, and where on it (sentences can start mid-line). */
export interface RulerPosition {
  page: number // 1-based
  index: number // line index within the page, in reading order
  x?: number
}

export class ReadingRuler {
  private readonly text = new PageUnits(() => this.settings.step)
  private cur: Cursor | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private settings: RulerSettings = { ...DEFAULT_RULER }

  /** The reader scrolled away from the ruler (not our own scrolling). */
  private userScrolled = false
  private scrollCheck = 0

  private readonly layer = document.createElement('div')
  private readonly veils: Veils
  private readonly motion: Motion

  /** Called whenever the ruler moves (for saving the reading position). */
  onMove: (pos: RulerPosition) => void = () => {}
  /** Where the reading window is relative to the view ('none' = ruler off). */
  onVisibility: (where: 'visible' | 'above' | 'below' | 'none') => void = () => {}
  private lastVisibility = ''

  constructor(
    private readonly container: HTMLDivElement,
    private readonly viewerEl: HTMLDivElement,
    private readonly viewer: ViewerLike
  ) {
    this.layer.className = 'ruler-layer'
    this.layer.hidden = true
    container.append(this.layer)
    this.veils = new Veils(this.layer, container, viewer)
    this.motion = new Motion(container, () => this.writeWindow(), () => this.reportVisibility())

    container.addEventListener('scroll', () => {
      // Tell our own auto-scrolling apart from the user scrolling away.
      if (!this.motion.ours) this.userScrolled = true
      // Pages coming into view need their frosted piece.
      if (!this.scrollCheck) {
        this.scrollCheck = requestAnimationFrame(() => {
          this.scrollCheck = 0
          this.measurePages()
          this.writeWindow()
          this.reportVisibility()
        })
      }
    })
    // The user grabbing the wheel/trackpad cancels our scroll animation.
    container.addEventListener('wheel', () => this.motion.stopScroll(), { passive: true })

    // Zoom, window resize, spreads: page sizes change, so redraw (without gliding).
    const ro = new ResizeObserver(() => this.draw(false))
    ro.observe(viewerEl)
    ro.observe(container)
  }

  // --- Public API ------------------------------------------------------------------

  setDocument(doc: PDFDocumentProxy | null): void {
    this.text.setDocument(doc)
    this.cur = null
    this.veils.clear()
    this.draw(false)
  }

  /** The reading position, in a form that survives switching sentence/line mode. */
  get position(): RulerPosition | null {
    const row = this.cur && this.unitAt(this.cur)?.rows[0]
    return this.cur && row ? { page: this.cur.page, index: row.line, x: Math.round(row.x0) } : null
  }

  applySettings(settings: RulerSettings): void {
    const prev = this.settings
    const saved = this.position
    this.settings = { ...settings }
    // Switched line / sentence / paragraph: keep the same spot in the text.
    if (saved && prev.step !== settings.step) {
      const units = this.text.unitsSync(saved.page)
      if (units) this.cur = { page: saved.page, unit: findUnit(units, saved.index, saved.x) }
    }
    this.draw(true)
    // Position or scrolling mode changed: move the reading spot there right away.
    if (settings.edgeAt !== prev.edgeAt || settings.follow !== prev.follow || settings.step !== prev.step) {
      if (settings.enabled && this.cur) this.scrollIntoView(this.cur, settings.edgeAt !== prev.edgeAt)
    }
  }

  /** The line / sentence / paragraph under the ruler, as a passage to ask the AI about. */
  currentAnchor(): Anchor | null {
    const cur = this.cur
    const pl = cur && this.text.linesSync(cur.page)
    const unit = cur && this.unitAt(cur)
    if (!cur || !pl || !unit) return null
    return { kind: 'selection', pages: [cur.page], text: unit.text, rects: unitRects(cur.page, pl, unit) }
  }

  /** One step forward (1) or back (-1): a unit in the current step mode, or a paragraph. */
  move(dir: 1 | -1, by: 'step' | 'paragraph' = 'step'): Promise<void> {
    return this.enqueue(() => this.step(dir, by === 'paragraph'))
  }

  /** Put the ruler on the first unit near the top of what's on screen. */
  placeAtView(): Promise<void> {
    return this.enqueue(async () => {
      const target = await this.firstVisibleUnit()
      if (target) this.moveTo(target, this.settings.follow === 'fixed')
    })
  }

  /** Jump straight to a saved position (no gliding: this is "open the book here"). */
  goTo(pos: RulerPosition): Promise<void> {
    return this.enqueue(async () => {
      const units = await this.text.unitsOf(pos.page)
      if (!units.length) return
      this.moveTo({ page: pos.page, unit: findUnit(units, pos.index, pos.x) }, false)
      if (this.cur) this.scrollIntoView(this.cur, true)
    })
  }

  /** Move the ruler to the sentence/line under a mouse click. */
  placeAtPoint(clientX: number, clientY: number, pageNumber: number): Promise<void> {
    return this.enqueue(async () => {
      const view = this.viewer.getPageView(pageNumber - 1)
      if (!view) return
      const pl = await this.text.linesOf(pageNumber)
      const units = await this.text.unitsOf(pageNumber)
      const k = view.viewport.width / pl.width
      const box = view.div.getBoundingClientRect()
      const x = (clientX - box.left - view.div.clientLeft) / k
      const y = (clientY - box.top - view.div.clientTop) / k
      // The closest line to the click, then the unit covering that spot on the line.
      const line = lineAt(pl, x, y)
      // In "stays put" mode the book slides so the clicked sentence comes to the focus spot.
      if (line >= 0) this.moveTo({ page: pageNumber, unit: findUnit(units, line, x) }, this.settings.follow === 'fixed')
    })
  }

  /** PDF.js (re)drew a page: its blurred copy is out of date. */
  pageRendered(page: number): void {
    if (this.veils.forget(page)) this.writeWindow()
  }

  /** Scroll back to the reading window (e.g. after scrolling away). */
  returnToPosition(): void {
    if (!this.cur) return
    this.userScrolled = false
    this.scrollIntoView(this.cur, false)
  }

  /** Tell the UI whether the reading window is on screen. Not during our own
   *  scroll animation, so the "back" button doesn't flash while gliding. */
  private reportVisibility(): void {
    let where: 'visible' | 'above' | 'below' | 'none' = 'none'
    const g = this.settings.enabled && this.cur ? this.geometry(this.cur) : null
    if (g) {
      if (this.motion.ours) return
      const c = this.container
      where = g.hole.bottom < c.scrollTop ? 'above' : g.hole.top > c.scrollTop + c.clientHeight ? 'below' : 'visible'
    }
    if (where !== this.lastVisibility) {
      this.lastVisibility = where
      this.onVisibility(where)
    }
  }

  /** Call after zoom or page-layout changes: bring the reading spot back into place. */
  afterLayoutChange(): void {
    const following = !this.userScrolled
    this.motion.claimScroll(400) // PDF.js's own re-scroll isn't the reader
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        this.draw(false)
        if (following && this.settings.enabled && this.cur) this.scrollIntoView(this.cur, true)
      })
    )
  }

  // --- Units -------------------------------------------------------------------------

  private enqueue(op: () => Promise<void>): Promise<void> {
    const run = this.queue.then(op, op)
    this.queue = run.catch(() => {})
    return run
  }

  /** The current unit, if its page is loaded. */
  private unitAt(cur: Cursor): Unit | undefined {
    return this.text.unitsSync(cur.page)?.[cur.unit]
  }

  private async step(dir: 1 | -1, paragraph: boolean): Promise<void> {
    if (!this.text.numPages) return
    // Unit indexes depend on the step mode; if it changes mid-step, this step is moot.
    const mode = this.settings.step
    // Scrolled away from the ruler yourself? Start again from what's on screen.
    if (!this.cur || (this.userScrolled && !this.isOnScreen(this.cur))) {
      const target = await this.firstVisibleUnit()
      if (target) this.moveTo(target, true)
      return
    }
    const target = await stepFrom(this.cur, dir, paragraph, this.text.numPages, (page) => this.text.unitsOf(page))
    if (target && this.settings.step === mode) this.moveTo(target, true)
  }

  private async firstVisibleUnit(): Promise<Cursor | null> {
    if (!this.text.numPages) return null
    const viewTop = this.container.scrollTop + this.container.clientHeight * 0.08
    const start = this.viewer.currentPageNumber
    for (let page = start; page <= Math.min(start + 2, this.text.numPages); page++) {
      const units = await this.text.unitsOf(page)
      for (let i = 0; i < units.length; i++) {
        const g = this.geometry({ page, unit: i })
        if (g && g.hole.top >= viewTop) return { page, unit: i }
      }
    }
    return null
  }

  private moveTo(cur: Cursor, scroll: boolean): void {
    this.cur = cur
    this.userScrolled = false
    this.draw(true)
    if (scroll) this.scrollIntoView(cur, false)
    const pos = this.position
    if (pos) this.onMove(pos)
    // Warm up the neighbours so crossing a page boundary is instant.
    if (cur.page < this.text.numPages) void this.text.linesOf(cur.page + 1)
    if (cur.page > 1) void this.text.linesOf(cur.page - 1)
  }

  // --- Geometry ------------------------------------------------------------------------

  /** Where the paper goes for a cursor, in the scroll container's content coordinates. */
  private geometry(cur: Cursor): ReturnType<typeof paperBox> | null {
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

  private isOnScreen(cur: Cursor): boolean {
    const g = this.geometry(cur)
    if (!g) return false
    const c = this.container
    return g.hole.bottom > c.scrollTop && g.hole.top < c.scrollTop + c.clientHeight
  }

  // --- Drawing ------------------------------------------------------------------------

  /** Redraw at the current position. `animate`: glide there (else jump). */
  private draw(animate: boolean): void {
    const g = this.settings.enabled && this.cur ? this.geometry(this.cur) : null
    this.layer.hidden = !g
    if (!g) {
      this.reportVisibility()
      return
    }

    // The layer covers exactly the scrollable content, so it never adds extra scrolling.
    this.layer.style.width = `${Math.max(this.viewerEl.scrollWidth, this.container.clientWidth)}px`
    this.layer.style.height = `${this.viewerEl.offsetTop + this.viewerEl.offsetHeight}px`

    // Soft paper edge, fading in within the line's own padding.
    this.layer.style.setProperty('--fy', `${Math.max(2, g.size * 0.22)}px`)

    this.motion.movePaper(g.hole, animate)
    this.measurePages()
    this.writeWindow()
  }

  /** Find the pages that could be on screen (or near it) and where they are. */
  private measurePages(): void {
    this.veils.measure([this.viewer.currentPageNumber, this.cur?.page ?? 0], this.text.numPages)
  }

  /** Give each nearby page its frosted piece for the current paper edge. */
  private writeWindow(): void {
    const paper = this.motion.paper
    if (paper) this.veils.write(paper.bottom, this.cur?.page ?? 0, this.settings.blur)
  }

  // --- Scrolling -------------------------------------------------------------------------

  private scrollIntoView(cur: Cursor, instant: boolean): void {
    const g = this.geometry(cur)
    const to = g && scrollTarget(g.hole, g.text, this.container, this.settings.follow, this.settings.edgeAt)
    if (to) this.motion.scrollTo(to.left, to.top, instant)
  }
}
