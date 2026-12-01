// The reading ruler: a "piece of paper under the line", but one that knows
// where the lines and sentences actually are.
//
// How it's drawn. A transparent layer sits on top of the PDF.js pages inside the
// scroll container, so it scrolls with the pages for free (pointer-events: none
// lets clicks and text selection pass through). Inside it:
//
//   veil     a frosted sheet (tint + backdrop blur) with a soft-edged window cut
//            out of it by a CSS mask. The window edges are CSS custom properties
//            (--y0 --y1 --x0 --x1) registered with @property, so the browser can
//            animate them smoothly.
//   patches  two small frosted pieces that cover the parts of the first/last line
//            that belong to the neighbouring sentences.
//
// The veil only covers a band of a few screens around the reading position (a
// frosted layer the height of a 1000-page book would be needlessly expensive).

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { extractLines, type PageLines } from './lines'
import { buildUnits, type StepMode, type Unit } from './units'

export type RulerStyle = 'spotlight' | 'paper'

export interface RulerSettings {
  enabled: boolean
  style: RulerStyle
  /** Step through sentences or lines. */
  step: StepMode
  /** Line mode: how many lines the window shows at once. */
  lines: 1 | 2 | 3
  /** 10–90: how strongly the rest of the page is tinted. */
  strength: number
  /** 0–20 px: frosted-glass blur of the rest of the page. */
  blur: number
  /** 'fixed': the reading position stays at the same height on screen and the
   *  page moves under it. 'edges': only scroll when it nears the edge. */
  follow: 'fixed' | 'edges'
  /** Where the reading position sits on screen in 'fixed' mode (15–60 % from the top). */
  anchor: number
}

export const DEFAULT_RULER: RulerSettings = {
  enabled: false,
  style: 'spotlight',
  step: 'sentence',
  lines: 1,
  // Let the blur hide the surrounding text and keep the tint light: the page's
  // shape stays visible for orientation, without a tiring brightness jump.
  strength: 30,
  blur: 7,
  follow: 'fixed',
  anchor: 35
}

/** A saved reading position: a line, and where on it (sentences can start mid-line). */
export interface RulerPosition {
  page: number // 1-based
  index: number // line index within the page, in reading order
  x?: number
}

/** Internal pointer: a unit (sentence or line) on a page. */
interface Cursor {
  page: number
  unit: number
}

interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/** The parts of PDF.js's PDFViewer the ruler needs. */
interface ViewerLike {
  currentPageNumber: number
  getPageView(index: number): { div: HTMLDivElement; viewport: { width: number } } | undefined
}

/** Shared by the CSS transitions and the scroll animation, so they move as one. */
const DURATION = 360
const easeInOutSine = (t: number): number => -(Math.cos(Math.PI * t) - 1) / 2

export class ReadingRuler {
  private doc: PDFDocumentProxy | null = null
  private cache = new Map<number, Promise<PageLines>>()
  private resolved = new Map<number, PageLines>()
  private unitCache = new Map<string, Unit[]>()
  private cur: Cursor | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private settings: RulerSettings = { ...DEFAULT_RULER }

  private userScrolled = false
  private autoScrollUntil = 0
  private scrollAnim = 0
  private band: { top: number; bottom: number } | null = null
  private bandCheck = 0

  private readonly layer = document.createElement('div')
  private readonly veil = document.createElement('div')
  private readonly patchStart = document.createElement('div')
  private readonly patchEnd = document.createElement('div')

  /** Called whenever the ruler moves (for saving the reading position). */
  onMove: (pos: RulerPosition) => void = () => {}

  constructor(
    private readonly container: HTMLDivElement,
    private readonly viewerEl: HTMLDivElement,
    private readonly viewer: ViewerLike
  ) {
    this.layer.className = 'ruler-layer'
    this.veil.className = 'ruler-veil'
    this.patchStart.className = 'ruler-patch start'
    this.patchEnd.className = 'ruler-patch end'
    this.layer.append(this.veil, this.patchStart, this.patchEnd)
    this.layer.hidden = true
    this.layer.style.setProperty('--dur', `${DURATION}ms`)
    container.append(this.layer)

    container.addEventListener('scroll', () => {
      // Tell our own auto-scrolling apart from the user scrolling away.
      if (performance.now() > this.autoScrollUntil) this.userScrolled = true
      // Keep the frosted band covering whatever is on screen.
      if (!this.bandCheck) {
        this.bandCheck = requestAnimationFrame(() => {
          this.bandCheck = 0
          if (!this.bandCoversView()) this.draw(false)
        })
      }
    })
    // The user grabbing the wheel/trackpad cancels our scroll animation.
    container.addEventListener('wheel', () => this.stopScrollAnimation(), { passive: true })

    // Zoom, window resize, spreads: page sizes change, so redraw (without gliding).
    const ro = new ResizeObserver(() => this.draw(false))
    ro.observe(viewerEl)
    ro.observe(container)
  }

