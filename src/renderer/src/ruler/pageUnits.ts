// A book's lines and units, loaded on demand and cached. Loading a page's text is
// async (PDF.js), but drawing needs answers right away, so there are two ways in:
// `unitsOf` (waits) and `unitsSync` (only pages already loaded).

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { extractLines, type PageLines } from './lines'
import { buildUnits, type StepMode, type Unit } from './units'

export class PageUnits {
  private doc: PDFDocumentProxy | null = null
  private loading = new Map<number, Promise<PageLines>>()
  private loaded = new Map<number, PageLines>()
  private units = new Map<string, Unit[]>()

  /** `mode()`: the current step mode (units are cached per mode). */
  constructor(private readonly mode: () => StepMode) {}

  get numPages(): number {
    return this.doc?.numPages ?? 0
  }

  setDocument(doc: PDFDocumentProxy | null): void {
    this.doc = doc
    this.loading.clear()
    this.loaded.clear()
    this.units.clear()
  }

  linesOf(page: number): Promise<PageLines> {
    let p = this.loading.get(page)
    if (!p) {
      const doc = this.doc
      if (!doc) return Promise.resolve({ width: 1, height: 1, lines: [] })
      p = doc.getPage(page).then(async (pdfPage) => {
        const pl = extractLines(await pdfPage.getTextContent(), pdfPage.getViewport({ scale: 1 }))
        if (this.doc === doc) this.loaded.set(page, pl) // not if another book opened meanwhile
        return pl
      })
      this.loading.set(page, p)
    }
    return p
  }

  /** A page's lines, if already loaded. */
  linesSync(page: number): PageLines | undefined {
    return this.loaded.get(page)
  }

  async unitsOf(page: number): Promise<Unit[]> {
    await this.linesOf(page)
    return this.unitsSync(page) ?? []
  }

  /** Units for a page whose lines are already loaded (else undefined). */
  unitsSync(page: number): Unit[] | undefined {
    const pl = this.loaded.get(page)
    if (!pl) return undefined
    const key = `${page}:${this.mode()}`
    let units = this.units.get(key)
    if (!units) {
      units = buildUnits(pl, this.mode())
      this.units.set(key, units)
    }
    return units
  }
}
