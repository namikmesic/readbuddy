// The reading ruler: a "piece of paper under the line", but one that knows
// where the lines actually are.
//
// How it's drawn: a transparent layer sits on top of the PDF.js pages inside the
// scroll container. It scrolls with the pages for free, and `pointer-events: none`
// lets clicks and text selection pass straight through to the text below.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { extractLines, type Line, type PageLines } from './lines'

export type RulerStyle = 'spotlight' | 'paper' | 'underline' | 'tint'

export interface RulerSettings {
  enabled: boolean
  style: RulerStyle
  /** How many lines the ruler shows at once. */
  lines: 1 | 2 | 3
  /** 10–90: dimming strength / opacity / thickness, depending on style. */
  strength: number
  /** Color for underline and tint. */
  color: string
  /** 'fixed': the line stays at the same height on screen and the page scrolls
   *  (like a teleprompter). 'edges': only scroll when the line nears the edge. */
  follow: 'fixed' | 'edges'
  /** Where the line sits on screen in 'fixed' mode, 15–60 (% from the top). */
  anchor: number
}

export const DEFAULT_RULER: RulerSettings = {
  enabled: false,
  style: 'spotlight',
  lines: 1,
  strength: 55,
  color: '#ffd54a',
  follow: 'fixed',
  anchor: 35
}

export interface RulerPosition {
  page: number // 1-based
  index: number // line index within the page, in reading order
}

/** The parts of PDF.js's PDFViewer the ruler needs. */
interface ViewerLike {
  currentPageNumber: number
  getPageView(index: number): { div: HTMLDivElement; viewport: { width: number } } | undefined
}

export class ReadingRuler {
  private doc: PDFDocumentProxy | null = null
  private cache = new Map<number, Promise<PageLines>>()
  /** Same data as `cache`, for pages whose lines are already computed. */
  private resolved = new Map<number, PageLines>()
  private pos: RulerPosition | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private settings: RulerSettings = { ...DEFAULT_RULER }
  /** True once the user scrolled by themselves (wheel, scrollbar, PageDown...). */
  private userScrolled = false
  /** Scroll events before this time are our own smooth auto-scroll. */
  private autoScrollUntil = 0

  private readonly layer = document.createElement('div')
  private readonly spot = document.createElement('div')
  private readonly paper = document.createElement('div')
  private readonly underline = document.createElement('div')
  private readonly tint = document.createElement('div')

  /** Called whenever the ruler moves (for saving the reading position). */
  onMove: (pos: RulerPosition) => void = () => {}

  constructor(
    private readonly container: HTMLDivElement,
    private readonly viewerEl: HTMLDivElement,
    private readonly viewer: ViewerLike
  ) {
    this.layer.className = 'ruler-layer'
    this.spot.className = 'ruler-spot'
    this.paper.className = 'ruler-paper'
    this.underline.className = 'ruler-underline'
    this.tint.className = 'ruler-tint'
    this.layer.append(this.spot, this.paper, this.underline, this.tint)
    this.layer.hidden = true
    container.append(this.layer)

    // Tell our own auto-scrolling apart from the user scrolling away.
    container.addEventListener('scroll', () => {
      if (performance.now() > this.autoScrollUntil) this.userScrolled = true
    })

    // Zoom, window resize, spreads: page sizes change, so redraw.
    const ro = new ResizeObserver(() => this.render())
    ro.observe(viewerEl)
    ro.observe(container)
  }

  // --- Public API ---------------------------------------------------------------

  setDocument(doc: PDFDocumentProxy | null): void {
    this.doc = doc
    this.cache.clear()
    this.resolved.clear()
    this.pos = null
    this.render()
  }

  get enabled(): boolean {
    return this.settings.enabled
  }

  get position(): RulerPosition | null {
    return this.pos
  }