  // --- Public API ------------------------------------------------------------------

  setDocument(doc: PDFDocumentProxy | null): void {
    this.doc = doc
    this.cache.clear()
    this.resolved.clear()
    this.unitCache.clear()
    this.cur = null
    this.band = null
    this.draw(false)
  }

  get enabled(): boolean {
    return this.settings.enabled
  }

  /** The reading position, in a form that survives switching sentence/line mode. */
  get position(): RulerPosition | null {
    const row = this.cur && this.unitsSync(this.cur.page)?.[this.cur.unit]?.rows[0]
    return this.cur && row ? { page: this.cur.page, index: row.line, x: Math.round(row.x0) } : null
  }

  applySettings(settings: RulerSettings): void {
    const prev = this.settings
    const saved = this.position
    this.settings = { ...settings }
    // Switched sentence <-> line: keep the same spot in the text.
    if (saved && prev.step !== settings.step) {
      const units = this.unitsSync(saved.page)
      if (units) this.cur = { page: saved.page, unit: this.findUnit(units, saved.index, saved.x) }
    }
    this.draw(true)
    // Position or scrolling mode changed: move the reading spot there right away.
    if (settings.anchor !== prev.anchor || settings.follow !== prev.follow || settings.step !== prev.step) {
      if (settings.enabled && this.cur) this.scrollIntoView(this.cur, settings.anchor !== prev.anchor)
    }
  }

