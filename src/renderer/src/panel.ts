// The side panel on the right: two tabs, Ask AI (the chat) and Notes.
//
// It owns only the frame: which tab shows, open/closed, and the width (drag the
// left edge; double-click it to reset). What's inside each tab belongs to AiChat
// and NotesPanel, which call show()/hide() and get told through onChange.

import { $ } from './dom'

type PanelTab = 'chat' | 'notes'

export class SidePanel {
  private readonly el = $<HTMLElement>('ai-panel')
  private readonly views: Record<PanelTab, HTMLElement> = { chat: $('chat-view'), notes: $('notes-view') }
  private current: PanelTab = 'chat'
  /** Listeners: the toolbar buttons, room for the panel, and the tabs' contents. */
  private readonly listeners: ((open: boolean, tab: PanelTab) => void)[] = []

  constructor() {
    $('panel-tabs').addEventListener('click', (e) => {
      const tab = (e.target as HTMLElement).closest<HTMLElement>('[data-tab]')?.dataset.tab as PanelTab | undefined
      if (tab) this.show(tab)
    })
    // The toolbar buttons show which tab is open. (The chat's button opens the chat
    // itself: AiChat.setOpen also scrolls to the latest answer.)
    const toolbar: Record<PanelTab, HTMLElement> = { chat: $('ai-toggle'), notes: $('notes-toggle') }
    toolbar.notes.addEventListener('click', () => this.toggle('notes'))
    this.onChange((open, current) => {
      // The book makes room for the panel; "fit width" re-fits through the zoom ResizeObserver.
      document.body.classList.toggle('ai-open', open)
      for (const [tab, button] of Object.entries(toolbar)) button.setAttribute('aria-pressed', String(open && tab === current))
    })
    this.setUpResize()
  }

  onChange(listener: (open: boolean, tab: PanelTab) => void): void {
    this.listeners.push(listener)
  }

  get isOpen(): boolean {
    return !this.el.hidden
  }

  /** Is this tab what's on screen right now? */
  showing(tab: PanelTab): boolean {
    return this.isOpen && this.current === tab
  }

  show(tab: PanelTab): void {
    if (this.showing(tab)) return
    this.current = tab
    for (const [name, view] of Object.entries(this.views)) view.hidden = name !== tab
    for (const b of $('panel-tabs').querySelectorAll<HTMLElement>('[data-tab]')) {
      b.setAttribute('aria-selected', String(b.dataset.tab === tab))
    }
    this.el.hidden = false
    this.emit()
  }

  hide(): void {
    if (!this.isOpen) return
    this.el.hidden = true
    this.emit()
  }

  /** Toolbar buttons: open this tab, or close the panel if it's already showing. */
  toggle(tab: PanelTab): void {
    if (this.showing(tab)) this.hide()
    else this.show(tab)
  }

  private emit(): void {
    for (const l of this.listeners) l(this.isOpen, this.current)
  }

  // --- Resizing ---------------------------------------------------------------------
  // Drag the panel's left edge; double-click it to reset. The book keeps at least 360px.

  private static readonly WIDTH_KEY = 'readbuddy.aiWidth.chat' // name kept from when it was chat-only

  private clampWidth(w: number): number {
    return Math.round(Math.max(320, Math.min(w, window.innerWidth - 360)))
  }

  private applyWidth(): void {
    let saved = 0
    try {
      saved = Number(localStorage.getItem(SidePanel.WIDTH_KEY)) || 0
    } catch {
      // storage unavailable: the default is fine
    }
    if (saved) document.body.style.setProperty('--ai-w', `${this.clampWidth(saved)}px`)
    else document.body.style.removeProperty('--ai-w')
  }

  private setUpResize(): void {
    const handle = document.createElement('div')
    handle.className = 'ai-resize'
    handle.title = 'Drag to resize · double-click to reset'
    this.el.append(handle)
    this.applyWidth()

    let dragging = false
    handle.addEventListener('pointerdown', (e) => {
      dragging = true
      handle.setPointerCapture(e.pointerId)
      document.body.classList.add('resizing-panel')
      e.preventDefault()
    })
    handle.addEventListener('pointermove', (e) => {
      if (dragging) document.body.style.setProperty('--ai-w', `${this.clampWidth(window.innerWidth - e.clientX)}px`)
    })
    const stop = (): void => {
      if (!dragging) return
      dragging = false
      document.body.classList.remove('resizing-panel')
      const width = parseFloat(document.body.style.getPropertyValue('--ai-w'))
      try {
        if (width) localStorage.setItem(SidePanel.WIDTH_KEY, String(width))
      } catch {
        // not remembered; fine
      }
    }
    handle.addEventListener('pointerup', stop)
    handle.addEventListener('pointercancel', stop)
    handle.addEventListener('dblclick', () => {
      try {
        localStorage.removeItem(SidePanel.WIDTH_KEY)
      } catch {
        // ignore
      }
      this.applyWidth()
    })
    window.addEventListener('resize', () => this.applyWidth())
  }
}
