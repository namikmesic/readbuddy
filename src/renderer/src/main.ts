// RENDERER — the UI. A normal web page, with PDF.js doing the heavy lifting.
//
// PDF.js comes in two parts:
//   pdfjs-dist                     core: parse PDFs, render a page to a <canvas>, extract text
//   pdfjs-dist/web/pdf_viewer.mjs  ready-made viewer (the one inside Firefox): continuous scroll,
//                                  zoom, lazy page rendering, invisible selectable text layer, links

import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { EventBus, LinkTarget, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'
import './styles.css'
import type { OpenedBook } from '../../shared/api'

// Parsing happens in a Web Worker (a background thread), so big books don't freeze the UI.
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

// Data files copied by electron.vite.config.ts. Directory URLs must end with "/".
const assetUrl = (dir: string): string => new URL(`pdfjs/${dir}/`, window.location.href).href

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const container = $<HTMLDivElement>('viewerContainer')
const pageInput = $<HTMLInputElement>('page-number')
const zoomSelect = $<HTMLSelectElement>('zoom')
const zoomCustom = $<HTMLOptionElement>('zoom-custom')

// --- Viewer setup -----------------------------------------------------------
// The EventBus is how the viewer's parts talk to each other (and to us):
// "page changed", "scale changed", "text layer rendered", ...
const eventBus = new EventBus()
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK })
const viewer = new PDFViewer({
  container,
  viewer: $<HTMLDivElement>('viewer'),
  eventBus,
  linkService
})
linkService.setViewer(viewer)

let currentDoc: pdfjs.PDFDocumentProxy | null = null
let currentTask: pdfjs.PDFDocumentLoadingTask | null = null

async function openBook(book: OpenedBook): Promise<void> {
  hideError()
  try {
    const loadingTask = pdfjs.getDocument({
      data: book.data,
      cMapUrl: assetUrl('cmaps'),
      cMapPacked: true,
      standardFontDataUrl: assetUrl('standard_fonts'),
      wasmUrl: assetUrl('wasm'),
      iccUrl: assetUrl('iccs')
    })
    const doc = await loadingTask.promise

    const previous = currentTask
    currentTask = loadingTask
    currentDoc = doc
    viewer.setDocument(doc)
    linkService.setDocument(doc)
    await previous?.destroy() // free the previous book's memory and worker state

    // Title from the PDF's /Info dictionary, when it has a meaningful one.
    const { info } = await doc.getMetadata()
    const title = (info as { Title?: string }).Title?.trim()
    $('title').textContent = title ? `${title} — ${book.name}` : book.name
    document.title = title || book.name

    $('page-count').textContent = `/ ${doc.numPages}`
    pageInput.max = String(doc.numPages)
    $('page-controls').hidden = false
    $('zoom-controls').hidden = false
    $('empty').hidden = true
  } catch (err) {
    const name = (err as { name?: string }).name
    showError(
      name === 'PasswordException'
        ? `${book.name} is password-protected. That isn't supported yet.`
        : `Could not open ${book.name}: ${String(err)}`
    )
  }
}

// --- Viewer events -> toolbar ------------------------------------------------
eventBus.on('pagesinit', () => {
  viewer.currentScaleValue = 'page-width' // start at "fit width"
})

eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => {
  pageInput.value = String(pageNumber)
})

eventBus.on('scalechanging', ({ scale, presetValue }: { scale: number; presetValue?: string }) => {
  // Show the preset ("Fit width") if one is active, otherwise the exact percentage.
  const match = [...zoomSelect.options].find((o) => o.value === (presetValue ?? String(scale)))
  if (match && match !== zoomCustom) {
    zoomSelect.value = match.value
    zoomCustom.hidden = true
  } else {
    zoomCustom.textContent = `${Math.round(scale * 100)}%`
    zoomCustom.hidden = false
    zoomSelect.value = 'custom'
  }
})

// --- Toolbar -> viewer ---------------------------------------------------------
$('open').addEventListener('click', () => window.readbuddy.showOpenDialog())
$('open-empty').addEventListener('click', () => window.readbuddy.showOpenDialog())

pageInput.addEventListener('change', () => {
  const n = Number(pageInput.value)
  if (currentDoc && n >= 1 && n <= currentDoc.numPages) viewer.currentPageNumber = n
  else pageInput.value = String(viewer.currentPageNumber)
})

zoomSelect.addEventListener('change', () => {
  viewer.currentScaleValue = zoomSelect.value
})
$('zoom-in').addEventListener('click', () => viewer.increaseScale())
$('zoom-out').addEventListener('click', () => viewer.decreaseScale())

document.addEventListener('keydown', (e) => {
  if (!currentDoc || !(e.metaKey || e.ctrlKey)) return
  if (e.key === '=' || e.key === '+') viewer.increaseScale()
  else if (e.key === '-') viewer.decreaseScale()
  else if (e.key === '0') viewer.currentScaleValue = 'page-width'
  else return
  e.preventDefault()
})

// --- Errors ------------------------------------------------------------------
function showError(message: string): void {
  $('error').textContent = message
  $('error').hidden = false
}
function hideError(): void {
  $('error').hidden = true
}

// Last: start listening for books (also tells the backend we're ready for a
// file passed on the command line).
window.readbuddy.onBookOpened(openBook)
