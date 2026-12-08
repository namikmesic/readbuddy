// What the reader's input does: keyboard shortcuts, Esc, menu commands, clicks on the
// book, and "ask / write a note about where I am". The components do the work; this
// file only decides which one to call.
//
// Each part is typed as the few members we use (`Pick<…>`), so it's clear what input
// can reach, and tests or new components can stand in with less.

import type { Anchor } from '../../shared/api'
import type { AiChat } from './ai/chat'
import { anchorFromSelection, type HighlightLayer } from './ai/highlights'
import { listenForKeys, type Action } from './keyboard'
import type { NotesPanel } from './notes/notes'
import type { SidePanel } from './panel'
import type { ReadingRuler } from './ruler/ruler'
import type { RulerControls } from './rulerControls'
import type { SelectionBar } from './selectionBar'
import type { Popovers, SettingsPanel } from './toolbar'
import type { ZoomControl } from './zoom'

interface InputParts {
  container: HTMLElement
  hasBook(): boolean
  currentPage(): number
  ruler: Pick<ReadingRuler, 'currentAnchor' | 'placeAtPoint' | 'move'>
  rulerControls: Pick<RulerControls, 'on' | 'toggle' | 'update'>
  zoom: Pick<ZoomControl, 'by' | 'apply'>
  highlights: Pick<HighlightLayer, 'marksAt'>
  side: Pick<SidePanel, 'showing'>
  aiChat: Pick<AiChat, 'isOpen' | 'setOpen' | 'askAbout' | 'showTurn' | 'inThread' | 'closeThread' | 'openKeyDialog' | 'compactNow'>
  notes: Pick<NotesPanel, 'startNew' | 'show' | 'exportNow'>
  selectionBar: Pick<SelectionBar, 'isOpen' | 'hide'>
  popovers: Pick<Popovers, 'anyOpen' | 'closeAll'>
  settings: Pick<SettingsPanel, 'singleKeys'>
}

/** What A and N are about: the selected text, else the text above the ruler's paper. */
function chosenPlace(p: InputParts): Anchor | null {
  const selection = window.getSelection()
  const anchor = (selection && anchorFromSelection(selection)) || (p.rulerControls.on ? p.ruler.currentAnchor() : null)
  if (anchor) {
    selection?.removeAllRanges()
    p.selectionBar.hide()
  }
  return anchor
}

/** What each keyboard action does. */
function actionsFor(p: InputParts): Record<Action, () => void> {
  return {
    toggleChat: () => p.aiChat.setOpen(!p.aiChat.isOpen),
    zoomIn: () => p.zoom.by(1),
    zoomOut: () => p.zoom.by(-1),
    fitWidth: () => p.zoom.apply('page-width'),
    // Ask about the chosen place; with none, open the chat (it shows how to ask).
    ask: () => {
      const anchor = chosenPlace(p)
      if (anchor) p.aiChat.askAbout(anchor)
      else p.aiChat.setOpen(true)
    },
    // A note about the chosen place, else the current page.
    note: () => {
      p.notes.startNew(chosenPlace(p) ?? { kind: 'view', pages: [p.currentPage()] })
      p.selectionBar.hide()
    },
    toggleRuler: () => p.rulerControls.toggle(),
    nextParagraph: () => void p.ruler.move(1, 'paragraph'),
    prevParagraph: () => void p.ruler.move(-1, 'paragraph'),
    next: () => void p.ruler.move(1),
    prev: () => void p.ruler.move(-1),
    stepLine: () => p.rulerControls.update({ step: 'line' }),
    stepSentence: () => p.rulerControls.update({ step: 'sentence' }),
    stepParagraph: () => p.rulerControls.update({ step: 'paragraph' })
  }
}

/** Esc closes the topmost thing: a toolbar menu, the selection bar, then a chat thread. */
function escape(p: InputParts): void {
  if (p.popovers.anyOpen) p.popovers.closeAll()
  else if (p.selectionBar.isOpen) p.selectionBar.hide()
  else if (p.aiChat.isOpen && p.aiChat.inThread) p.aiChat.closeThread()
}

/** A click in the book. A plain click never moves the ruler (so selecting text is
 *  never disturbed); Option/Alt+click does. Clicking a highlight shows its question
 *  or note (where both overlap, whichever tab is open wins; otherwise the question). */
function clickInBook(p: InputParts, e: MouseEvent): void {
  if (e.detail !== 1 || !window.getSelection()?.isCollapsed) return
  const target = e.target as HTMLElement
  if (target.closest('a, .annotationLayer section')) return
  if (e.altKey && p.rulerControls.on) {
    const page = target.closest<HTMLElement>('.page')?.dataset.pageNumber
    if (page) void p.ruler.placeAtPoint(e.clientX, e.clientY, Number(page))
    return
  }
  const hits = p.highlights.marksAt(e.clientX, e.clientY)
  const hit = hits.find((h) => p.side.showing(h.source)) ?? hits.find((h) => h.source === 'chat') ?? hits[0]
  if (hit?.source === 'notes') p.notes.show(hit.id)
  else if (hit) p.aiChat.showTurn(hit.id)
}

export function listenForInput(p: InputParts): void {
  const actions = actionsFor(p)
  listenForKeys({
    active: p.hasBook,
    singleKeys: () => p.settings.singleKeys,
    rulerOn: () => p.rulerControls.on,
    escape: () => escape(p),
    run: (action) => actions[action]()
  })
  // Menu items the UI handles.
  window.readbuddy.onCommand((command) => {
    if (command === 'ai-settings') p.aiChat.openKeyDialog()
    if (command === 'ai-compact') p.aiChat.compactNow()
    if (command === 'notes-export') void p.notes.exportNow()
  })
  p.container.addEventListener('click', (e) => clickInBook(p, e))
}
