// The reading ruler: a sheet of paper under what you're reading, except it
// knows where the lines, sentences and paragraphs actually are.
//
// How it's drawn. A transparent layer sits on top of the PDF.js pages inside the
// scroll container, so it scrolls with the pages for free (pointer-events: none
// lets clicks and text selection pass through). Inside it:
//
//   veils  the "paper": a blurred copy of each page laid exactly over it. The copy
//          is made once, right after PDF.js draws the page (at a resolution that
//          matches the blur: low for strong blur, full for light). A live backdrop blur would smear the
//          page's white into the dark background and fade out near the window
//          edges, because it can only see what's on screen. Each piece has a role:
//            pages already read    no veil, sharp (also the left page of a spread
//                                  once you're on the right one)
//            current page          frosted from the paper edge down (a CSS mask
//                                  starts at --y1, updated every animation frame)
//            pages after it        fully frosted
//
// The paper always spans whole lines: it starts under the last line of the current
// unit, even if the next sentence begins on that line.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { Anchor } from '../../../shared/api'
import { extractLines, type PageLines } from './lines'
import { buildUnits, type StepMode, type Unit } from './units'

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

/** Internal pointer: a unit (line, sentence or paragraph) on a page. */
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
  getPageView(
    index: number
  ): { div: HTMLDivElement; viewport: { width: number }; canvas?: HTMLCanvasElement | null } | undefined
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
  private scrollCheck = 0

  private readonly layer = document.createElement('div')
  /** Pool of frosted pieces, one per page on or near the screen. */
  private readonly veils: HTMLDivElement[] = []
  /** Pages that could be on screen, with their boxes in content coordinates. */
  private pageBoxes: { page: number; box: Box }[] = []
  /** Blurred copies of rendered pages, keyed by page number. */
  private blurred = new Map<number, { canvas: HTMLCanvasElement; source: HTMLCanvasElement; blur: number }>()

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

    container.addEventListener('scroll', () => {
      // Tell our own auto-scrolling apart from the user scrolling away.
      if (performance.now() > this.autoScrollUntil) this.userScrolled = true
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
    this.pageBoxes = []
    this.blurred.clear()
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
    // Switched line / sentence / paragraph: keep the same spot in the text.
    if (saved && prev.step !== settings.step) {
      const units = this.unitsSync(saved.page)
      if (units) this.cur = { page: saved.page, unit: this.findUnit(units, saved.index, saved.x) }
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
    const pl = cur && this.resolved.get(cur.page)
    const unit = cur && this.group(cur)[0]
    if (!cur || !pl || !unit) return null
    const rects = unit.rows.map((r) => {
      const l = pl.lines[r.line]
      return {
        page: cur.page,
        x: r.x0 / pl.width,
        y: l.top / pl.height,
        w: (r.x1 - r.x0) / pl.width,
        h: (l.bottom - l.top) / pl.height
      }
    })
    return { kind: 'selection', pages: [cur.page], text: unit.text, rects }
  }

  /** Text under the ruler. */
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

  /** PDF.js (re)drew a page: its blurred copy is out of date. */
  pageRendered(page: number): void {
    this.blurred.delete(page)
    if (this.pageBoxes.some((p) => p.page === page)) this.writeWindow()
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

  /** The current unit (as a list, for the geometry code). */
  private group(cur: Cursor): Unit[] {
    const unit = this.unitsSync(cur.page)?.[cur.unit]
    return unit && this.resolved.has(cur.page) ? [unit] : []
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
    // The paper sits under the unit's last line. A short sentence ending on that
    // same line wouldn't move the paper at all, so skip those.
    const edgeLine = (u: Unit): number => u.rows[u.rows.length - 1].line
    const shown = `${page}:${edgeLine(units[unit])}`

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
      } else if (`${page}:${edgeLine(units[unit])}` !== shown) {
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

    // Soft paper edge, fading in within the line's own padding.
    this.layer.style.setProperty('--fy', `${Math.max(2, g.size * 0.22)}px`)

    if (animate && this.win && !reducedMotion()) {
      const anim = this.rebaseAnimation()
      anim.win = { from: { ...this.win }, to: g.hole }
      this.runAnimation()
    } else {
      if (this.anim) this.anim.win = undefined
      this.win = g.hole
    }
    this.measurePages()
    this.writeWindow()
  }

  /** Find the pages that could be on screen (or near it) and where they are. */
  private measurePages(): void {
    const c = this.container
    const numPages = this.doc?.numPages ?? 0
    const cBox = c.getBoundingClientRect()
    const near = new Set<number>()
    for (const center of [this.viewer.currentPageNumber, this.cur?.page ?? 0]) {
      for (let p = center - 6; p <= center + 6; p++) if (p >= 1 && p <= numPages) near.add(p)
    }
    const top = c.scrollTop - c.clientHeight
    const bottom = c.scrollTop + c.clientHeight * 2
    this.pageBoxes = []
    this.blurred.clear()
    for (const page of [...near].sort((a, b) => a - b)) {
      const div = this.viewer.getPageView(page - 1)?.div
      if (!div) continue
      const r = div.getBoundingClientRect()
      const left = r.left - cBox.left + c.scrollLeft + div.clientLeft
      const y = r.top - cBox.top + c.scrollTop + div.clientTop
      const box = { left, top: y, right: left + div.clientWidth, bottom: y + div.clientHeight }
      if (box.bottom >= top && box.top <= bottom) this.pageBoxes.push({ page, box })
    }
  }

  /** Give each nearby page its frosted piece for the current paper edge. */
  private writeWindow(): void {
    if (!this.win) return
    const edge = this.win.bottom
    const reading = this.cur?.page ?? 0
    let used = 0
    for (const { page, box } of this.pageBoxes) {
      // By reading order, the same in every layout: what you've read stays sharp,
      // the page you're on is covered from the paper edge down, the rest is covered.
      const role: 'none' | 'full' | 'paper' = page < reading ? 'none' : page > reading ? 'full' : 'paper'
      if (role === 'none') continue
      const copy = this.blurredCopy(page)
      if (!copy) continue // not drawn by PDF.js yet: nothing to blur

      let el = this.veils[used]
      if (!el) {
        el = document.createElement('div')
        el.className = 'ruler-veil'
        this.veils.push(el)
        this.layer.append(el)
      }
      used++
      if (el.firstChild !== copy) el.replaceChildren(copy)
      el.hidden = false
      el.style.transform = `translate(${box.left}px, ${box.top}px)`
      el.style.width = `${box.right - box.left}px`
      el.style.height = `${box.bottom - box.top}px`
      el.classList.toggle('paper', role === 'paper')
      if (role === 'paper') el.style.setProperty('--y1', `${edge - box.top}px`)
    }
    for (let i = used; i < this.veils.length; i++) this.veils[i].hidden = true
    // Forget copies of pages that are far away.
    for (const page of this.blurred.keys()) {
      if (!this.pageBoxes.some((p) => p.page === page)) this.blurred.delete(page)
    }
  }

  /** A blurred copy of a page's canvas, made once and reused while it's current. */
  private blurredCopy(page: number): HTMLCanvasElement | null {
    const source = this.viewer.getPageView(page - 1)?.canvas
    if (!source || !source.width || !source.height) return null
    const blur = this.settings.blur
    const cached = this.blurred.get(page)
    if (cached && cached.source === source && cached.blur === blur) return cached.canvas

    // Resolution follows the blur. A low-res copy is fine (and fast) when the blur
    // is strong enough to hide its pixels: we need at least ~2 copy pixels of blur.
    // A light blur needs a sharper copy, up to the page's full resolution,
    // otherwise you see blocky, stretched text instead of a soft blur.
    const cssWidth = source.clientWidth || source.width
    const sourcePerCss = source.width / cssWidth // e.g. 2 on a Retina screen
    const perCss = Math.min(sourcePerCss, Math.max(0.25, 2 / Math.max(blur, 0.1)))
    const canvas = cached?.canvas ?? document.createElement('canvas')
    canvas.className = 'ruler-blurred'
    canvas.width = Math.max(1, Math.round(cssWidth * perCss))
    canvas.height = Math.max(1, Math.round((source.height / sourcePerCss) * perCss))
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    // Paper white underneath, so the blur's soft edge fades to white, not to see-through.
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.imageSmoothingQuality = 'high'
    // The setting is in CSS pixels; convert to this copy's pixels.
    ctx.filter = blur > 0 ? `blur(${blur * perCss}px)` : 'none'
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
    this.blurred.set(page, { canvas, source, blur })
    return canvas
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

    // Put the paper edge at the chosen height. If the unit (a long paragraph) is
    // taller than the space above the edge, keep its first line in view instead.
    let top: number | undefined
    const edgeTop = Math.min(hole.bottom - h * (this.settings.edgeAt / 100), hole.top - h * 0.06)
    if (this.settings.follow === 'fixed') top = edgeTop
    else if (hole.top < c.scrollTop + h * 0.06 || hole.bottom > c.scrollTop + h * 0.9) top = edgeTop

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