  /** Text under the ruler. Handy later for "ask AI about this". */
  currentText(): string {
    if (!this.cur) return ''
    return this.group(this.cur)
      .map((u) => u.text)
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

  /** Put the ruler on the first unit near the top of what's on screen. */
  placeAtView(): Promise<void> {
    return this.enqueue(async () => {
      const target = await this.firstVisibleUnit()
      if (target) this.moveTo(target, false)
    })
  }

  /** Jump to a saved position. */
  goTo(pos: RulerPosition, scroll = true): Promise<void> {
    return this.enqueue(async () => {
      const units = await this.unitsOf(pos.page)
      if (!units.length) return
      this.moveTo({ page: pos.page, unit: this.findUnit(units, pos.index, pos.x) }, scroll)
    })
  }

  /** Move the ruler to the sentence/line under a mouse click. */
  placeAtPoint(clientX: number, clientY: number, pageNumber: number): Promise<void> {
    return this.enqueue(async () => {
      const view = this.viewer.getPageView(pageNumber - 1)
      if (!view) return
      const pl = await this.linesOf(pageNumber)
      const units = await this.unitsOf(pageNumber)
      const k = view.viewport.width / pl.width
      const box = view.div.getBoundingClientRect()
      const x = (clientX - box.left - view.div.clientLeft) / k
      const y = (clientY - box.top - view.div.clientTop) / k

      // Closest line to the click...
      let line = -1
      let best = Infinity
      pl.lines.forEach((l, i) => {
        const dy = y < l.top ? l.top - y : y > l.bottom ? y - l.bottom : 0
        const dx = x < l.colLeft ? l.colLeft - x : x > l.colRight ? x - l.colRight : 0
        const score = dy * 2 + dx
        if (dy < l.size * 1.5 && score < best) {
          line = i
          best = score
        }
      })
      // ...then the unit covering that spot on the line.
      if (line >= 0) this.moveTo({ page: pageNumber, unit: this.findUnit(units, line, x) }, false)
    })
  }

  /** Call after zoom or page-layout changes: bring the reading spot back into place. */
  afterLayoutChange(): void {
    const following = !this.userScrolled
    this.autoScrollUntil = performance.now() + 400 // PDF.js's own re-scroll isn't the user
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

  private linesOf(page: number): Promise<PageLines> {
    let p = this.cache.get(page)
    if (!p) {
      const doc = this.doc
      if (!doc) return Promise.resolve({ width: 1, height: 1, lines: [] })
      p = doc.getPage(page).then(async (pdfPage) => {
        const viewport = pdfPage.getViewport({ scale: 1 })
        const pl = extractLines(await pdfPage.getTextContent(), viewport)
        if (this.doc === doc) this.resolved.set(page, pl)
        return pl
      })
      this.cache.set(page, p)
    }
    return p
  }

  private async unitsOf(page: number): Promise<Unit[]> {
    await this.linesOf(page)
    return this.unitsSync(page) ?? []
  }

  /** Units for a page whose lines are already loaded (else undefined). */
  private unitsSync(page: number): Unit[] | undefined {
    const pl = this.resolved.get(page)
    if (!pl) return undefined
    const key = `${page}:${this.settings.step}`
    let units = this.unitCache.get(key)
    if (!units) {
      units = buildUnits(pl, this.settings.step)
      this.unitCache.set(key, units)
    }
    return units
  }

  /** The unit that contains line `line` at horizontal position `x`. */
  private findUnit(units: Unit[], line: number, x?: number): number {
    let fallback = -1
    for (let i = 0; i < units.length; i++) {
      for (const r of units[i].rows) {
        if (r.line !== line) continue
        if (fallback < 0) fallback = i
        if (x === undefined || (x >= r.x0 - 1 && x <= r.x1 + 1)) return i
      }
    }
    if (fallback >= 0) return fallback
    // Line not in any unit (shouldn't happen): nearest unit after it.
    const after = units.findIndex((u) => u.rows[0].line >= line)
    return after >= 0 ? after : Math.max(0, units.length - 1)
  }

  /** The units shown together: one sentence, or N lines of the same block. */
  private group(cur: Cursor): Unit[] {
    const units = this.unitsSync(cur.page)
    const pl = this.resolved.get(cur.page)
    const first = units?.[cur.unit]
    if (!units || !pl || !first) return []
    const out = [first]
    if (this.settings.step === 'line') {
      const block = pl.lines[first.rows[0].line].block
      for (let i = 1; i < this.settings.lines; i++) {
        const u = units[cur.unit + i]
        if (!u || pl.lines[u.rows[0].line].block !== block) break
        out.push(u)
      }
    }
    return out
  }

  private async step(dir: 1 | -1, paragraph: boolean): Promise<void> {
    if (!this.doc) return
    // Scrolled away from the ruler yourself? Start again from what's on screen.
    if (!this.cur || (this.userScrolled && !this.isOnScreen(this.cur))) {
      const target = await this.firstVisibleUnit()
      if (target) this.moveTo(target, true)
      return
    }

    let { page, unit } = this.cur
    let units = await this.unitsOf(page)
    // A window of N lines advances by N lines, like moving the paper down.
    let remaining = paragraph ? Infinity : this.settings.step === 'line' ? this.settings.lines : 1

    for (let guard = 0; guard < 10000; guard++) {
      unit += dir
      while (unit < 0 || unit >= units.length) {
        page += dir
        if (page < 1 || page > this.doc.numPages) return // start/end of the book
        units = await this.unitsOf(page)
        unit = dir > 0 ? 0 : units.length - 1
      }
      if (paragraph) {
        // Forward: the next paragraph start. Backward: the start of the current
        // paragraph, or of the previous one if we're already at a start.
        if (units[unit].paraStart) break
      } else if (--remaining <= 0) {
        break
      }
    }
    this.moveTo({ page, unit }, true)
  }

  private async firstVisibleUnit(): Promise<Cursor | null> {
    if (!this.doc) return null
    const viewTop = this.container.scrollTop + this.container.clientHeight * 0.08
    const start = this.viewer.currentPageNumber
    for (let page = start; page <= Math.min(start + 2, this.doc.numPages); page++) {
      const units = await this.unitsOf(page)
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
    if (this.doc && cur.page < this.doc.numPages) this.linesOf(cur.page + 1)
    if (cur.page > 1) this.linesOf(cur.page - 1)
  }

  // --- Geometry ------------------------------------------------------------------------

  /** Where things go, in the scroll container's content coordinates. */
  private geometry(cur: Cursor) {
    const pl = this.resolved.get(cur.page)
    const view = this.viewer.getPageView(cur.page - 1)
    const units = this.group(cur)
    if (!pl || !view || !units.length) return null

    const k = view.viewport.width / pl.width // PDF.js zoom, CSS px per unit
    const box = view.div.getBoundingClientRect()
    const cBox = this.container.getBoundingClientRect()
    const ox = box.left - cBox.left + this.container.scrollLeft + view.div.clientLeft
    const oy = box.top - cBox.top + this.container.scrollTop + view.div.clientTop
    const X = (x: number): number => ox + x * k
    const Y = (y: number): number => oy + y * k

    const rows = units.flatMap((u) => u.rows)
    const lines = rows.map((r) => pl.lines[r.line])
    const size = Math.max(...lines.map((l) => l.size)) * k
    const padX = size * 0.6
    const padY = size * 0.25

    const hole: Box = {
      left: X(Math.min(...lines.map((l) => Math.min(l.colLeft, l.left)))) - padX,
      right: X(Math.max(...lines.map((l) => Math.max(l.colRight, l.right)))) + padX,
      top: Y(Math.min(...lines.map((l) => l.top))) - padY,
      bottom: Y(Math.max(...lines.map((l) => l.bottom))) + padY
    }

    // Patches: the parts of the first/last line outside the sentence.
    const first = rows[0]
    const last = rows[rows.length - 1]
    const firstLine = lines[0]
    const lastLine = lines[lines.length - 1]
    const gapBelowFirst = lines.length > 1 ? (Y(lines[1].top) - Y(firstLine.bottom)) / 2 : padY
    const gapAboveLast = lines.length > 1 ? (Y(lastLine.top) - Y(lines[lines.length - 2].bottom)) / 2 : padY
    const start: Box | null =
      first.x0 > firstLine.left + 1
        ? { left: hole.left, right: X(first.x0) - size * 0.1, top: hole.top, bottom: Y(firstLine.bottom) + gapBelowFirst }
        : null
    const end: Box | null =
      last.x1 < lastLine.right - 1
        ? { left: X(last.x1) + size * 0.15, right: hole.right, top: Y(lastLine.top) - gapAboveLast, bottom: hole.bottom }
        : null

    return { hole, start, end, size }
  }

  private isOnScreen(cur: Cursor): boolean {
    const g = this.geometry(cur)
    if (!g) return false
    const c = this.container
    return g.hole.bottom > c.scrollTop && g.hole.top < c.scrollTop + c.clientHeight
  }

  private bandCoversView(): boolean {
    if (!this.band || this.layer.hidden) return true
    const c = this.container
    return this.band.top <= c.scrollTop && this.band.bottom >= c.scrollTop + c.clientHeight
  }

  // --- Drawing ---------------------------------------------------------------------------

  /** Redraw at the current position. `animate`: glide there (else jump). */
  private draw(animate: boolean): void {
    const { style, strength, blur } = this.settings
    const g = this.settings.enabled && this.doc && this.cur ? this.geometry(this.cur) : null
    this.layer.hidden = !g
    if (!g) return

    // The layer covers exactly the scrollable content, so it never adds extra scrolling.
    const layerW = Math.max(this.viewerEl.scrollWidth, this.container.clientWidth)
    const layerH = this.viewerEl.offsetTop + this.viewerEl.offsetHeight
    this.layer.style.width = `${layerW}px`
    this.layer.style.height = `${layerH}px`

    // Look: tint strength + frosted blur, shared by veil and patches via CSS variables.
    const s = strength / 100
    const tint =
      style === 'paper' ? `rgba(var(--paper-rgb), ${0.45 + s * 0.55})` : `rgba(14, 14, 18, ${0.04 + s * 0.76})`
    this.layer.style.setProperty('--glass-bg', tint)
    this.layer.style.setProperty('--glass-filter', blur > 0 ? `blur(${blur}px) saturate(1.35)` : 'none')
    // Soft edges. Vertically the fade stays inside the window's own padding, so the
    // neighbouring lines are fully covered; sideways there's only margin, so it can be wider.
    this.layer.style.setProperty('--fy', `${Math.max(2, g.size * 0.22)}px`)
    this.layer.style.setProperty('--fx', `${Math.max(4, g.size * 0.55)}px`)
    this.layer.style.setProperty('--fp', `${Math.max(3, g.size * 0.3)}px`)
    this.veil.classList.toggle('paper', style === 'paper')
    this.veil.classList.toggle('spotlight', style === 'spotlight')

    // The veil spans a band of a few screens around the reading spot and the view.
    // When it has to move, it first jumps without animation, keeping the window
    // visually in place, then the window glides to its new spot.
    const c = this.container
    const viewTop = c.scrollTop
    const viewBottom = viewTop + c.clientHeight
    const margin = c.clientHeight * 0.5
    const needsNewBand =
      !this.band ||
      g.hole.top < this.band.top + margin ||
      g.hole.bottom > this.band.bottom - margin ||
      viewTop < this.band.top ||
      viewBottom > this.band.bottom
    if (needsNewBand) {
      const old = this.band
      const top = Math.max(0, Math.min(g.hole.top, viewTop) - c.clientHeight * 1.5)
      const bottom = Math.min(layerH, Math.max(g.hole.bottom, viewBottom) + c.clientHeight * 1.5)
      this.band = { top, bottom }
      this.instantly(this.veil, () => {
        this.veil.style.transform = `translateY(${top}px)`
        this.veil.style.width = `${layerW}px`
        this.veil.style.height = `${bottom - top}px`
        if (old) {
          // Re-express the current window relative to the new band (no visual change).
          const shift = top - old.top
          for (const v of ['--y0', '--y1']) {
            const value = parseFloat(this.veil.style.getPropertyValue(v)) || 0
            this.veil.style.setProperty(v, `${value - shift}px`)
          }
        }
      })
    }

    const band = this.band!
    const setWindow = (): void => {
      this.veil.style.setProperty('--y0', `${g.hole.top - band.top}px`)
      this.veil.style.setProperty('--y1', `${g.hole.bottom - band.top}px`)
      this.veil.style.setProperty('--x0', `${g.hole.left}px`)
      this.veil.style.setProperty('--x1', `${g.hole.right}px`)
      this.placePatch(this.patchStart, style === 'spotlight' ? g.start : null)
      this.placePatch(this.patchEnd, g.end)
    }
    if (animate) setWindow()
    else this.instantly(this.layer, setWindow)
  }

  private placePatch(el: HTMLElement, box: Box | null): void {
    el.style.opacity = box ? '1' : '0'
    if (!box) return
    el.style.transform = `translate(${box.left}px, ${box.top}px)`
    el.style.width = `${Math.max(0, box.right - box.left)}px`
    el.style.height = `${Math.max(0, box.bottom - box.top)}px`
  }

  /** Apply style changes with transitions switched off (for jumps, zoom, resize). */
  private instantly(el: HTMLElement, apply: () => void): void {
    el.classList.add('ruler-instant')
    apply()
    void el.offsetWidth // force the browser to apply the styles now
    el.classList.remove('ruler-instant')
  }

  // --- Scrolling -------------------------------------------------------------------------

  private scrollIntoView(cur: Cursor, instant: boolean): void {
    const g = this.geometry(cur)
    if (!g) return
    const c = this.container
    const h = c.clientHeight
    const { hole } = g

    let top: number | undefined
    const anchorTop = hole.top - h * (this.settings.anchor / 100)
    if (this.settings.follow === 'fixed') top = anchorTop
    else if (hole.top < c.scrollTop + h * 0.12 || hole.bottom > c.scrollTop + h * 0.85) top = anchorTop

    let left: number | undefined
    if (hole.left < c.scrollLeft || hole.right > c.scrollLeft + c.clientWidth) left = Math.max(0, hole.left)
    if (top === undefined && left === undefined) return

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    this.animateScroll(top, left, instant || reduceMotion)
  }

  /** Scroll with the same duration and easing as the window's CSS transition,
   *  so in "line stays put" mode the window holds still while the text flows. */
  private animateScroll(top: number | undefined, left: number | undefined, instant: boolean): void {
    const c = this.container
    this.stopScrollAnimation()
    const maxTop = c.scrollHeight - c.clientHeight
    const toTop = top === undefined ? c.scrollTop : Math.max(0, Math.min(maxTop, top))
    const toLeft = left === undefined ? c.scrollLeft : left
    this.autoScrollUntil = performance.now() + (instant ? 100 : DURATION + 150)
    if (instant) {
      c.scrollTo(toLeft, toTop)
      return
    }
    const fromTop = c.scrollTop
    const fromLeft = c.scrollLeft
    const t0 = performance.now()
    const frame = (now: number): void => {
      const t = Math.min(1, (now - t0) / DURATION)
      const e = easeInOutSine(t)
      c.scrollTo(fromLeft + (toLeft - fromLeft) * e, fromTop + (toTop - fromTop) * e)
      this.scrollAnim = t < 1 ? requestAnimationFrame(frame) : 0
    }
    this.scrollAnim = requestAnimationFrame(frame)
  }

  private stopScrollAnimation(): void {
    if (this.scrollAnim) cancelAnimationFrame(this.scrollAnim)
    this.scrollAnim = 0
  }
}
