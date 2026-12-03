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
export interface Mark {
  id: number
  rects: PageRect[]
}

/** Who a mark belongs to. Also its CSS class (its colour). */
export type MarkSource = 'chat' | 'notes'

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

/** The selected text as an anchor: page, text, and one rectangle per line. */
export function anchorFromSelection(selection: Selection): Anchor | null {
  if (selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  const start = (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)
  if (!start?.closest('.textLayer')) return null
  const text = selection.toString().replace(/\s+/g, ' ').trim()
  if (!text) return null

  const pages = [...document.querySelectorAll<HTMLElement>('.page[data-page-number]')]
  const raw = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1)
  const heights = raw.map((r) => r.height).sort((a, b) => a - b)
  const typical = heights[Math.floor(heights.length / 2)] ?? 0

  const rects: PageRect[] = []
  for (const r of raw) {
    if (r.height > typical * 2.5) continue // PDF.js's invisible end-of-content filler
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    const page = pages.find((p) => {
      const b = p.getBoundingClientRect()
      return cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom
    })
    if (!page) continue
    const b = page.getBoundingClientRect()
    const rect: PageRect = {
      page: Number(page.dataset.pageNumber),
      x: (r.left - b.left) / b.width,
      y: (r.top - b.top) / b.height,
      w: r.width / b.width,
      h: r.height / b.height
    }
    // Merge with the previous rectangle when it's the same line (PDF.js splits lines into spans).
    const prev = rects[rects.length - 1]
    if (prev && prev.page === rect.page && Math.abs(prev.y - rect.y) < rect.h * 0.5 && rect.x - (prev.x + prev.w) < 0.02) {
      const right = Math.max(prev.x + prev.w, rect.x + rect.w)
      const bottom = Math.max(prev.y + prev.h, rect.y + rect.h)
      prev.x = Math.min(prev.x, rect.x)
      prev.y = Math.min(prev.y, rect.y)
      prev.w = right - prev.x
      prev.h = bottom - prev.y
    } else {
      rects.push(rect)
    }
  }
  if (!rects.length) return null
  return { kind: 'selection', pages: [...new Set(rects.map((r) => r.page))], text, rects }
}
