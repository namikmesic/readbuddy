// The small "Ask / Note" bar next to a text selection, made with the mouse or the
// keyboard. It sits above the selection, over text already read, so it never covers
// the line you're about to read; below it only when there's no room above.

import type { Anchor } from '../../shared/api'
import { anchorFromSelection } from './ai/highlights'
import { $ } from './dom'

interface SelectionActions {
  ask(anchor: Anchor): void
  note(anchor: Anchor): void
}

export class SelectionBar {
  private readonly bar = $<HTMLDivElement>('ask-popover')
  /** While the mouse button is down the selection is still growing: wait for mouseup. */
  private pointerSelecting = false
  private settleTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly container: HTMLElement,
    actions: SelectionActions
  ) {
    container.addEventListener('pointerdown', () => (this.pointerSelecting = true))
    document.addEventListener('pointerup', () => {
      if (!this.pointerSelecting) return
      this.pointerSelecting = false
      setTimeout(() => this.show()) // let the browser finish updating the selection
    })
    // Keyboard selection (Shift+arrows, caret browsing): show the bar once it settles.
    document.addEventListener('selectionchange', () => {
      clearTimeout(this.settleTimer)
      if (window.getSelection()?.isCollapsed) return this.hide()
      if (!this.pointerSelecting) this.settleTimer = setTimeout(() => this.show(), 250)
    })
    container.addEventListener('scroll', () => this.hide())
    // Keep the selection alive while clicking the bar's buttons.
    this.bar.addEventListener('mousedown', (e) => e.preventDefault())
    this.bar.addEventListener('click', (e) => {
      const selection = window.getSelection()
      const anchor = selection && anchorFromSelection(selection)
      const action = (e.target as HTMLElement).closest('button')?.dataset.action
      if (!action || !anchor) return
      if (action === 'note') actions.note(anchor)
      else actions.ask(anchor)
      selection.removeAllRanges()
      this.hide()
    })
  }

  get isOpen(): boolean {
    return !this.bar.hidden
  }

  hide(): void {
    this.bar.hidden = true
  }

  private show(): void {
    const selection = window.getSelection()
    if (!selection || !anchorFromSelection(selection)) return this.hide()
    const rects = [...selection.getRangeAt(0).getClientRects()].filter((r) => r.width > 1 && r.height > 1)
    const first = rects[0]
    const last = rects[rects.length - 1]
    if (!first || !last) return this.hide()
    this.bar.hidden = false
    this.place(first, last)
  }

  /** Centred over the selection's first line; below its last line if there's no room above. */
  private place(first: DOMRect, last: DOMRect): void {
    const width = this.bar.offsetWidth
    const height = this.bar.offsetHeight
    const top = this.container.getBoundingClientRect().top
    const above = first.top - height - 8
    this.bar.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, first.left + (first.right - first.left) / 2 - width / 2))}px`
    this.bar.style.top = above >= top + 8 ? `${above}px` : `${Math.min(window.innerHeight - height - 8, last.bottom + 8)}px`
  }
}
