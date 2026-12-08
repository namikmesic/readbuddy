// The PDF.js viewer and the book open in it: opening a book, restoring where the
// reader was (page, zoom, layout, ruler), remembering it as they read, the page box.
//
// PDF.js comes in two parts:
//   pdfjs-dist                     core: parse PDFs, render a page to a <canvas>, extract text
//   pdfjs-dist/web/pdf_viewer.mjs  ready-made viewer (the one inside Firefox): continuous scroll,
//                                  zoom, lazy page rendering, invisible selectable text layer, links

import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { EventBus, LinkTarget, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import type { OpenedBook } from '../../shared/api'
import { $ } from './dom'
import type { ReadingRuler } from './ruler/ruler'
import { loadBookState, saveBookState } from './storage'
import { typicalPageSize, type ZoomControl } from './zoom'

// Parsing happens in a Web Worker (a background thread), so big books don't freeze the UI.
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

// Data files copied by electron.vite.config.ts. Directory URLs must end with "/".
const assetUrl = (dir: string): string => new URL(`pdfjs/${dir}/`, window.location.href).href

/** The PDF.js viewer, built on the page's #viewerContainer (scrolls) and #viewer (holds the pages). */
interface PdfViewer {
  container: HTMLDivElement
  viewerEl: HTMLDivElement
  viewer: PDFViewer
  /** What PDF.js's parts talk through ("page changed", "scale changed", …). */
  eventBus: EventBus
  links: PDFLinkService
}

export function createViewer(): PdfViewer {
  const container = $<HTMLDivElement>('viewerContainer')
  const viewerEl = $<HTMLDivElement>('viewer')
  const eventBus = new EventBus()
  const links = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK })
  const viewer = new PDFViewer({ container, viewer: viewerEl, eventBus, linkService: links })
  links.setViewer(viewer)
  return { container, viewerEl, viewer, eventBus, links }
}

/** Title from the PDF's /Info dictionary, when it has a meaningful one. */
async function titleOf(doc: pdfjs.PDFDocumentProxy): Promise<string | undefined> {
  const { info } = await doc.getMetadata()
  return (info as { Title?: string }).Title?.trim() || undefined
}

interface BookViewParts {
  ruler: ReadingRuler
  rulerOn(): boolean
  zoom: ZoomControl
  /** The layout and zoom changed while restoring: update the display menu. */
  layoutChanged(): void
  /** A book is open: `fingerprint` identifies it, `title` names it. */
  opened(doc: pdfjs.PDFDocumentProxy, fingerprint: string, title: string): Promise<void>
}

export class BookView {
  doc: pdfjs.PDFDocumentProxy | null = null
  private task: pdfjs.PDFDocumentLoadingTask | null = null
  private fingerprint = ''
  /** Saved state to restore once the new document's pages are laid out. */
  private saved: ReturnType<typeof loadBookState> = null
  private restoring = false
  private readonly pageInput = $<HTMLInputElement>('page-number')

  private readonly container: HTMLElement

  constructor(
    private readonly pdf: PdfViewer,
    private readonly parts: BookViewParts
  ) {
    this.container = pdf.container
    const { eventBus } = pdf
    eventBus.on('pagesinit', () => this.restoreLayout())
    eventBus.on('pagesloaded', () => this.restorePosition())
    eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => {
      this.pageInput.value = String(pageNumber)
      this.remember()
    })
    eventBus.on('scalechanging', ({ scale }: { scale: number }) => {
      parts.zoom.showScale(scale)
      parts.ruler.afterLayoutChange()
      this.remember()
    })
    eventBus.on('spreadmodechanged', () => parts.ruler.afterLayoutChange())
    // The ruler keeps blurred copies of pages; tell it when PDF.js redraws one.
    eventBus.on('pagerendered', ({ pageNumber, isDetailView }: { pageNumber: number; isDetailView?: boolean }) => {
      if (!isDetailView) parts.ruler.pageRendered(pageNumber)
    })
    parts.ruler.onMove = () => this.remember()
    this.pageInput.addEventListener('change', () => this.goToTypedPage())

