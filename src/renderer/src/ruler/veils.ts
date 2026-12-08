// The frosted pieces of the paper: for each page on or near the screen, a blurred
// copy of the page canvas laid exactly over it.
//
// The copy is made once per (canvas, blur), right after PDF.js draws the page, and
// reused every frame; per-frame work is only transforms and CSS variables. A live
// backdrop blur would smear the page's white into the dark background and fade out
// near the window edges, because it can only see what's on screen.

import type { Box } from './position'

/** The parts of PDF.js's PDFViewer the ruler needs. */
export interface ViewerLike {
  currentPageNumber: number
  getPageView(
    index: number
  ): { div: HTMLDivElement; viewport: { width: number }; canvas?: HTMLCanvasElement | null } | undefined
}

export class Veils {
  /** Pool of pieces, reused as pages come and go. */
  private readonly pool: HTMLDivElement[] = []
  /** Pages that could be on screen, with their boxes in content coordinates. */
  private boxes: { page: number; box: Box }[] = []
  /** Blurred copies of rendered pages, keyed by page number. */
  private blurred = new Map<number, { canvas: HTMLCanvasElement; source: HTMLCanvasElement; blur: number }>()

  constructor(
    private readonly layer: HTMLElement,
    private readonly container: HTMLElement,
    private readonly viewer: ViewerLike
  ) {}

  clear(): void {
    this.boxes = []
    this.blurred.clear()
  }

  /** PDF.js redrew a page, so its copy is stale. True if that page has a piece (rewrite it). */
  forget(page: number): boolean {
    this.blurred.delete(page)
    return this.boxes.some((p) => p.page === page)
  }

  /** Find the pages that could be on screen (within 6 of `around`) and where they are. */
  measure(around: number[], numPages: number): void {
    const c = this.container
    const cBox = c.getBoundingClientRect()
    const near = new Set<number>()
    for (const center of around) {
      for (let p = Math.max(1, center - 6); p <= Math.min(numPages, center + 6); p++) near.add(p)
    }
    const top = c.scrollTop - c.clientHeight
    const bottom = c.scrollTop + c.clientHeight * 2
    this.boxes = []
    for (const page of [...near].sort((a, b) => a - b)) {
      const div = this.viewer.getPageView(page - 1)?.div
      if (!div) continue
      const r = div.getBoundingClientRect()
      const left = r.left - cBox.left + c.scrollLeft + div.clientLeft
      const y = r.top - cBox.top + c.scrollTop + div.clientTop
      const box = { left, top: y, right: left + div.clientWidth, bottom: y + div.clientHeight }
      if (box.bottom >= top && box.top <= bottom) this.boxes.push({ page, box })
    }
  }

  /**
   * Give each nearby page its piece for a paper edge at content y `edge` on page
   * `reading`. By reading order, the same in every layout: pages already read stay
   * sharp, the page you're on is covered from the edge down, later pages are covered.
   */
  write(edge: number, reading: number, blur: number): void {
    let used = 0
    for (const { page, box } of this.boxes) {
      if (page < reading) continue
      const copy = this.copyOf(page, blur)
      if (!copy) continue // not drawn by PDF.js yet: nothing to blur
      const el = this.piece(used++)
      if (el.firstChild !== copy) el.replaceChildren(copy)
      el.hidden = false
      el.style.transform = `translate(${box.left}px, ${box.top}px)`
      el.style.width = `${box.right - box.left}px`
      el.style.height = `${box.bottom - box.top}px`
      el.classList.toggle('paper', page === reading)
      if (page === reading) el.style.setProperty('--y1', `${edge - box.top}px`)
    }
    for (let i = used; i < this.pool.length; i++) this.pool[i].hidden = true
    // Forget copies of pages that are far away.
    for (const page of this.blurred.keys()) {
      if (!this.boxes.some((p) => p.page === page)) this.blurred.delete(page)
    }
  }

  private piece(i: number): HTMLDivElement {
    if (!this.pool[i]) {
      const el = document.createElement('div')
      el.className = 'ruler-veil'
      this.pool.push(el)
      this.layer.append(el)
    }
    return this.pool[i]
  }

  /** A blurred copy of a page's canvas, made once and reused while it's current. */
  private copyOf(page: number, blur: number): HTMLCanvasElement | null {
    const source = this.viewer.getPageView(page - 1)?.canvas
    if (!source || !source.width || !source.height) return null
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
}
