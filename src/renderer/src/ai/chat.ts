// The Ask AI chat: one continuous conversation per book, docked on the right
// (like a code editor's chat panel).
//
// Every question carries an anchor, i.e. where it was asked:
//   - a selection: the passage you selected (or the ruler's text, via A), or
//   - a view: the page(s) on screen when nothing is selected.
// The composer always shows which one will be attached. Your messages show it as
// a chip that jumps back to the place, so the conversation stays traceable to the book.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { AiEvent, Anchor, Turn } from '../../../shared/api'
import { icon } from '../icons'
import { BookText } from './bookText'
import type { HighlightLayer } from './highlights'
import { renderMarkdown } from './markdown'

export type QuickAction = 'explain' | 'simpler' | 'analogy'

const ACTIONS: Record<QuickAction, { label: string; prompt: string }> = {
  explain: { label: 'Explain', prompt: 'Explain this.' },
  simpler: { label: 'Simpler', prompt: 'Explain this in simpler terms, for someone new to the topic.' },
  analogy: { label: 'Analogy', prompt: 'Give me an analogy or a concrete example that makes this click.' }
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

const pageLabel = (pages: number[]): string => {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  if (sorted.length === 1) return `p. ${sorted[0]}`
  const contiguous = sorted.every((p, i) => i === 0 || p === sorted[i - 1] + 1)
  return contiguous ? `pp. ${sorted[0]}–${sorted[sorted.length - 1]}` : `pp. ${sorted.join(', ')}`
}

export interface ChatHost {
  /** Pages currently on screen. */
  visiblePages(): number[]
  /** Scroll the book so a content-coordinate y is in view. */
  scrollToContentY(y: number): void
  /** Show a page (for questions asked about the view). */
  goToPage(page: number): void
}

export class AiChat {
  private readonly panel = $<HTMLElement>('ai-panel')
  private readonly list = $<HTMLDivElement>('chat-messages')
  private readonly empty = $<HTMLElement>('ai-empty')
  private readonly input = $<HTMLTextAreaElement>('chat-input')
  private readonly sendButton = $<HTMLButtonElement>('chat-send')
  private readonly pill = $<HTMLElement>('context-pill')
  private readonly quick: HTMLButtonElement[] = []
  private readonly dialog = $<HTMLDialogElement>('key-dialog')

  private bookId = ''
  private title = ''
  private text: BookText | null = null
  private turns: Turn[] = []
  /** A passage chosen for the next question (selection, popover or A). */
  private pending: Anchor | null = null
  /** The answer being streamed, if any (one at a time). */
  private streaming: { requestId: string; turn: Turn } | null = null
  /** A question is being prepared (page text, storing it): blocks a second send. */
  private sending = false
  /** Rendered answers, so a redraw doesn't re-parse every Markdown answer. */
  private rendered = new Map<number, { text: string; html: DocumentFragment }>()
  private renderQueued = false
  private active: number | null = null
  private afterKey: (() => void) | null = null

  onOpenChange: (open: boolean) => void = () => {}

  constructor(
    private readonly highlights: HighlightLayer,
    private readonly host: ChatHost
  ) {
    window.readbuddy.ai.onEvent((e) => this.onEvent(e))
    this.setUpComposer()
    this.setUpKeyDialog()
    this.setUpResize()
    $('ai-key-link').addEventListener('click', () => this.openKeyDialog())
  }

  // --- Book & visibility ------------------------------------------------------------

  async setBook(doc: PDFDocumentProxy, bookId: string, title: string): Promise<void> {
    this.bookId = bookId
    this.title = title
    this.text = new BookText(doc)
    this.pending = null
    this.active = null
    // An answer still streaming for the previous book keeps going in the
    // background (it's saved there); this book's chat isn't blocked by it.
    this.streaming = null
    this.rendered.clear()
    this.turns = []
    const turns = await window.readbuddy.session.load(bookId)
    if (this.bookId !== bookId) return // another book was opened meanwhile
    this.turns = turns
    this.render()
    this.refreshContext()
    this.list.scrollTop = this.list.scrollHeight
  }

  get isOpen(): boolean {
    return !this.panel.hidden
  }

  setOpen(open: boolean): void {
    this.panel.hidden = !open
    this.onOpenChange(open)
    if (open) {
      this.refreshContext()
      this.list.scrollTop = this.list.scrollHeight
    }
  }

  // --- Context ----------------------------------------------------------------------

  /** Use a passage for the next question. With an action, ask right away. */
  askAbout(anchor: Anchor, action: QuickAction | null): void {
    this.pending = anchor
    this.setOpen(true)
    this.refreshContext()
    if (action) void this.send(ACTIONS[action].prompt, action)
    else this.input.focus()
  }

  /** What the next question will be about. */
  private currentAnchor(): Anchor {
    if (this.pending) return this.pending
    const pages = this.host.visiblePages()
    return { kind: 'view', pages: pages.length ? pages : [1] }
  }

  /** Update the "context" line above the input (call when the view changes). */
  refreshContext(): void {
    if (this.panel.hidden) return
    const anchor = this.currentAnchor()
    this.pill.replaceChildren()
    this.pill.classList.toggle('selection', anchor.kind === 'selection')
    const label = document.createElement('span')
    label.className = 'pill-label'
    if (anchor.kind === 'selection') {
      label.textContent = `¶ ${pageLabel(anchor.pages)}`
      const quote = document.createElement('span')
      quote.className = 'pill-quote'
      quote.textContent = anchor.text ?? ''
      const clear = document.createElement('button')
      clear.className = 'tool pill-clear'
      clear.title = 'Use the visible pages instead'
      clear.setAttribute('aria-label', 'Remove selection')
      clear.append(icon('close'))
      clear.addEventListener('click', () => {
        this.pending = null
        this.refreshContext()
        this.input.focus()
      })
      this.pill.append(label, quote, clear)
    } else {
      label.textContent = `Viewing ${pageLabel(anchor.pages)}`
      this.pill.append(label)
    }
    this.input.placeholder = anchor.kind === 'selection' ? 'Ask about this passage…' : 'Ask about these pages…'
  }

  /** Bring a question into view in the chat (e.g. after clicking its highlight). */
  showTurn(id: number): void {
    this.setOpen(true)
    this.active = id
    this.render()
    const el = this.list.querySelector<HTMLElement>(`[data-turn="${id}"]`)
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el?.classList.add('flash')
    setTimeout(() => el?.classList.remove('flash'), 1200)
  }

  // --- Asking -----------------------------------------------------------------------

  private async send(question: string, action?: QuickAction, anchor = this.currentAnchor()): Promise<void> {
    if (!question.trim() || this.streaming || this.sending || !this.text) return
    // Claimed before the first await, so a second Enter can't send it twice.
    this.sending = true
    const draft = this.input.value
    this.input.value = ''
    try {
      await this.ask(question, action, anchor)
    } catch (err) {
      if (!this.input.value) this.input.value = draft
      this.showStatus(`Couldn't send that: ${err instanceof Error ? err.message : String(err)}`, true)
    } finally {
      this.sending = false
      this.render()
    }
  }

  private async ask(question: string, action: QuickAction | undefined, anchor: Anchor): Promise<void> {
    const bookId = this.bookId
    const text = this.text!
    if (!(await window.readbuddy.ai.hasKey())) {
      if (!this.input.value && !action) this.input.value = question
      this.afterKey = () => void this.send(question, action, anchor)
      this.openKeyDialog()
      return
    }

    // Pages to offer: a selection's page and the one before it (for references
    // like "as above"); for a view, the pages on screen. The backend only sends
    // the ones Claude hasn't seen yet in this conversation.
    const first = Math.min(...anchor.pages)
    const offer = anchor.kind === 'selection' ? [first - 1, ...anchor.pages] : anchor.pages
    const pageNumbers = [...new Set(offer)].filter((p) => p >= 1).sort((a, b) => a - b)
    const [pages, chapter] = await Promise.all([
      Promise.all(pageNumbers.map(async (page) => ({ page, text: await text.pageText(page) }))),
      text.chapter(first)
    ])
    if (this.bookId !== bookId) return

    const requestId = crypto.randomUUID()
    const started = await window.readbuddy.ai.ask({
      requestId,
      bookId,
      book: { title: this.title, chapter },
      anchor,
      question,
      ...(action ? { action } : {}),
      pages
    })
    if (this.bookId !== bookId) return // saved in that book's conversation
    const now = Date.now()
    this.turns.push({
      id: started.userTurnId,
      role: 'user',
      text: question,
      anchor,
      createdAt: now,
      inWindow: true,
      ...(started.recalled.length ? { recalled: started.recalled } : {}),
      ...(action ? { action } : {})
    })
    const answer: Turn = { id: started.assistantTurnId, role: 'assistant', text: '', createdAt: now, inWindow: true }
    this.turns.push(answer)
    this.streaming = { requestId, turn: answer }
    this.pending = null
    this.active = anchor.kind === 'selection' ? started.userTurnId : this.active
    this.render()
    this.refreshContext()
    this.list.scrollTop = this.list.scrollHeight
  }

  // --- Memory ------------------------------------------------------------------------

  /** Move older messages into memory notes now (menu item; normally automatic). */
  compactNow(): void {
    if (!this.bookId) return
    void window.readbuddy.ai.compact(this.bookId, this.title)
  }

  private memoryTimer: ReturnType<typeof setTimeout> | undefined

  /** The status line above the composer. Hides itself after a few seconds unless `sticky`. */
  private showStatus(message: string, error: boolean, sticky = false): void {
    const status = $('memory-status')
    clearTimeout(this.memoryTimer)
    status.hidden = false
    status.classList.toggle('error', error)
    status.textContent = message
    if (!sticky) this.memoryTimer = setTimeout(() => (status.hidden = true), 5000)
  }

  private async onMemory(e: Extract<AiEvent, { type: 'memory' }>): Promise<void> {
    if (e.bookId !== this.bookId) return
    if (e.state === 'compacting') return this.showStatus('Saving older messages to memory…', false, true)
    if (e.state === 'error') return this.showStatus(`Couldn't save to memory: ${e.message ?? 'unknown error'}`, true)
    this.showStatus(e.notes ? `Saved ${e.notes} note${e.notes === 1 ? '' : 's'} to memory.` : 'Nothing older to save to memory yet.', false)
    // Which turns are in memory changed. Update just that flag on the turns we
    // have, so an answer streaming (or being sent) right now isn't replaced.
    const bookId = this.bookId
    const fresh = await window.readbuddy.session.load(bookId)
    if (this.bookId !== bookId) return
    const inWindow = new Map(fresh.map((t) => [t.id, t.inWindow]))
    for (const t of this.turns) t.inWindow = inWindow.get(t.id) ?? t.inWindow
    this.render()
  }

  private onEvent(e: AiEvent): void {
    if (e.type === 'memory') {
      void this.onMemory(e)
      return
    }
    if (!this.streaming || e.requestId !== this.streaming.requestId) return
    const { turn } = this.streaming
    if (e.type === 'delta') {
      turn.text += e.text
      this.queueStreamRender()
      return
    }
    this.streaming = null
    if (e.type === 'done') {
      if (e.error) turn.error = e.error
      else if (e.refused && !turn.text) turn.error = 'Claude declined to answer this one.'
    } else {
      turn.error = e.message
      if (e.needsKey) {
        this.afterKey = () => void this.retry()
        this.openKeyDialog(e.message)
      }
    }
    this.render()
  }

  private stop(): void {
    if (this.streaming) window.readbuddy.ai.cancel(this.streaming.requestId)
  }

  /** Ask the last question again (after an error). */
  private async retry(): Promise<void> {
    const answer = this.turns[this.turns.length - 1]
    const question = this.turns[this.turns.length - 2]
    if (answer?.role !== 'assistant' || question?.role !== 'user' || !question.anchor) return
    await window.readbuddy.session.deleteTurns(this.bookId, [question.id, answer.id])
    this.turns.splice(-2, 2)
    this.render()
    void this.send(question.text, question.action as QuickAction | undefined, question.anchor)
  }

  // --- Rendering --------------------------------------------------------------------

  private render(): void {
    this.empty.hidden = this.turns.length > 0
    this.list.hidden = this.turns.length === 0
    // Older messages moved into memory stay readable, below a divider that says so.
    const items: HTMLElement[] = []
    const firstLive = this.turns.findIndex((t) => t.inWindow)
    this.turns.forEach((t, i) => {
      if (i === firstLive && i > 0) {
        const divider = document.createElement('div')
        divider.className = 'memory-divider'
        divider.textContent = 'Older messages are in memory. Claude recalls them as notes when you come back to those pages.'
        items.push(divider)
      }
      const el = this.renderTurn(t)
      if (!t.inWindow) el.classList.add('compacted')
      items.push(el)
    })
    this.list.replaceChildren(...items)
    // Questions about a passage get a highlight in the book.
    // (Several questions about the same passage share one highlight.)
    const seen = new Set<string>()
    const marks = this.turns
      .filter((t) => t.role === 'user' && t.anchor?.kind === 'selection' && t.anchor.rects?.length)
      .filter((t) => {
        const key = JSON.stringify(t.anchor!.rects)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .map((t) => ({ id: t.id, rects: t.anchor!.rects! }))
    this.highlights.setMarks(marks, this.active)
    // While an answer streams: no quick actions, Send becomes Stop.
    const busy = Boolean(this.streaming)
    for (const b of this.quick) b.disabled = busy
    this.sendButton.textContent = busy ? 'Stop' : 'Send'
  }

  private renderTurn(turn: Turn): HTMLElement {
    const el = document.createElement('div')
    el.className = turn.role === 'user' ? 'turn user' : 'turn msg assistant'
    el.dataset.turn = String(turn.id)
    if (turn.role === 'user') {
      const meta = document.createElement('div')
      meta.className = 'turn-meta'
      if (turn.recalled?.length) {
        // The recall hook brought notes from memory into this question.
        const mem = document.createElement('span')
        mem.className = 'memory-chip'
        const pages = [...new Set(turn.recalled.flatMap((r) => r.pages))]
        mem.textContent = `memory · ${pageLabel(pages)}`
        mem.title = 'Notes recalled from earlier in the conversation:\n' +
          turn.recalled.map((r) => `• ${pageLabel(r.pages)}${r.passage ? `: “${r.passage.slice(0, 80)}”` : ''}`).join('\n')
        meta.append(mem)
      }
      if (turn.anchor) meta.append(this.anchorChip(turn))
      if (turn.action && turn.action in ACTIONS) {
        const action = document.createElement('span')
        action.className = 'chip'
        action.textContent = ACTIONS[turn.action as QuickAction].label
        meta.append(action)
      }
      el.append(meta)
      if (!turn.action) {
        const bubble = document.createElement('div')
        bubble.className = 'bubble'
        bubble.textContent = turn.text
        el.append(bubble)
      }
      return el
    }
    this.fillAnswer(el, turn)
    return el
  }

  /** "¶ p. 65" for a passage, "pp. 64–65" for what was on screen. Click: go there. */
  private anchorChip(turn: Turn): HTMLElement {
    const a = turn.anchor!
    const chip = document.createElement('button')
    chip.className = 'anchor-chip'
    if (a.kind === 'selection') {
      chip.textContent = `¶ ${pageLabel(a.pages)}`
      chip.title = a.text ? `“${a.text}”` : 'Show the passage'
      chip.addEventListener('click', () => {
        this.active = turn.id
        this.render()
        const y = a.rects ? this.highlights.topOf(a.rects) : null
        if (y !== null) this.host.scrollToContentY(y)
        else this.host.goToPage(a.pages[0])
      })
    } else {
      chip.textContent = pageLabel(a.pages)
      chip.title = 'Asked while viewing these pages'
      chip.addEventListener('click', () => this.host.goToPage(a.pages[0]))
    }
    return chip
  }

  private fillAnswer(el: HTMLElement, turn: Turn): void {
    const isStreaming = this.streaming?.turn === turn
    el.replaceChildren()
    if (turn.text) el.append(this.markdown(turn))
    if (isStreaming && !turn.text) {
      const thinking = document.createElement('span')
      thinking.className = 'thinking'
      thinking.textContent = 'Thinking'
      el.append(thinking)
    }
    el.classList.toggle('streaming', isStreaming)
    if (turn.error) {
      const err = document.createElement('div')
      err.className = 'msg-error'
      err.textContent = turn.error
      if (this.turns[this.turns.length - 1] === turn && !isStreaming) {
        const retry = document.createElement('button')
        retry.textContent = 'Try again'
        retry.addEventListener('click', () => void this.retry())
        err.append(' ', retry)
      }
      el.append(err)
    }
  }

  /** An answer's Markdown as HTML, parsed once per version of its text. */
  private markdown(turn: Turn): DocumentFragment {
    let cached = this.rendered.get(turn.id)
    if (cached?.text !== turn.text) {
      cached = { text: turn.text, html: renderMarkdown(turn.text) }
      this.rendered.set(turn.id, cached)
    }
    return cached.html.cloneNode(true) as DocumentFragment
  }

  /** Streaming: redraw just the answer being written, at most once per frame. */
  private queueStreamRender(): void {
    if (this.renderQueued) return
    this.renderQueued = true
    requestAnimationFrame(() => {
      this.renderQueued = false
      const turn = this.streaming?.turn
      const el = turn && this.list.querySelector<HTMLElement>(`[data-turn="${turn.id}"]`)
      if (!turn || !el) return
      const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 60
      this.fillAnswer(el, turn)
      if (atBottom) this.list.scrollTop = this.list.scrollHeight // follow the text as it arrives
    })
  }

  // --- Composer ---------------------------------------------------------------------

  private setUpComposer(): void {
    const quickRow = $('chat-quick')
    for (const [key, a] of Object.entries(ACTIONS) as [QuickAction, { label: string; prompt: string }][]) {
      const b = document.createElement('button')
      b.textContent = a.label
      b.addEventListener('click', () => void this.send(a.prompt, key))
      quickRow.append(b)
      this.quick.push(b)
    }
    const submit = (): void => {
      if (this.streaming) return this.stop()
      void this.send(this.input.value)
    }
    this.sendButton.addEventListener('click', submit)
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        if (!this.streaming) submit()
      } else if (e.key === 'Escape') {
        this.input.blur()
      }
    })
  }

  // --- Resizing ---------------------------------------------------------------------
  // Drag the panel's left edge; double-click it to reset. The book keeps at least 360px.

  private static readonly WIDTH_KEY = 'readbuddy.aiWidth.chat'

  private clampWidth(w: number): number {
    return Math.round(Math.max(320, Math.min(w, window.innerWidth - 360)))
  }

  private applyWidth(): void {
    let saved = 0
    try {
      saved = Number(localStorage.getItem(AiChat.WIDTH_KEY)) || 0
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
    this.panel.append(handle)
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
        if (width) localStorage.setItem(AiChat.WIDTH_KEY, String(width))
      } catch {
        // not remembered; fine
      }
    }
    handle.addEventListener('pointerup', stop)
    handle.addEventListener('pointercancel', stop)
    handle.addEventListener('dblclick', () => {
      try {
        localStorage.removeItem(AiChat.WIDTH_KEY)
      } catch {
        // ignore
      }
      this.applyWidth()
    })
    window.addEventListener('resize', () => this.applyWidth())
  }

  // --- API key dialog -----------------------------------------------------------------

  openKeyDialog(message?: string): void {
    const status = $('key-status')
    status.textContent = message ?? ''
    status.classList.toggle('error', Boolean(message))
    $<HTMLInputElement>('key-input').value = ''
    void window.readbuddy.ai.hasKey().then((has) => {
      $('key-remove').hidden = !has
      if (!message) status.textContent = has ? 'A key is saved. Paste a new one to replace it.' : ''
    })
    if (!this.dialog.open) this.dialog.showModal()
  }

  private setUpKeyDialog(): void {
    const input = $<HTMLInputElement>('key-input')
    const status = $('key-status')
    const save = $<HTMLButtonElement>('key-save')

    save.addEventListener('click', async () => {
      save.disabled = true
      status.classList.remove('error')
      status.textContent = 'Checking the key with Anthropic…'
      const result = await window.readbuddy.ai.setKey(input.value)
      save.disabled = false
      if (!result.ok) {
        status.textContent = result.error
        status.classList.add('error')
        return
      }
      input.value = ''
      const next = this.afterKey
      this.afterKey = null
      this.dialog.close()
      next?.()
    })
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        save.click()
      }
    })
    $('key-cancel').addEventListener('click', () => {
      this.afterKey = null
      this.dialog.close()
    })
    $('key-remove').addEventListener('click', async () => {
      await window.readbuddy.ai.clearKey()
      status.classList.remove('error')
      status.textContent = 'Key removed.'
      $('key-remove').hidden = true
    })
    this.dialog.addEventListener('cancel', () => (this.afterKey = null)) // Esc
  }
}
