// RENDERER — the UI. A normal web page, with PDF.js doing the heavy lifting.
//
// This file is the composition root: it builds each component and hands it the few
// things it needs from the others. The behaviour lives in the modules (see
// src/renderer/CLAUDE.md for who does what).

import 'pdfjs-dist/web/pdf_viewer.css'
import './styles.css'
import { BookText } from './ai/bookText'
import { HighlightLayer } from './ai/highlights'
import { AiChat } from './ai/chat'
import { BookView, createViewer } from './bookView'
import { listenForInput } from './commands'
import { $ } from './dom'
import { fillIcons } from './icons'
import { NotesPanel } from './notes/notes'
import { SidePanel } from './panel'
import { ReadingRuler } from './ruler/ruler'
import { RulerControls } from './rulerControls'
import { SelectionBar } from './selectionBar'
import { setUpOpening } from './startScreen'
import { applyInitialTheme, DisplayChoices, Popovers, SettingsPanel } from './toolbar'
import { ZoomControl } from './zoom'

applyInitialTheme()
fillIcons()

// --- The book and what sits on it ---------------------------------------------------
const container = $<HTMLDivElement>('viewerContainer')
const viewerEl = $<HTMLDivElement>('viewer')
const pdf = createViewer(container, viewerEl)
const hasBook = (): boolean => book.doc !== null
const ruler = new ReadingRuler(container, viewerEl, pdf.viewer)
const rulerControls = new RulerControls(ruler, hasBook)
const zoom = new ZoomControl(pdf.viewer, container, hasBook)
const highlights = new HighlightLayer(container, viewerEl, pdf.viewer)
const book = new BookView(container, pdf, {
  ruler,
  rulerOn: () => rulerControls.on,
  zoom,
  layoutChanged: () => display.sync(),
  async opened(doc, bookId, title) {
    // One page-text reader per book, shared: the chat sends page text, notes need chapter names.
    const text = new BookText(doc)
    await Promise.all([aiChat.setBook(text, bookId, title), notes.setBook(text, bookId, title)])
  }
})

// --- Side panel: chat and notes, one tab each ----------------------------------------
const side = new SidePanel()
const notes = new NotesPanel(highlights, book, (anchor) => aiChat.askAbout(anchor), side)
const aiChat = new AiChat(highlights, book, notes, side)
const selectionBar = new SelectionBar(container, { ask: (anchor) => aiChat.askAbout(anchor), note: (anchor) => notes.startNew(anchor) })

// --- Toolbar ---------------------------------------------------------------------------
const popovers = new Popovers([
  ['display-panel', 'display-menu'],
  ['ruler-panel', 'ruler-menu'],
  ['settings-panel', 'settings-menu']
])
const display = new DisplayChoices(book)
const settings = new SettingsPanel(() => aiChat.openKeyDialog(), () => popovers.closeAll())
setUpOpening()

listenForInput({
  container,
  hasBook,
  currentPage: () => pdf.viewer.currentPageNumber,
  ruler,
  rulerControls,
  zoom,
  highlights,
  side,
  aiChat,
  notes,
  selectionBar,
  popovers,
  settings
})

// Last: start listening for books (also tells the backend we're ready for a
// file passed on the command line).
window.readbuddy.onBookOpened((opened) => book.open(opened))
