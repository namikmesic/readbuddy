// Zoom presets ("Fit width", "Fit page") that work for books with mixed page sizes.
//
// PDF.js uses ONE zoom factor for all pages, and its own presets compute it from
// the page you're currently on. Books often start with a small scanned cover, so
// "fit width" on page 1 blows every inner page up to twice the window width.
// Instead we fit the book's *typical* page size (the most common one).

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { $ } from './dom'

interface PageSize {
  width: number
  height: number
}

/** PDF.js renders 1 PDF point (1/72 inch) as 96/72 CSS pixels at 100% zoom. */
const PDF_TO_CSS = 96 / 72
/** Flush layout: pages fill the area exactly (clientWidth already excludes a scrollbar).
 *  Just the 1px hairline between the two pages of a spread. */
const H_GAP = 1

/** Most common page size, sampled from up to ~40 pages spread across the book. */
export async function typicalPageSize(doc: PDFDocumentProxy): Promise<PageSize> {
  const n = doc.numPages
  const pick = new Set<number>()
  for (let i = 1; i <= Math.min(n, 20); i++) pick.add(i)
  const step = Math.max(1, Math.floor(n / 20))
  for (let i = 1; i <= n; i += step) pick.add(i)

  const counts = new Map<string, { size: PageSize; count: number }>()
  for (const pageNumber of pick) {
    const { width, height } = (await doc.getPage(pageNumber)).getViewport({ scale: 1 })
    const key = `${Math.round(width)}x${Math.round(height)}`
    const entry = counts.get(key) ?? { size: { width, height }, count: 0 }
    entry.count++
    counts.set(key, entry)
  }
  // Most frequent; on a tie, the larger page (so the bigger one still fits).
  const best = [...counts.values()].sort(
    (a, b) => b.count - a.count || b.size.width * b.size.height - a.size.width * a.size.height
  )[0]
  return best.size
}

/** The zoom factor for a preset, given the visible area and pages per row. */
export function presetScale(
  mode: 'page-width' | 'page-fit',
  page: PageSize,
  container: { clientWidth: number; clientHeight: number },
  pagesPerRow: number
): number {
  const widthScale = (container.clientWidth - H_GAP * (pagesPerRow - 1)) / (page.width * PDF_TO_CSS * pagesPerRow)
  if (mode === 'page-width') return widthScale
  const heightScale = container.clientHeight / (page.height * PDF_TO_CSS)
  return Math.min(widthScale, heightScale)
}

// --- The zoom control (toolbar select, +/− buttons, re-fit on resize) ---------------

/** What the zoom control needs from PDF.js's viewer. */
interface ZoomableViewer {
  spreadMode: number
  currentScale: number
  currentScaleValue: string
  increaseScale(): void
  decreaseScale(): void
}

type ZoomMode = 'page-width' | 'page-fit' | 'custom'

export class ZoomControl {
  /** 'page-width' / 'page-fit' (re-fitted on resize) or 'custom' (a fixed zoom). */
  mode: ZoomMode = 'page-width'
  /** The book's most common page size, used for the fit presets. */
  typicalSize: PageSize | null = null
  private readonly select = $<HTMLSelectElement>('zoom')
  private readonly custom = $<HTMLOptionElement>('zoom-custom')

  constructor(
    private readonly viewer: ZoomableViewer,
    private readonly container: HTMLElement,
    hasBook: () => boolean
  ) {
    // Window resized: re-fit if a fit preset is active.
    new ResizeObserver(() => {
      if (hasBook() && this.mode !== 'custom') this.apply(this.mode)
    }).observe(container)
    this.select.addEventListener('change', () => {
      this.apply(this.select.value)
      this.select.blur()
    })
    $('zoom-in').addEventListener('click', () => this.by(1))
    $('zoom-out').addEventListener('click', () => this.by(-1))
  }

  /** A preset name ('page-width', 'page-fit') or a zoom factor ("1.25"). */
  apply(value: string): void {
    if (value !== 'page-width' && value !== 'page-fit') {
      this.mode = 'custom'
      this.viewer.currentScaleValue = value
      return
    }
    this.mode = value
    const pagesPerRow = this.viewer.spreadMode === 0 ? 1 : 2
    if (this.typicalSize) this.viewer.currentScale = presetScale(value, this.typicalSize, this.container, pagesPerRow)
    else this.viewer.currentScaleValue = value // fall back to PDF.js's own preset
  }

  /** The current zoom again (after the layout changed: "Fit width" now fits two pages). */
  reapply(): void {
    this.apply(this.value)
  }

  by(direction: 1 | -1): void {
    this.mode = 'custom'
    if (direction > 0) this.viewer.increaseScale()
    else this.viewer.decreaseScale()
  }

  /** What to save and restore: the preset, or the exact factor. */
  get value(): string {
    return this.mode === 'custom' ? String(this.viewer.currentScale) : this.mode
  }

  /** The viewer's zoom changed: show the preset ("Fit width") if one is active, otherwise the percentage. */
  showScale(scale: number): void {
    const wanted = this.mode === 'custom' ? String(scale) : this.mode
    const match = [...this.select.options].find((o) => o.value === wanted)
    if (match && match !== this.custom) {
      this.select.value = match.value
      this.custom.hidden = true
      return
    }
    this.custom.textContent = `${Math.round(scale * 100)}%`
    this.custom.hidden = false
    this.select.value = 'custom'
  }
}