  applySettings(settings: RulerSettings): void {
    const prev = this.settings
    this.settings = { ...settings }
    this.render()
    // Position or scrolling mode changed: move the current line there right away,
    // so the slider gives live feedback instead of waiting for the next keypress.
    if (settings.anchor !== prev.anchor || settings.follow !== prev.follow) {
      const pl = this.pos && this.resolved.get(this.pos.page)
      if (settings.enabled && this.pos && pl) this.scrollIntoView(pl, this.pos, true)
    }
  }

  /** Text of the line(s) under the ruler. Handy later for "ask AI about this". */
  async currentText(): Promise<string> {
    if (!this.pos) return ''
    const { lines } = await this.linesOf(this.pos.page)
    return lines
      .slice(this.pos.index, this.pos.index + this.settings.lines)
      .map((l) => l.text)
      .join(' ')
  }

  next(): Promise<void> {
    return this.enqueue(() => this.step(+1, false))
  }
  prev(): Promise<void> {
    return this.enqueue(() => this.step(-1, false))
  }
  nextParagraph(): Promise<void> {
    return this.enqueue(() => this.step(+1, true))
  }
  prevParagraph(): Promise<void> {
    return this.enqueue(() => this.step(-1, true))
  }

  /** Put the ruler on the first line near the top of what's on screen. */
  placeAtView(): Promise<void> {
    return this.enqueue(async () => {
      const target = await this.firstVisibleLine()
      if (target) await this.moveTo(target, false)
    })
  }

  /** Jump to a saved position. */
  goTo(pos: RulerPosition, scroll = true): Promise<void> {
    return this.enqueue(async () => {
      const { lines } = await this.linesOf(pos.page)
      if (!lines.length) return
      await this.moveTo({ page: pos.page, index: Math.min(pos.index, lines.length - 1) }, scroll)
    })
  }

  /** Move the ruler to the line under a mouse click. */
  placeAtPoint(clientX: number, clientY: number, pageNumber: number): Promise<void> {
    return this.enqueue(async () => {
      const view = this.viewer.getPageView(pageNumber - 1)
      if (!view) return
      const pl = await this.linesOf(pageNumber)
      const k = view.viewport.width / pl.width
      const box = view.div.getBoundingClientRect()
      const x = (clientX - box.left - view.div.clientLeft) / k
      const y = (clientY - box.top - view.div.clientTop) / k

      let best = -1
      let bestScore = Infinity
      pl.lines.forEach((l, i) => {
        const dy = y < l.top ? l.top - y : y > l.bottom ? y - l.bottom : 0
        const dx = x < l.colLeft ? l.colLeft - x : x > l.colRight ? x - l.colRight : 0
        const score = dy * 2 + dx
        if (dy < l.size * 1.5 && score < bestScore) {
          best = i
          bestScore = score
        }
      })
      if (best >= 0) await this.moveTo({ page: pageNumber, index: best }, false)
    })
  }

