// Highlights drawn over the PDF pages: passages you asked about (yellow) and
// passages you wrote notes on (green). Each comes from its own source, so the
// chat and the notes panel can update their marks without touching the other's.
//
// Like the ruler, this is our own layer inside the scroll container (PDF.js
// rebuilds the insides of its page elements whenever it re-renders, so we can't
// put things there). Rectangles are stored as fractions of the page size, so a
// highlight stays on its words at any zoom and in any layout.

import type { Anchor, PageRect } from '../../../shared/api'

/** Something to highlight: a passage you asked about (id = the question's turn id)
 *  or a note (id = the note's id). */
interface Mark {
  id: number
  rects: PageRect[]
}

/** Who a mark belongs to. Also its CSS class (its colour). */
type MarkSource = 'chat' | 'notes'

interface ViewerLike {
  getPageView(index: number): { div: HTMLDivElement } | undefined
}

export class HighlightLayer {
  private readonly layer = document.createElement('div')
  private readonly sources = new Map<MarkSource, { marks: Mark[]; active: number | null }>()

  constructor(
    private readonly container: HTMLDivElement,
    viewerEl: HTMLDivElement,
    private readonly viewer: ViewerLike
  ) {
    this.layer.className = 'highlight-layer'
    container.append(this.layer)
    // Zoom, resize, spreads: page positions change, so redraw.
    new ResizeObserver(() => this.redraw()).observe(viewerEl)
  }

  setMarks(source: MarkSource, marks: Mark[], active: number | null): void {
    this.sources.set(source, { marks, active })
    this.redraw()
  }

  redraw(): void {
    this.layer.replaceChildren()
    for (const [source, { marks, active }] of this.sources) for (const mark of marks) {
      for (const r of mark.rects) {
        const box = this.screenRect(r)
        if (!box) continue
        const el = document.createElement('div')
        el.className = `highlight ${source}` + (mark.id === active ? ' active' : '')
        el.style.transform = `translate(${box.left}px, ${box.top}px)`
        el.style.width = `${box.width}px`
        el.style.height = `${box.height}px`
        this.layer.append(el)
      }
    }
  }

  /** The highlights under this point, from every source (for clicking a highlight). */
  marksAt(clientX: number, clientY: number): { source: MarkSource; id: number }[] {
    const c = this.container.getBoundingClientRect()
    const x = clientX - c.left + this.container.scrollLeft
    const y = clientY - c.top + this.container.scrollTop
    const hits: { source: MarkSource; id: number }[] = []
    for (const [source, { marks }] of this.sources) {
      const mark = marks.find((m) =>
        m.rects.some((r) => {
          const b = this.screenRect(r)
          return b && x >= b.left && x <= b.left + b.width && y >= b.top && y <= b.top + b.height
        })
      )
      if (mark) hits.push({ source, id: mark.id })
    }
    return hits
  }

  /** Where a passage is, in the scroll container's content coordinates. */
  topOf(rects: PageRect[]): number | null {
    const tops = rects.map((r) => this.screenRect(r)?.top).filter((t): t is number => t !== undefined)
    return tops.length ? Math.min(...tops) : null
  }

  private screenRect(r: PageRect): { left: number; top: number; width: number; height: number } | null {
    const div = this.viewer.getPageView(r.page - 1)?.div
    if (!div) return null
    const page = div.getBoundingClientRect()
    const c = this.container.getBoundingClientRect()
    const w = div.clientWidth
    const h = div.clientHeight
    const left = page.left - c.left + this.container.scrollLeft + div.clientLeft
    const top = page.top - c.top + this.container.scrollTop + div.clientTop
    return { left: left + r.x * w, top: top + r.y * h, width: r.w * w, height: r.h * h }
  }
}

/** A rectangle on screen (a DOMRect, or the parts of one we use). */
interface ScreenRect {
  left: number
  top: number
  width: number
  height: number
}

/** `r` as fractions of the page it's on (by its center), or null if it's on none. */
function onPage(r: ScreenRect, pages: { page: number; box: ScreenRect }[]): PageRect | null {
  const cx = r.left + r.width / 2
  const cy = r.top + r.height / 2
  const hit = pages.find(({ box: b }) => cx >= b.left && cx <= b.left + b.width && cy >= b.top && cy <= b.top + b.height)
  if (!hit) return null
  const b = hit.box
  return { page: hit.page, x: (r.left - b.left) / b.width, y: (r.top - b.top) / b.height, w: r.width / b.width, h: r.height / b.height }
}

/** Same line as `prev`: same page, same height, right after it. */
const sameLine = (prev: PageRect, r: PageRect): boolean =>
  prev.page === r.page && Math.abs(prev.y - r.y) < r.h * 0.5 && r.x - (prev.x + prev.w) < 0.02

/** Grow `prev` to cover `r`. */
function merge(prev: PageRect, r: PageRect): void {
  const right = Math.max(prev.x + prev.w, r.x + r.w)
  const bottom = Math.max(prev.y + prev.h, r.y + r.h)
  prev.x = Math.min(prev.x, r.x)
  prev.y = Math.min(prev.y, r.y)
  prev.w = right - prev.x
  prev.h = bottom - prev.y
}

/**
 * A selection's rectangles on screen, as rectangles on pages (fractions of the page
 * size), one per line: PDF.js splits lines into many spans, which are merged back.
 * Specks and PDF.js's invisible end-of-content filler (much taller than a line) are dropped.
 */
export function selectionRects(clientRects: ScreenRect[], pages: { page: number; box: ScreenRect }[]): PageRect[] {
  const raw = clientRects.filter((r) => r.width > 1 && r.height > 1)
  const heights = raw.map((r) => r.height).sort((a, b) => a - b)
  const typical = heights[Math.floor(heights.length / 2)] ?? 0
  const rects: PageRect[] = []
  for (const r of raw.filter((r) => r.height <= typical * 2.5)) {
    const rect = onPage(r, pages)
    const prev = rects[rects.length - 1]
    if (rect && prev && sameLine(prev, rect)) merge(prev, rect)
    else if (rect) rects.push(rect)
  }
  return rects
}

/** The selected text as an anchor: page, text, and one rectangle per line. */
export function anchorFromSelection(selection: Selection): Anchor | null {
  if (selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  if (!start?.closest('.textLayer')) return null
  const text = selection.toString().replace(/\s+/g, ' ').trim()
  if (!text) return null
  const pages = [...document.querySelectorAll<HTMLElement>('.page[data-page-number]')].map((p) => ({
    page: Number(p.dataset.pageNumber),
    box: p.getBoundingClientRect()
  }))
  const rects = selectionRects([...range.getClientRects()], pages)
  if (!rects.length) return null
  return { kind: 'selection', pages: [...new Set(rects.map((r) => r.page))], text, rects }
}
