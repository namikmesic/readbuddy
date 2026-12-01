// The reading ruler: a "piece of paper under the line", but one that knows
// where the lines and sentences actually are.
//
// How it's drawn. A transparent layer sits on top of the PDF.js pages inside the
// scroll container, so it scrolls with the pages for free (pointer-events: none
// lets clicks and text selection pass through). Inside it:
//
//   veil     a frosted sheet (tint + backdrop blur) with a soft-edged window cut
//            out of it by a CSS mask. The window edges are CSS variables
//            (--y0 --y1 --x0 --x1) that our animation updates every frame.
//
// The window always shows whole lines: from the line where the sentence starts to
// the line where it ends. Neighbouring sentences sharing those lines show too; the
// next step simply moves on to the next sentence's lines.
//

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
  /** Where the middle of the reading window sits on screen, % from the top
   *  (30–70; 50 = centered). Named `focusAt` so older saved values don't apply. */
  focusAt: number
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
  focusAt: 50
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

/** One duration and easing for the window and the page scroll, so they move as one. */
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
  private band: { top: number; bottom: number } | null = null
  private bandCheck = 0

  private readonly layer = document.createElement('div')
  private readonly veil = document.createElement('div')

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
    this.veil.className = 'ruler-veil'
    this.layer.append(this.veil)
    this.layer.hidden = true
    container.append(this.layer)

    container.addEventListener('scroll', () => {
      // Tell our own auto-scrolling apart from the user scrolling away.
      if (performance.now() > this.autoScrollUntil) this.userScrolled = true
      // Keep the frosted band covering whatever is on screen.
      if (!this.bandCheck) {
        this.bandCheck = requestAnimationFrame(() => {
          this.bandCheck = 0
          this.ensureBand()
          this.writeWindow()
          this.reportVisibility()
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
    if (settings.focusAt !== prev.focusAt || settings.follow !== prev.follow || settings.step !== prev.step) {
      if (settings.enabled && this.cur) this.scrollIntoView(this.cur, settings.focusAt !== prev.focusAt)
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
      if (target) this.moveTo(target, this.settings.follow === 'fixed')
    })
  }

  /** Jump straight to a saved position (no gliding: this is "open the book here"). */
  goTo(pos: RulerPosition): Promise<void> {
    return this.enqueue(async () => {
      const units = await this.unitsOf(pos.page)
      if (!units.length) return
      this.moveTo({ page: pos.page, unit: this.findUnit(units, pos.index, pos.x) }, false)
      if (this.cur) this.scrollIntoView(this.cur, true)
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
      // In "stays put" mode the book slides so the clicked sentence comes to the focus spot.
      if (line >= 0) this.moveTo({ page: pageNumber, unit: this.findUnit(units, line, x) }, this.settings.follow === 'fixed')
    })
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
      if (performance.now() < this.autoScrollUntil) return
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
    // Sentences show whole lines, so a short sentence on the very same line(s)
    // would look like no movement at all: skip those.
    const linesOf = (u: Unit): string => `${u.rows[0].line}-${u.rows[u.rows.length - 1].line}`
    const shown = `${page}:${linesOf(units[unit])}`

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
      } else if (`${page}:${linesOf(units[unit])}` === shown) {
        continue // same lines as now: nothing would visibly change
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

    const top = Y(Math.min(...lines.map((l) => l.top))) - padY
    const bottom = Y(Math.max(...lines.map((l) => l.bottom))) + padY
    // The window spans the paper edge to edge, like a sheet laid across the page.
    const hole: Box = { left: X(0), right: X(pl.width), top, bottom }
    // The text itself, for deciding whether to scroll sideways when zoomed in.
    const text: Box = {
      left: X(Math.min(...lines.map((l) => Math.min(l.colLeft, l.left)))) - padX,
      right: X(Math.max(...lines.map((l) => Math.max(l.colRight, l.right)))) + padX,
      top,
      bottom
    }

    return { hole, text, size }
  }

  private isOnScreen(cur: Cursor): boolean {
    const g = this.geometry(cur)
    if (!g) return false
    const c = this.container
    return g.hole.bottom > c.scrollTop && g.hole.top < c.scrollTop + c.clientHeight
  }

  // --- Drawing & motion ---------------------------------------------------------------
  //
  // The window and the page scroll are animated by ONE clock, in the same frame.
  // In "stays put" mode both move by the same distance with the same easing, so
  // window-on-screen = window-in-page minus scroll stays exactly constant: the
  // window holds still and the book slides underneath.

  /** Where the window currently is, in content coordinates. */
  private win: Box | null = null
  private layerSize = { width: 0, height: 0 }
  private anim: {
    t0: number
    raf: number
    win?: { from: Box; to: Box }
    scroll?: { fromTop: number; toTop: number; fromLeft: number; toLeft: number }
  } | null = null

  /** Redraw at the current position. `animate`: glide there (else jump). */
  private draw(animate: boolean): void {
    const { style, strength, blur } = this.settings
    const g = this.settings.enabled && this.doc && this.cur ? this.geometry(this.cur) : null
    this.layer.hidden = !g
    if (!g) {
      this.reportVisibility()
      return
    }

    // The layer covers exactly the scrollable content, so it never adds extra scrolling.
    this.layerSize = {
      width: Math.max(this.viewerEl.scrollWidth, this.container.clientWidth),
      height: this.viewerEl.offsetTop + this.viewerEl.offsetHeight
    }
    this.layer.style.width = `${this.layerSize.width}px`
    this.layer.style.height = `${this.layerSize.height}px`

    // Look: tint strength + frosted blur, set as CSS variables.
    const s = strength / 100
    const tint =
      style === 'paper' ? `rgba(var(--paper-rgb), ${0.45 + s * 0.55})` : `rgba(14, 14, 18, ${0.04 + s * 0.76})`
    this.layer.style.setProperty('--glass-bg', tint)
    this.layer.style.setProperty('--glass-filter', blur > 0 ? `blur(${blur}px) saturate(1.35)` : 'none')
    // Soft edges. Vertically the fade stays inside the window's own padding, so the
    // neighbouring lines are fully covered; sideways there's only margin, so it can be wider.
    this.layer.style.setProperty('--fy', `${Math.max(2, g.size * 0.22)}px`)
    this.layer.style.setProperty('--fx', `${Math.max(4, g.size * 0.55)}px`)
    this.veil.classList.toggle('paper', style === 'paper')
    this.veil.classList.toggle('spotlight', style === 'spotlight')

    if (animate && this.win && !reducedMotion()) {
      const anim = this.rebaseAnimation()
      anim.win = { from: { ...this.win }, to: g.hole }
      this.runAnimation()
    } else {
      if (this.anim) this.anim.win = undefined
      this.win = g.hole
    }
    this.ensureBand()
    this.writeWindow()
  }

  /** The frosted veil spans a band of a few screens around the window and the
   *  view (a veil as tall as a 1000-page book would be needlessly expensive). */
  private ensureBand(): void {
    if (!this.win) return
    const c = this.container
    const viewTop = c.scrollTop
    const viewBottom = viewTop + c.clientHeight
    const margin = c.clientHeight * 0.5
    const b = this.band
    if (b && this.win.top >= b.top + margin && this.win.bottom <= b.bottom - margin && viewTop >= b.top && viewBottom <= b.bottom) {
      return
    }
    const top = Math.max(0, Math.min(this.win.top, viewTop) - c.clientHeight * 1.5)
    const bottom = Math.min(this.layerSize.height, Math.max(this.win.bottom, viewBottom) + c.clientHeight * 1.5)
    this.band = { top, bottom }
    this.veil.style.transform = `translateY(${top}px)`
    this.veil.style.width = `${this.layerSize.width}px`
    this.veil.style.height = `${bottom - top}px`
  }

  /** Cut the window into the veil (its mask reads these variables). */
  private writeWindow(): void {
    if (!this.win || !this.band) return
    this.veil.style.setProperty('--y0', `${this.win.top - this.band.top}px`)
    this.veil.style.setProperty('--y1', `${this.win.bottom - this.band.top}px`)
    this.veil.style.setProperty('--x0', `${this.win.left}px`)
    this.veil.style.setProperty('--x1', `${this.win.right}px`)
  }

  /** Restart the clock from where everything is right now (for retargeting mid-move). */
  private rebaseAnimation() {
    const c = this.container
    const now = performance.now()
    if (!this.anim) this.anim = { t0: now, raf: 0 }
    const a = this.anim
    a.t0 = now
    if (a.win && this.win) a.win.from = { ...this.win }
    if (a.scroll) {
      a.scroll.fromTop = c.scrollTop
      a.scroll.fromLeft = c.scrollLeft
    }
    return a
  }

  private runAnimation(): void {
    const a = this.anim
    if (!a || a.raf) return
    const tick = (now: number): void => {
      const t = Math.max(0, Math.min(1, (now - a.t0) / DURATION))
      const e = easeInOutSine(t)
      const lerp = (from: number, to: number): number => from + (to - from) * e
      if (a.win) {
        const { from, to } = a.win
        this.win = {
          left: lerp(from.left, to.left),
          right: lerp(from.right, to.right),
          top: lerp(from.top, to.top),
          bottom: lerp(from.bottom, to.bottom)
        }
      }
      if (a.scroll) {
        this.container.scrollTo(lerp(a.scroll.fromLeft, a.scroll.toLeft), lerp(a.scroll.fromTop, a.scroll.toTop))
      }
      this.ensureBand()
      this.writeWindow()
      if (t < 1 && this.anim === a) {
        a.raf = requestAnimationFrame(tick)
      } else {
        if (this.anim === a) this.anim = null
        setTimeout(() => this.reportVisibility(), 160)
      }
    }
    a.raf = requestAnimationFrame(tick)
  }

  // --- Scrolling -------------------------------------------------------------------------

  private scrollIntoView(cur: Cursor, instant: boolean): void {
    const g = this.geometry(cur)
    if (!g) return
    const c = this.container
    const h = c.clientHeight
    const { hole, text } = g

    // Put the middle of the window at the chosen height (50% = screen center).
    let top: number | undefined
    const focusTop = (hole.top + hole.bottom) / 2 - h * (this.settings.focusAt / 100)
    if (this.settings.follow === 'fixed') top = focusTop
    else if (hole.top < c.scrollTop + h * 0.12 || hole.bottom > c.scrollTop + h * 0.85) top = focusTop

    let left: number | undefined
    if (text.left < c.scrollLeft || text.right > c.scrollLeft + c.clientWidth) left = Math.max(0, text.left)
    if (top === undefined && left === undefined) return

    const maxTop = c.scrollHeight - c.clientHeight
    const toTop = top === undefined ? c.scrollTop : Math.max(0, Math.min(maxTop, top))
    const toLeft = left === undefined ? c.scrollLeft : left

    if (instant || reducedMotion()) {
      this.stopScrollAnimation()
      this.autoScrollUntil = performance.now() + 100
      c.scrollTo(toLeft, toTop)
      setTimeout(() => this.reportVisibility(), 120)
      return
    }
    const anim = this.rebaseAnimation()
    anim.scroll = { fromTop: c.scrollTop, toTop, fromLeft: c.scrollLeft, toLeft }
    this.autoScrollUntil = performance.now() + DURATION + 150
    this.runAnimation()
  }

  /** The user grabbed the wheel/trackpad: stop scrolling for them (the window may finish). */
  private stopScrollAnimation(): void {
    if (this.anim) this.anim.scroll = undefined
  }
}

const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches
