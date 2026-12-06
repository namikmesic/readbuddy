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
import type { OpenedBook, RecentBook, Theme } from '../../shared/api'
import type { Anchor } from '../../shared/api'
import { BookText } from './ai/bookText'
import { anchorFromSelection, HighlightLayer } from './ai/highlights'
import { fillIcons } from './icons'
import { AiChat } from './ai/chat'
import { NotesPanel } from './notes/notes'
import { SidePanel } from './panel'
import { DEFAULT_RULER, ReadingRuler, type RulerSettings } from './ruler/ruler'
import { loadBookState, loadRulerSettings, loadSingleKeys, saveBookState, saveRulerSettings, saveSingleKeys } from './storage'
import { presetScale, typicalPageSize, type PageSize } from './zoom'

// Theme first, before anything paints (the backend passes the saved one in the URL).
const initialTheme = new URLSearchParams(location.search).get('theme')
if (initialTheme === 'light' || initialTheme === 'dark') document.documentElement.dataset.theme = initialTheme

fillIcons()

// Parsing happens in a Web Worker (a background thread), so big books don't freeze the UI.
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

// Data files copied by electron.vite.config.ts. Directory URLs must end with "/".
const assetUrl = (dir: string): string => new URL(`pdfjs/${dir}/`, window.location.href).href

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const container = $<HTMLDivElement>('viewerContainer')
const viewerEl = $<HTMLDivElement>('viewer')
const pageInput = $<HTMLInputElement>('page-number')
const zoomSelect = $<HTMLSelectElement>('zoom')
const zoomCustom = $<HTMLOptionElement>('zoom-custom')
const rulerToggle = $<HTMLButtonElement>('ruler-toggle')
const rulerMenu = $<HTMLButtonElement>('ruler-menu')
const rulerPanel = $<HTMLElement>('ruler-panel')

// --- Viewer setup -----------------------------------------------------------
// The EventBus is how the viewer's parts talk to each other (and to us):
// "page changed", "scale changed", "text layer rendered", ...
const eventBus = new EventBus()
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK })
const viewer = new PDFViewer({ container, viewer: viewerEl, eventBus, linkService })
linkService.setViewer(viewer)

const ruler = new ReadingRuler(container, viewerEl, viewer)
const highlights = new HighlightLayer(container, viewerEl, viewer)
const scrollToContentY = (y: number): void => container.scrollTo({ top: y - container.clientHeight * 0.3, behavior: 'smooth' })
const goToPage = (page: number): void => {
  viewer.currentPageNumber = page
}
// The side panel has two tabs; the chat and the notes each fill one.
const side = new SidePanel()
const aiChat = new AiChat(highlights, { visiblePages, scrollToContentY, goToPage, showNote: (id) => notes.show(id), notesChanged: (bookId) => void notes.refresh(bookId) }, side)
const notes = new NotesPanel(highlights, { scrollToContentY, goToPage, askAbout: (anchor) => aiChat.askAbout(anchor) }, side)

/** Pages on screen (at least a fifth visible), at most three. */
function visiblePages(): number[] {
  if (!currentDoc) return []
  const c = container.getBoundingClientRect()
  const pages: number[] = []
  const current = viewer.currentPageNumber
  for (let p = Math.max(1, current - 2); p <= Math.min(currentDoc.numPages, current + 3); p++) {
    const r = viewer.getPageView(p - 1)?.div.getBoundingClientRect()
    if (!r) continue
    const visibleHeight = Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top)
    const visibleWidth = Math.min(r.right, c.right) - Math.max(r.left, c.left)
    if (visibleWidth > 0 && visibleHeight > Math.min(r.height, c.height) * 0.2) pages.push(p)
  }
  return pages.slice(0, 3)
}

// The chat's "Viewing pp. …" line follows scrolling (once per frame at most).
let contextQueued = false
container.addEventListener('scroll', () => {
  if (contextQueued) return
  contextQueued = true
  requestAnimationFrame(() => {
    contextQueued = false
    aiChat.refreshContext()
  })
})
let settings: RulerSettings = loadRulerSettings()
ruler.applySettings(settings)

let currentDoc: pdfjs.PDFDocumentProxy | null = null
let currentTask: pdfjs.PDFDocumentLoadingTask | null = null
let fingerprint = ''
/** Saved state to restore once the new document's pages are laid out. */
let restoreOnInit: ReturnType<typeof loadBookState> = null
/** 'page-width' / 'page-fit' (re-fitted on resize) or 'custom' (a fixed zoom). */
let zoomMode: 'page-width' | 'page-fit' | 'custom' = 'page-width'
/** The book's most common page size, used for the fit presets. */
let typicalSize: PageSize | null = null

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
    // A PDF's fingerprint is an ID stored in the file: same book, same ID, even if renamed.
    fingerprint = doc.fingerprints[0] ?? book.path
    restoreOnInit = loadBookState(fingerprint)
    typicalSize = await typicalPageSize(doc).catch(() => null)

    ruler.setDocument(doc)
    viewer.setDocument(doc)
    linkService.setDocument(doc)
    await previous?.destroy() // free the previous book's memory and worker state

    // Title from the PDF's /Info dictionary, when it has a meaningful one.
    const { info } = await doc.getMetadata()
    const title = (info as { Title?: string }).Title?.trim()
    $('title').textContent = title ? `${title} — ${book.name}` : book.name
    document.title = title || book.name
    // One page-text reader per book, shared: the chat sends page text, notes need chapter names.
    const text = new BookText(doc)
    const bookTitle = title || book.name.replace(/\.pdf$/i, '')
    await Promise.all([aiChat.setBook(text, fingerprint, bookTitle), notes.setBook(text, fingerprint, bookTitle)])

    $('page-count').textContent = `/ ${doc.numPages}`
    pageInput.max = String(doc.numPages)
    for (const id of ['page-controls', 'zoom-controls', 'reader-controls']) $(id).hidden = false
    for (const d of document.querySelectorAll<HTMLElement>('#toolbar .divider')) d.hidden = false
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

// --- Remember where we were, per book --------------------------------------------
function rememberPosition(): void {
  if (!currentDoc || !fingerprint || restoring) return
  saveBookState(fingerprint, {
    page: viewer.currentPageNumber,
    scale: zoomMode === 'custom' ? String(viewer.currentScale) : zoomMode,
    spread: viewer.spreadMode,
    ruler: ruler.position ?? undefined
  })
}
ruler.onMove = rememberPosition

// Safety net: when the reading window is off-screen, offer a way back to it.
const backButton = $<HTMLButtonElement>('back-to-ruler')
ruler.onVisibility = (where) => {
  backButton.hidden = where === 'visible' || where === 'none'
  backButton.textContent = where === 'above' ? '↑ Back to the ruler' : '↓ Back to the ruler'
}
backButton.addEventListener('click', () => ruler.returnToPosition())

// Restoring happens in two steps. At 'pagesinit' PDF.js has laid out every page
// at the FIRST page's size (it reads the others in the background), so we only set
// layout and zoom. At 'pagesloaded' all real page sizes are known and positions
// are final: only then do we jump to the saved page and reading position.
// (Before, books with a small cover restored to a spot that then moved far away.)
let restoring = false
eventBus.on('pagesinit', () => {
  const saved = restoreOnInit
  viewer.spreadMode = saved?.spread ?? 0
  syncDisplayUi()
  applyZoom(saved?.scale ?? 'page-width')
  restoring = true
})

eventBus.on('pagesloaded', () => {
  if (!restoring) return
  restoring = false
  const saved = restoreOnInit
  restoreOnInit = null
  if (zoomMode !== 'custom') applyZoom(zoomMode) // page sizes are final now
  if (saved?.page) viewer.currentPageNumber = saved.page
  if (settings.enabled) {
    if (saved?.ruler) ruler.goTo(saved.ruler)
    else ruler.placeAtView()
  }
})

// --- Viewer events -> toolbar ------------------------------------------------
eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => {
  pageInput.value = String(pageNumber)
  rememberPosition()
})

eventBus.on('scalechanging', ({ scale }: { scale: number }) => {
  // Show the preset ("Fit width") if one is active, otherwise the exact percentage.
  const wanted = zoomMode === 'custom' ? String(scale) : zoomMode
  const match = [...zoomSelect.options].find((o) => o.value === wanted)
  if (match && match !== zoomCustom) {
    zoomSelect.value = match.value
    zoomCustom.hidden = true
  } else {
    zoomCustom.textContent = `${Math.round(scale * 100)}%`
    zoomCustom.hidden = false
    zoomSelect.value = 'custom'
  }
  ruler.afterLayoutChange()
  rememberPosition()
})
eventBus.on('spreadmodechanged', () => ruler.afterLayoutChange())
// The ruler keeps blurred copies of pages; tell it when PDF.js redraws one.
eventBus.on('pagerendered', ({ pageNumber, isDetailView }: { pageNumber: number; isDetailView?: boolean }) => {
  if (!isDetailView) ruler.pageRendered(pageNumber)
})

// --- Toolbar -> viewer ---------------------------------------------------------
$('open').addEventListener('click', () => window.readbuddy.showOpenDialog())
$('open-empty').addEventListener('click', () => window.readbuddy.showOpenDialog())

// --- Start screen: recent books ------------------------------------------------------
// Only shown before a book is open. The backend keeps the list (paths) and only opens
// paths that are on it.
async function showRecent(): Promise<void> {
  const books: RecentBook[] = await window.readbuddy.recent.list()
  const list = $('recent-list')
  list.replaceChildren(
    ...books.map((book) => {
      const li = document.createElement('li')
      const button = document.createElement('button')
      button.className = 'recent-book'
      button.title = book.path
      const name = document.createElement('span')
      name.className = 'recent-name'
      name.textContent = book.name
      const folder = document.createElement('span')
      folder.className = 'recent-folder'
      folder.textContent = book.folder
      button.append(name, folder)
      button.addEventListener('click', () => void window.readbuddy.recent.open(book.path))
      li.append(button)
      return li
    })
  )
  $('recent').hidden = books.length === 0
}
void showRecent()

pageInput.addEventListener('change', () => {
  const n = Number(pageInput.value)
  if (currentDoc && n >= 1 && n <= currentDoc.numPages) viewer.currentPageNumber = n
  else pageInput.value = String(viewer.currentPageNumber)
})

// --- Zoom ------------------------------------------------------------------------
function applyZoom(value: string): void {
  if (value === 'page-width' || value === 'page-fit') {
    zoomMode = value
    const pagesPerRow = viewer.spreadMode === 0 ? 1 : 2
    if (typicalSize) viewer.currentScale = presetScale(value, typicalSize, container, pagesPerRow)
    else viewer.currentScaleValue = value // fall back to PDF.js's own preset
  } else {
    zoomMode = 'custom'
    viewer.currentScaleValue = value
  }
}

function zoomBy(direction: 1 | -1): void {
  zoomMode = 'custom'
  if (direction > 0) viewer.increaseScale()
  else viewer.decreaseScale()
}

// Window resized: re-fit if a fit preset is active.
new ResizeObserver(() => {
  if (currentDoc && zoomMode !== 'custom') applyZoom(zoomMode)
}).observe(container)

zoomSelect.addEventListener('change', () => {
  applyZoom(zoomSelect.value)
  zoomSelect.blur()
})
$('zoom-in').addEventListener('click', () => zoomBy(1))
$('zoom-out').addEventListener('click', () => zoomBy(-1))

// --- Display popover: page layout + appearance ------------------------------------------
function setLayout(mode: number): void {
  viewer.spreadMode = mode
  // Re-apply the zoom preset so "Fit width" now fits two pages.
  applyZoom(zoomMode === 'custom' ? String(viewer.currentScale) : zoomMode)
  rememberPosition()
  syncDisplayUi()
}

let theme: Theme = 'system'
function showTheme(t: Theme): void {
  theme = t
  // 'system' = no attribute: the page follows the OS through color-scheme.
  if (t === 'system') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = t
  syncDisplayUi()
}
window.readbuddy.theme.onChange(showTheme)
void window.readbuddy.theme.get().then(showTheme)

function syncDisplayUi(): void {
  for (const b of $('layout-choice').querySelectorAll<HTMLButtonElement>('button')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.value) === viewer.spreadMode))
  }
  for (const b of $('theme-choice').querySelectorAll<HTMLButtonElement>('button')) {
    b.setAttribute('aria-pressed', String(b.dataset.value === theme))
  }
}
$('layout-choice').addEventListener('click', (e) => {
  const v = (e.target as HTMLElement).closest('button')?.dataset.value
  if (v !== undefined) setLayout(Number(v))
})
$('theme-choice').addEventListener('click', (e) => {
  const v = (e.target as HTMLElement).closest('button')?.dataset.value as Theme | undefined
  if (v) void window.readbuddy.theme.set(v)
})

// --- Popovers (page layout, ruler settings, settings) ---------------------------------------
// One open at a time, anchored under its toolbar button; click outside or Esc closes it.
const settingsPanel = $<HTMLElement>('settings-panel')
const popovers = [
  { panel: $<HTMLElement>('display-panel'), button: $<HTMLButtonElement>('display-menu') },
  { panel: rulerPanel, button: rulerMenu },
  { panel: settingsPanel, button: $<HTMLButtonElement>('settings-menu') }
]
function closePopovers(): void {
  for (const p of popovers) {
    p.panel.hidden = true
    p.button.setAttribute('aria-expanded', 'false')
  }
}
function togglePopover(which: (typeof popovers)[number]): void {
  const wasOpen = !which.panel.hidden
  closePopovers()
  if (wasOpen) return
  which.panel.hidden = false
  which.button.setAttribute('aria-expanded', 'true')
  const b = which.button.getBoundingClientRect()
  const w = which.panel.offsetWidth
  which.panel.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, b.right - w))}px`
  which.panel.style.top = `${b.bottom + 6}px`
}
for (const p of popovers) p.button.addEventListener('click', () => togglePopover(p))

// The key itself never comes to the UI (see src/main/ai.ts): we only ask whether one is set.
async function showKeyState(): Promise<void> {
  const has = await window.readbuddy.ai.hasKey()
  const state = $('key-state')
  state.textContent = has ? 'Set ✓' : 'Not set'
  state.classList.toggle('ok', has)
  $('key-open').textContent = has ? 'Change…' : 'Set key…'
}
$('settings-menu').addEventListener('click', () => {
  if (!settingsPanel.hidden) void showKeyState()
})
let singleKeys = loadSingleKeys()
const singleKeysBox = $<HTMLInputElement>('single-keys')
singleKeysBox.checked = singleKeys
singleKeysBox.addEventListener('change', () => {
  singleKeys = singleKeysBox.checked
  saveSingleKeys(singleKeys)
})
$('key-open').addEventListener('click', () => {
  closePopovers()
  aiChat.openKeyDialog()
})
document.addEventListener('pointerdown', (e) => {
  const t = e.target as Node
  if (popovers.some((p) => p.panel.contains(t) || p.button.contains(t))) return
  closePopovers()
})

// --- Reading ruler ---------------------------------------------------------------
function updateSettings(patch: Partial<RulerSettings>): void {
  const wasEnabled = settings.enabled
  settings = { ...settings, ...patch }
  saveRulerSettings(settings)
  ruler.applySettings(settings)
  syncRulerUi()
  if (settings.enabled && !wasEnabled && currentDoc) ruler.placeAtView()
}

function syncRulerUi(): void {
  rulerToggle.setAttribute('aria-pressed', String(settings.enabled))
  // Extra space after the last page, so the final lines can still reach the paper edge.
  document.body.classList.toggle('ruler-on', settings.enabled)
  const select = (groupId: string, value: string): void => {
    for (const b of $(groupId).querySelectorAll<HTMLButtonElement>('button')) {
      b.setAttribute('aria-pressed', String(b.dataset.value === value))
    }
  }
  select('ruler-step', settings.step)
  select('ruler-follow', settings.follow)
  $<HTMLInputElement>('ruler-blur').value = String(settings.blur)
  $<HTMLInputElement>('ruler-anchor').value = String(settings.edgeAt)
  $('ruler-anchor-row').hidden = settings.follow !== 'fixed'
}
syncRulerUi()

rulerToggle.addEventListener('click', () => updateSettings({ enabled: !settings.enabled }))


// Segmented buttons: one handler per group, reading the button's data-value.
const onPick = (groupId: string, apply: (value: string) => void): void => {
  $(groupId).addEventListener('click', (e) => {
    const value = (e.target as HTMLElement).closest('button')?.dataset.value
    if (value) apply(value)
  })
}
onPick('ruler-step', (v) => updateSettings({ step: v as RulerSettings['step'] }))
onPick('ruler-follow', (v) => updateSettings({ follow: v as RulerSettings['follow'] }))
// Reset everything except on/off.
$('ruler-reset').addEventListener('click', () => updateSettings({ ...DEFAULT_RULER, enabled: settings.enabled }))
$<HTMLInputElement>('ruler-blur').addEventListener('input', (e) =>
  updateSettings({ blur: Number((e.target as HTMLInputElement).value) })
)
$<HTMLInputElement>('ruler-anchor').addEventListener('input', (e) =>
  updateSettings({ edgeAt: Number((e.target as HTMLInputElement).value) })
)

// Clicks in the book. A plain click never moves the ruler (so selecting text is
// never disturbed); Option/Alt+click does. Clicking a highlight shows its question
// or note (where both overlap, whichever tab is open wins; otherwise the question).
container.addEventListener('click', (e) => {
  if (e.detail !== 1 || !window.getSelection()?.isCollapsed) return
  const target = e.target as HTMLElement
  if (target.closest('a, .annotationLayer section')) return
  if (e.altKey && settings.enabled) {
    const page = target.closest<HTMLElement>('.page')?.dataset.pageNumber
    if (page) ruler.placeAtPoint(e.clientX, e.clientY, Number(page))
    return
  }
  const hits = highlights.marksAt(e.clientX, e.clientY)
  if (!hits.length) return
  const hit = hits.find((h) => side.showing(h.source)) ?? hits.find((h) => h.source === 'chat') ?? hits[0]
  if (hit.source === 'notes') notes.show(hit.id)
  else aiChat.showTurn(hit.id)
})

// --- Ask AI --------------------------------------------------------------------------
const aiToggle = $<HTMLButtonElement>('ai-toggle')
const notesToggle = $<HTMLButtonElement>('notes-toggle')
side.onChange((open, tab) => {
  // The book makes room for the panel; "fit width" re-fits through the zoom ResizeObserver.
  document.body.classList.toggle('ai-open', open)
  aiToggle.setAttribute('aria-pressed', String(open && tab === 'chat'))
  notesToggle.setAttribute('aria-pressed', String(open && tab === 'notes'))
})
aiToggle.addEventListener('click', () => aiChat.setOpen(!aiChat.isOpen))
notesToggle.addEventListener('click', () => side.toggle('notes'))
window.readbuddy.onCommand((command) => {
  if (command === 'ai-settings') aiChat.openKeyDialog()
  if (command === 'ai-compact') aiChat.compactNow()
  if (command === 'notes-export') void notes.exportNow()
})

// A small "Ask / Note" bar appears next to a text selection, made with the mouse or
// the keyboard. It sits above the selection, over text already read, so it never
// covers the line you're about to read; below it only when there's no room above.
const popover = $<HTMLDivElement>('ask-popover')
function hidePopover(): void {
  popover.hidden = true
}
function showPopoverForSelection(): void {
  const selection = window.getSelection()
  if (!selection || !anchorFromSelection(selection)) return hidePopover()
  const rects = [...selection.getRangeAt(0).getClientRects()].filter((r) => r.width > 1 && r.height > 1)
  const first = rects[0]
  const last = rects[rects.length - 1]
  if (!first || !last) return hidePopover()
  popover.hidden = false
  const width = popover.offsetWidth
  const height = popover.offsetHeight
  const top = container.getBoundingClientRect().top
  const above = first.top - height - 8
  popover.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, first.left + (first.right - first.left) / 2 - width / 2))}px`
  popover.style.top = above >= top + 8 ? `${above}px` : `${Math.min(window.innerHeight - height - 8, last.bottom + 8)}px`
}
// While the mouse button is down the selection is still growing: wait for mouseup.
let pointerSelecting = false
container.addEventListener('pointerdown', () => (pointerSelecting = true))
document.addEventListener('pointerup', () => {
  if (!pointerSelecting) return
  pointerSelecting = false
  setTimeout(showPopoverForSelection) // let the browser finish updating the selection
})
// Keep the selection alive while clicking the popover's buttons.
popover.addEventListener('mousedown', (e) => e.preventDefault())
popover.addEventListener('click', (e) => {
  const selection = window.getSelection()
  const anchor = selection && anchorFromSelection(selection)
  const action = (e.target as HTMLElement).closest('button')?.dataset.action
  if (!action || !anchor) return
  if (action === 'note') notes.startNew(anchor)
  else aiChat.askAbout(anchor)
  selection.removeAllRanges()
  hidePopover()
})
container.addEventListener('scroll', hidePopover)
// Keyboard selection (Shift+arrows, caret browsing): show the bar once it settles.
let selectionTimer: ReturnType<typeof setTimeout> | undefined
document.addEventListener('selectionchange', () => {
  clearTimeout(selectionTimer)
  if (window.getSelection()?.isCollapsed) return hidePopover()
  if (!pointerSelecting) selectionTimer = setTimeout(showPopoverForSelection, 250)
})

/** Ask about the selected text, or else the text above the ruler's paper. */
function askAboutCurrent(): void {
  const selection = window.getSelection()
  const anchor = (selection && anchorFromSelection(selection)) || (settings.enabled ? ruler.currentAnchor() : null)
  if (anchor) {
    aiChat.askAbout(anchor)
    selection?.removeAllRanges()
    hidePopover()
  } else {
    aiChat.setOpen(true) // shows how to ask
  }
}

/** Write a note about the selected text, else the text above the ruler's paper,
 *  else the current page. */
function noteAboutCurrent(): void {
  const selection = window.getSelection()
  const anchor: Anchor = (selection && anchorFromSelection(selection)) ||
    (settings.enabled ? ruler.currentAnchor() : null) || { kind: 'view', pages: [viewer.currentPageNumber] }
  notes.startNew(anchor)
  selection?.removeAllRanges()
  hidePopover()
}

// --- Keyboard ------------------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (!currentDoc) return

  // Zoom: Cmd/Ctrl + = - 0. AI panel: Cmd/Ctrl + J.
  if (e.metaKey || e.ctrlKey) {
    if (e.key === 'j' || e.key === 'J') aiChat.setOpen(!aiChat.isOpen)
    else if (e.key === '=' || e.key === '+') zoomBy(1)
    else if (e.key === '-') zoomBy(-1)
    else if (e.key === '0') applyZoom('page-width')
    else return
    e.preventDefault()
    return
  }

  // Don't steal keys while typing in the page box or using a control.
  const t = e.target
  if ((t instanceof Element && t.matches('input, select, textarea')) || e.altKey) return

  if (e.key === 'Escape' && popovers.some((p) => !p.panel.hidden)) {
    closePopovers()
    return
  }
  if (e.key === 'Escape' && !popover.hidden) {
    hidePopover()
    return
  }
  if (e.key === 'Escape' && aiChat.isOpen && aiChat.inThread) {
    aiChat.closeThread()
    return
  }
  // Letters, digits and brackets only when single-key shortcuts are on (Settings).
  // Arrow keys still move the ruler: they aren't character keys.
  if (!singleKeys && e.key.length === 1) return
  if (e.key === 'a' || e.key === 'A') {
    askAboutCurrent()
    e.preventDefault()
    return
  }
  if (e.key === 'n' || e.key === 'N') {
    noteAboutCurrent()
    e.preventDefault()
    return
  }
  if (e.key === 'r' || e.key === 'R') {
    updateSettings({ enabled: !settings.enabled })
    e.preventDefault()
    return
  }
  if (!settings.enabled) return

  const key = e.key
  let handled = true
  if ((key === 'ArrowDown' && e.shiftKey) || key === ']' || key === '}') ruler.nextParagraph()
  else if ((key === 'ArrowUp' && e.shiftKey) || key === '[' || key === '{') ruler.prevParagraph()
  else if (key === 'ArrowDown' || key === 'j') ruler.next()
  else if (key === 'ArrowUp' || key === 'k') ruler.prev()
  else if (key === '1') updateSettings({ step: 'line' })
  else if (key === '2') updateSettings({ step: 'sentence' })
  else if (key === '3') updateSettings({ step: 'paragraph' })
  else handled = false
  if (handled) e.preventDefault()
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
