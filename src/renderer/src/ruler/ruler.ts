// The reading ruler: a sheet of paper under what you're reading, except it
// knows where the lines, sentences and paragraphs actually are.
//
// The paper always spans whole lines: it starts under the last line of the current
// unit, even if the next sentence begins on that line.
//
// The parts: the text as lines and units (lines.ts, units.ts, loaded per page by
// pageUnits.ts); where the ruler is and how it moves (position.ts, cursor.ts); where
// that is on screen (placement.ts); the paper itself, drawn and scrolled (paper.ts, with
// motion.ts and veils.ts). This file is the ruler as the app sees it: its settings, and
// the decisions: how the view follows each kind of move, what a settings or layout
// change means.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { Anchor } from '../../../shared/api'
import { ReadingCursor, type MoveKind } from './cursor'
import { PageUnits } from './pageUnits'
import { Paper } from './paper'
import { Placement } from './placement'
import type { Cursor, RulerPosition } from './position'
import type { StepMode } from './units'
import type { ViewerLike } from './veils'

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


export class ReadingRuler {
  private readonly text = new PageUnits(() => this.settings.step)
  private readonly place: Placement
  private readonly cursor: ReadingCursor
  private readonly paper: Paper
  private settings: RulerSettings = { ...DEFAULT_RULER }

  /** Called whenever the ruler moves (for saving the reading position). */
  onMove: (pos: RulerPosition) => void = () => {}
  /** Where the reading window is relative to the view ('none' = ruler off). */
  onVisibility: Paper['onVisibility'] = () => {}

  constructor(container: HTMLDivElement, viewerEl: HTMLDivElement, viewer: ViewerLike) {
    this.place = new Placement(container, viewer, this.text)
    this.paper = new Paper(container, viewerEl, viewer, this.place, () => this.text.numPages)
    this.paper.onVisibility = (where) => this.onVisibility(where)
    this.cursor = new ReadingCursor(this.text, this.place, () => this.settings.step, {
      moved: (cur, kind) => this.moved(cur, kind),
      // Scrolled away from the ruler yourself, and it's off screen.
      lost: (cur) => this.paper.motion.readerScrolled && this.place.where(cur) !== 'visible'
    })
  }

  // --- Public API ------------------------------------------------------------------

  setDocument(doc: PDFDocumentProxy | null): void {
    this.text.setDocument(doc)
    this.cursor.clear()
    this.paper.clear()
    this.draw(false)
  }

  /** The reading position, in a form that survives switching sentence/line mode. */
  get position(): RulerPosition | null {
    return this.cursor.position
  }

  applySettings(settings: RulerSettings): void {
    const prev = this.settings
    const saved = this.position
    this.settings = { ...settings }
    // Switched line / sentence / paragraph: keep the same spot in the text.
    if (saved && prev.step !== settings.step) this.cursor.keep(saved)
    this.draw(true)
    // Position or scrolling mode changed: move the reading spot there right away.
    const cur = this.showing()
    if (cur && (settings.edgeAt !== prev.edgeAt || settings.follow !== prev.follow || settings.step !== prev.step)) {
      this.follow(cur, settings.edgeAt !== prev.edgeAt)
    }
  }

  /** The line / sentence / paragraph under the ruler, as a passage to ask the AI about. */
  currentAnchor(): Anchor | null {
    return this.cursor.anchor()
  }

  /** One step forward (1) or back (-1): a unit in the current step mode, or a paragraph. */
  move(dir: 1 | -1, by: 'step' | 'paragraph' = 'step'): Promise<void> {
    return this.cursor.step(dir, by === 'paragraph')
  }

  /** Put the ruler on the first unit near the top of what's on screen. */
  placeAtView(): Promise<void> {
    return this.cursor.placeAtView()
  }

  /** Jump straight to a saved position (no gliding: this is "open the book here"). */
  goTo(pos: RulerPosition): Promise<void> {
    return this.cursor.goTo(pos)
  }

  /** Move the ruler to the sentence/line under a mouse click. */
  placeAtPoint(clientX: number, clientY: number, pageNumber: number): Promise<void> {
    return this.cursor.placeAtPoint(clientX, clientY, pageNumber)
  }

  /** PDF.js (re)drew a page: its blurred copy is out of date. */
  pageRendered(page: number): void {
    this.paper.pageRendered(page)
  }

  /** Scroll back to the reading window (e.g. after scrolling away). */
  returnToPosition(): void {
    const cur = this.cursor.at
    if (!cur) return
    this.paper.motion.readerScrolled = false
    this.follow(cur, false)
  }

  /** Call after zoom or page-layout changes: bring the reading spot back into place. */
  afterLayoutChange(): void {
    const following = !this.paper.motion.readerScrolled
    this.paper.motion.claimScroll(400) // PDF.js's own re-scroll isn't the reader
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        this.draw(false)
        const cur = this.showing()
        if (following && cur) this.follow(cur, true)
      })
    )
  }

  // --- Following the cursor --------------------------------------------------------

  /** The cursor moved: draw the paper there, and scroll as the move asks. A step glides
   *  there; a click or "start here" only scrolls in "stays put" mode (the book slides so
   *  the sentence comes to the paper edge); opening a book jumps straight there. */
  private moved(cur: Cursor, kind: MoveKind): void {
    this.paper.motion.readerScrolled = false
    this.draw(true)
    if (kind === 'opened') this.follow(cur, true)
    else if (kind === 'step' || this.settings.follow === 'fixed') this.follow(cur, false)
    const pos = this.cursor.position
    if (pos) this.onMove(pos)
  }

  /** Where the paper is (null while the ruler is off or not placed yet). */
  private showing(): Cursor | null {
    return this.settings.enabled ? this.cursor.at : null
  }

  /** Redraw at the current position. `glide`: move there smoothly (else jump). */
  private draw(glide: boolean): void {
    this.paper.show(this.showing(), this.settings.blur, glide)
  }

  /** Scroll so the reading spot sits where the settings say. */
  private follow(cur: Cursor, instant: boolean): void {
    this.paper.scrollTo(cur, this.settings.follow, this.settings.edgeAt, instant)
  }
}