  /** Call after zoom or page-layout changes: once the pages have been re-laid
   *  out, bring the ruler's line back to its usual spot on screen. */
  afterLayoutChange(): void {
    const following = !this.userScrolled
    this.autoScrollUntil = performance.now() + 400 // PDF.js's own re-scroll isn't the user
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        this.render()
        const pl = this.pos && this.resolved.get(this.pos.page)
        if (following && this.settings.enabled && this.pos && pl) this.scrollIntoView(pl, this.pos, true)
      })
    )
  }

  /** Redraw at the current position (after zoom, resize, settings change...). */
  render(): void {
    const show = this.settings.enabled && this.doc && this.pos
    this.layer.hidden = !show
    if (!show || !this.pos) return
    const pl = this.resolved.get(this.pos.page)
    if (pl) this.draw(pl, this.pos)
  }

  // --- Navigation internals --------------------------------------------------------

  /** Serialize moves, so fast key repeats are applied in order. */
  private enqueue(op: () => Promise<void>): Promise<void> {
    const run = this.queue.then(op, op)
    this.queue = run.catch(() => {})
    return run
  }

  private linesOf(page: number): Promise<PageLines> {
    let p = this.cache.get(page)
    if (!p) {
      const doc = this.doc
      if (!doc) return Promise.resolve({ width: 1, height: 1, lines: [] })
      p = doc.getPage(page).then(async (pdfPage) => {
        const viewport = pdfPage.getViewport({ scale: 1 })
        const content = await pdfPage.getTextContent()
        const pl = extractLines(content, viewport)
        if (this.doc === doc) this.resolved.set(page, pl)
        return pl
      })
      this.cache.set(page, p)
    }
    return p
  }

  private async step(dir: 1 | -1, paragraph: boolean): Promise<void> {
    if (!this.doc) return
    // Scrolled away from the ruler yourself? Start again from what's on screen.
    if (!this.pos || (this.userScrolled && !this.isOnScreen(this.pos))) {
      const target = await this.firstVisibleLine()
      if (target) await this.moveTo(target, true)
      return
    }

    let { page, index } = this.pos
    let lines = (await this.linesOf(page)).lines
    // A window of N lines advances by N lines, like turning the paper.
    let remaining = paragraph ? Infinity : this.settings.lines

    for (let guard = 0; guard < 5000; guard++) {
      index += dir
      while (index < 0 || index >= lines.length) {
        page += dir
        if (page < 1 || page > this.doc.numPages) return // start/end of the book
        lines = (await this.linesOf(page)).lines
        index = dir > 0 ? 0 : lines.length - 1
      }
      if (paragraph) {
        // Forward: the next paragraph start. Backward: the start of the current
        // paragraph, or of the previous one if we're already at a start.
        if (lines[index].paraStart) break
      } else if (--remaining <= 0) {
        break
      }
    }
    await this.moveTo({ page, index }, true)
  }

  private async firstVisibleLine(): Promise<RulerPosition | null> {
    if (!this.doc) return null
    const viewTop = this.container.scrollTop + this.container.clientHeight * 0.08
    const start = this.viewer.currentPageNumber
    for (let page = start; page <= Math.min(start + 2, this.doc.numPages); page++) {
      const pl = await this.linesOf(page)
      for (let i = 0; i < pl.lines.length; i++) {
        const r = this.screenRect(pl, page, pl.lines[i])
        if (r && r.top >= viewTop) return { page, index: i }
      }
    }
    return null
  }

  private async moveTo(pos: RulerPosition, scroll: boolean): Promise<void> {
    this.pos = pos
    this.userScrolled = false
    const pl = await this.linesOf(pos.page)
    this.draw(pl, pos)
    if (scroll) this.scrollIntoView(pl, pos)
    this.onMove(pos)
    // Warm up the neighbours so crossing a page boundary is instant.
    if (this.doc && pos.page < this.doc.numPages) this.linesOf(pos.page + 1)
    if (pos.page > 1) this.linesOf(pos.page - 1)
  }

  // --- Geometry & drawing -----------------------------------------------------------

  /** A line's rectangle in the scroll container's content coordinates. */
  private screenRect(pl: PageLines, page: number, l: Line, from = l.left, to = l.right) {
    const view = this.viewer.getPageView(page - 1)
    if (!view) return null
    const k = view.viewport.width / pl.width // PDF.js zoom (in CSS px per unit)
    const box = view.div.getBoundingClientRect()
    const cBox = this.container.getBoundingClientRect()
    const x0 = box.left - cBox.left + this.container.scrollLeft + view.div.clientLeft
    const y0 = box.top - cBox.top + this.container.scrollTop + view.div.clientTop
    return { left: x0 + from * k, right: x0 + to * k, top: y0 + l.top * k, bottom: y0 + l.bottom * k, k }
  }

  /** The window: current line plus the next N-1 lines of the same column. */
  private windowRect(pl: PageLines, pos: RulerPosition) {
    const first = pl.lines[pos.index]
    if (!first) return null
    let bottomLine = first
    for (let i = 1; i < this.settings.lines; i++) {
      const l = pl.lines[pos.index + i]
      if (!l || l.block !== first.block || l.top < bottomLine.top) break
      bottomLine = l
    }
    const left = Math.min(first.colLeft, first.left)
    const right = Math.max(first.colRight, first.right)
    const top = this.screenRect(pl, pos.page, first, left, right)
    const bottom = this.screenRect(pl, pos.page, bottomLine)
    if (!top || !bottom) return null
    const pad = first.size * top.k
    return {
      left: top.left - pad * 0.6,
      right: top.right + pad * 0.6,
      top: top.top - pad * 0.2,
      bottom: bottom.bottom + pad * 0.2,
      lineBottom: bottom.bottom,
      size: pad
    }
  }

  private draw(pl: PageLines, pos: RulerPosition): void {
    const { style, strength, color } = this.settings
    const show = this.settings.enabled && this.doc
    this.layer.hidden = !show
    if (!show) return
    const w = this.windowRect(pl, pos)
    if (!w) return

    // Layer covers exactly the scrollable content, so shadows don't extend scrolling.
    this.layer.style.width = `${Math.max(this.viewerEl.scrollWidth, this.container.clientWidth)}px`
    this.layer.style.height = `${this.viewerEl.offsetTop + this.viewerEl.offsetHeight}px`

    const s = strength / 100
    const place = (el: HTMLElement, left: number, top: number, width: number, height: number): void => {
      el.style.transform = `translate(${left}px, ${top}px)`
      el.style.width = `${Math.max(0, width)}px`
      el.style.height = `${Math.max(0, height)}px`
    }

    this.spot.hidden = style !== 'spotlight'
    this.paper.hidden = style !== 'paper'
    this.underline.hidden = style !== 'underline'
    this.tint.hidden = style !== 'tint'

    if (style === 'spotlight') {
      place(this.spot, w.left, w.top, w.right - w.left, w.bottom - w.top)
      this.spot.style.setProperty('--dim', String(0.1 + s * 0.8))
    } else if (style === 'paper') {
      const top = w.bottom + w.size * 0.1
      place(this.paper, 0, top, this.layer.offsetWidth, this.layer.offsetHeight - top)
      this.paper.style.opacity = String(0.55 + s * 0.45)
    } else if (style === 'underline') {
      const thickness = Math.max(2, Math.round(1 + s * 5))
      place(this.underline, w.left, w.lineBottom + w.size * 0.12, w.right - w.left, thickness)
      this.underline.style.background = color
    } else {
      place(this.tint, w.left, w.top, w.right - w.left, w.bottom - w.top)
      this.tint.style.background = color
      this.tint.style.opacity = String(0.15 + s * 0.5)
    }
  }

  private isOnScreen(pos: RulerPosition): boolean {
    const pl = this.resolved.get(pos.page)
    const w = pl && this.windowRect(pl, pos)
    if (!w) return false
    const c = this.container
    return w.bottom > c.scrollTop && w.top < c.scrollTop + c.clientHeight
  }

  private scrollIntoView(pl: PageLines, pos: RulerPosition, instant = false): void {
    const w = this.windowRect(pl, pos)
    if (!w) return
    const c = this.container
    const h = c.clientHeight
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const behavior: ScrollBehavior = reduceMotion || instant ? 'auto' : 'smooth'

    let top: number | undefined
    const anchorTop = w.top - h * (this.settings.anchor / 100)
    if (this.settings.follow === 'fixed') {
      top = anchorTop
    } else if (w.top < c.scrollTop + h * 0.12 || w.bottom > c.scrollTop + h * 0.85) {
      top = anchorTop
    }

    let left: number | undefined
    if (w.left < c.scrollLeft || w.right > c.scrollLeft + c.clientWidth) {
      left = Math.max(0, w.left - 24)
    }
    if (top !== undefined || left !== undefined) {
      this.autoScrollUntil = performance.now() + (behavior === 'smooth' ? 900 : 100)
      c.scrollTo({ top, left, behavior })
    }
  }
}