    // Safety net: when the reading window is off-screen, offer a way back to it.
    const back = $<HTMLButtonElement>('back-to-ruler')
    parts.ruler.onVisibility = (where) => {
      back.hidden = where === 'visible' || where === 'none'
      back.textContent = where === 'above' ? '↑ Back to the ruler' : '↓ Back to the ruler'
    }
    back.addEventListener('click', () => parts.ruler.returnToPosition())
  }

  get viewer(): PDFViewer {
    return this.pdf.viewer
  }

  /** Page layout: 0 single, 1 two pages, 2 book (PDF.js's spreadMode). */
  get layout(): number {
    return this.viewer.spreadMode
  }

  setLayout(mode: number): void {
    this.viewer.spreadMode = mode
    this.parts.zoom.reapply() // "Fit width" now fits two pages
    this.remember()
    this.parts.layoutChanged()
  }

  goToPage(page: number): void {
    this.viewer.currentPageNumber = page
  }

  /** Scroll so a content-coordinate y sits a third of the way down the screen. */
  scrollToContentY(y: number): void {
    this.container.scrollTo({ top: y - this.container.clientHeight * 0.3, behavior: 'smooth' })
  }

  /** Call `listener` after the book scrolls, at most once per frame. */
  onScroll(listener: () => void): void {
    let queued = false
    this.container.addEventListener('scroll', () => {
      if (queued) return
      queued = true
      requestAnimationFrame(() => {
        queued = false
        listener()
      })
    })
  }

  async open(book: OpenedBook): Promise<void> {
    $('error').hidden = true
    try {
      const task = pdfjs.getDocument({
        data: book.data,
        cMapUrl: assetUrl('cmaps'),
        cMapPacked: true,
        standardFontDataUrl: assetUrl('standard_fonts'),
        wasmUrl: assetUrl('wasm'),
        iccUrl: assetUrl('iccs')
      })
      const doc = await task.promise
      await this.show(doc, task, book)
    } catch (err) {
      const name = (err as { name?: string }).name
      showError(name === 'PasswordException' ? `${book.name} is password-protected. That isn't supported yet.` : `Could not open ${book.name}: ${String(err)}`)
    }
  }

  /** Pages on screen (at least a fifth visible), at most three. */
  visiblePages(): number[] {
    if (!this.doc) return []
    const c = this.container.getBoundingClientRect()
    const pages: number[] = []
    const current = this.viewer.currentPageNumber
    for (let p = Math.max(1, current - 2); p <= Math.min(this.doc.numPages, current + 3); p++) {
      const r = this.viewer.getPageView(p - 1)?.div.getBoundingClientRect()
      if (!r) continue
      const visibleHeight = Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top)
      const visibleWidth = Math.min(r.right, c.right) - Math.max(r.left, c.left)
      if (visibleWidth > 0 && visibleHeight > Math.min(r.height, c.height) * 0.2) pages.push(p)
    }
    return pages.slice(0, 3)
  }

  /** Remember where we are in this book (page, zoom, layout, ruler). */
  remember(): void {
    if (!this.doc || !this.fingerprint || this.restoring) return
    saveBookState(this.fingerprint, {
      page: this.viewer.currentPageNumber,
      scale: this.parts.zoom.value,
      spread: this.viewer.spreadMode,
      ruler: this.parts.ruler.position ?? undefined
    })
  }

  private async show(doc: pdfjs.PDFDocumentProxy, task: pdfjs.PDFDocumentLoadingTask, book: OpenedBook): Promise<void> {
    const previous = this.task
    this.task = task
    this.doc = doc
    // A PDF's fingerprint is an ID stored in the file: same book, same ID, even if renamed.
    this.fingerprint = doc.fingerprints[0] ?? book.path
    this.saved = loadBookState(this.fingerprint)
    this.parts.zoom.typicalSize = await typicalPageSize(doc).catch(() => null)

    this.parts.ruler.setDocument(doc)
    this.viewer.setDocument(doc)
    this.pdf.links.setDocument(doc)
    await previous?.destroy() // free the previous book's memory and worker state

    const title = await titleOf(doc)
    await this.parts.opened(doc, this.fingerprint, title ?? book.name.replace(/\.pdf$/i, ''))
    $('title').textContent = title ? `${title} — ${book.name}` : book.name
    document.title = title ?? book.name
    $('page-count').textContent = `/ ${doc.numPages}`
    this.pageInput.max = String(doc.numPages)
    // The toolbar's book controls appear, the start screen goes.
    for (const id of ['page-controls', 'zoom-controls', 'reader-controls']) $(id).hidden = false
    for (const d of document.querySelectorAll<HTMLElement>('#toolbar .divider')) d.hidden = false
    $('empty').hidden = true
  }

  // Restoring happens in two steps. At 'pagesinit' PDF.js has laid out every page
  // at the FIRST page's size (it reads the others in the background), so we only set
  // layout and zoom. At 'pagesloaded' all real page sizes are known and positions
  // are final: only then do we jump to the saved page and reading position.
  // (Before, books with a small cover restored to a spot that then moved far away.)

  private restoreLayout(): void {
    this.viewer.spreadMode = this.saved?.spread ?? 0
    this.parts.layoutChanged()
    this.parts.zoom.apply(this.saved?.scale ?? 'page-width')
    this.restoring = true
  }

  private restorePosition(): void {
    if (!this.restoring) return
    this.restoring = false
    const saved = this.saved
    this.saved = null
    const { zoom, ruler } = this.parts
    if (zoom.mode !== 'custom') zoom.apply(zoom.mode) // page sizes are final now
    if (saved?.page) this.viewer.currentPageNumber = saved.page
    if (!this.parts.rulerOn()) return
    if (saved?.ruler) void ruler.goTo(saved.ruler)
    else void ruler.placeAtView()
  }

  private goToTypedPage(): void {
    const n = Number(this.pageInput.value)
    if (this.doc && n >= 1 && n <= this.doc.numPages) this.viewer.currentPageNumber = n
    else this.pageInput.value = String(this.viewer.currentPageNumber)
  }
}

function showError(message: string): void {
  $('error').textContent = message
  $('error').hidden = false
}
