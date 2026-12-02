// The Ask AI chat: one continuous conversation per book, docked on the right
// (like a code editor's chat panel).
//
// Every question carries an anchor, i.e. where it was asked:
//   - a selection: the passage you selected (or the ruler's text, via A), or
//   - a view: the page(s) on screen when nothing is selected.
// The composer always shows which one will be attached. Your messages show it as
// a chip that jumps back to the place, so the conversation stays traceable to the book.
//
// Side threads: any answered question in the main conversation can get follow-ups
// in its own thread (like replying in a thread in a chat app). The panel then shows
// just that question and its follow-ups; Back returns to the main conversation.
// The backend keeps thread turns out of the main conversation Claude sees.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { AiEvent, Anchor, Turn } from '../../../shared/api'
import { icon } from '../icons'
import { BookText } from './bookText'
import type { HighlightLayer } from './highlights'
import { renderMarkdown } from './markdown'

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
  private readonly dialog = $<HTMLDialogElement>('key-dialog')
  private readonly threadBar = $<HTMLElement>('thread-bar')

  private bookId = ''
  private title = ''
  private text: BookText | null = null
  /** Every turn of the book: the main conversation and all threads. */
  private turns: Turn[] = []
  /** The open side thread (the id of the main question it hangs off), or null for the main conversation. */
  private thread: number | null = null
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
    $('thread-back').addEventListener('click', () => this.closeThread())
  }

  // --- Book & visibility ------------------------------------------------------------

  async setBook(doc: PDFDocumentProxy, bookId: string, title: string): Promise<void> {
    this.bookId = bookId
    this.title = title
    this.text = new BookText(doc)
    this.pending = null
    this.active = null
    this.thread = null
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

  // --- Threads ----------------------------------------------------------------------

  /** The turns of the conversation on screen: the main one, or the open thread. */
  private conversation(): Turn[] {
    return this.turns.filter((t) => (this.thread === null ? t.threadId === undefined : t.threadId === this.thread))
  }

  private rootOf(threadId: number): Turn | undefined {
    return this.turns.find((t) => t.id === threadId)
  }

  /** Show the side thread on a main-conversation question. */
  openThread(rootId: number): void {
    const root = this.rootOf(rootId)
    if (!root || root.role !== 'user' || root.threadId !== undefined) return
    this.thread = rootId
    this.setOpen(true)
    this.render()
    this.refreshContext()
    this.list.scrollTop = this.list.scrollHeight
    this.input.focus()
  }

  /** Back to the main conversation, at the question the thread was about. */
  closeThread(): void {
    const rootId = this.thread
    if (rootId === null) return
    this.thread = null
    this.render()
    this.refreshContext()
    this.list.querySelector(`[data-turn="${rootId}"]`)?.scrollIntoView({ block: 'center' })
  }

  get inThread(): boolean {
    return this.thread !== null
  }

  // --- Context ----------------------------------------------------------------------

  /** Use a passage for the next question, and put the cursor in the input. */
  askAbout(anchor: Anchor): void {
    this.pending = anchor
    this.setOpen(true)
    this.refreshContext()
    this.input.focus()
  }

  /** What the next question will be about. In a thread, by default, the same
   *  place as the question the thread follows up on. */
  private currentAnchor(): Anchor {
    if (this.pending) return this.pending
    const root = this.thread !== null ? this.rootOf(this.thread) : undefined
    if (root?.anchor) return root.anchor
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
    if (this.thread !== null && !this.pending) {
      // A follow-up: about the same place as the thread's question.
      label.textContent = anchor.kind === 'selection' ? `¶ ${pageLabel(anchor.pages)}` : pageLabel(anchor.pages)
      const quote = document.createElement('span')
      quote.className = 'pill-quote'
      quote.textContent = anchor.kind === 'selection' ? (anchor.text ?? '') : 'Same pages as the question'
      this.pill.append(label, quote)
      this.input.placeholder = 'Ask a follow-up…'
      return
    }
    if (anchor.kind === 'selection') {
      label.textContent = `¶ ${pageLabel(anchor.pages)}`
      const quote = document.createElement('span')
      quote.className = 'pill-quote'
      quote.textContent = anchor.text ?? ''
      const clear = document.createElement('button')
      clear.className = 'tool pill-clear'
      clear.title = this.thread !== null ? 'Use the thread’s place instead' : 'Use the visible pages instead'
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

  /** Bring a question into view in the chat (e.g. after clicking its highlight),
   *  switching to the thread it's in, or to the main conversation. */
  showTurn(id: number): void {
    const turn = this.turns.find((t) => t.id === id)
    if (turn) this.thread = turn.threadId ?? null
    this.setOpen(true)
    this.refreshContext()
    this.active = id
    this.render()
    const el = this.list.querySelector<HTMLElement>(`[data-turn="${id}"]`)
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el?.classList.add('flash')
    setTimeout(() => el?.classList.remove('flash'), 1200)
  }

  // --- Asking -----------------------------------------------------------------------

  private async send(question: string, anchor = this.currentAnchor(), threadId = this.thread): Promise<void> {
    if (!question.trim() || this.streaming || this.sending || !this.text) return
    // Claimed before the first await, so a second Enter can't send it twice.
    this.sending = true
    const draft = this.input.value
    this.input.value = ''
    try {
      await this.ask(question, anchor, threadId)
    } catch (err) {
      if (!this.input.value) this.input.value = draft
      this.showStatus(`Couldn't send that: ${err instanceof Error ? err.message : String(err)}`, true)
    } finally {
      this.sending = false
      this.render()
    }
  }

  private async ask(question: string, anchor: Anchor, threadId: number | null): Promise<void> {
    const bookId = this.bookId
    const text = this.text!
    if (!(await window.readbuddy.ai.hasKey())) {
      if (!this.input.value) this.input.value = question
      this.afterKey = () => void this.send(question, anchor, threadId)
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
      pages,
      ...(threadId !== null ? { threadId } : {})
    })
    if (this.bookId !== bookId) return // saved in that book's conversation
    const now = Date.now()
    const inThread = threadId !== null ? { threadId } : {}
    this.turns.push({
      id: started.userTurnId,
      role: 'user',
      text: question,
      anchor,
      createdAt: now,
      inWindow: true,
      ...(started.recalled.length ? { recalled: started.recalled } : {}),
      ...inThread
    })
    const answer: Turn = { id: started.assistantTurnId, role: 'assistant', text: '', createdAt: now, inWindow: true, ...inThread }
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

  /** Ask the last question of the conversation on screen again (after an error). */
  private async retry(): Promise<void> {
    const conversation = this.conversation()
    const answer = conversation[conversation.length - 1]
    const question = conversation[conversation.length - 2]
    if (answer?.role !== 'assistant' || question?.role !== 'user' || !question.anchor) return
    const threadId = this.thread
    await window.readbuddy.session.deleteTurns(this.bookId, [question.id, answer.id])
    this.turns = this.turns.filter((t) => t !== question && t !== answer)
    this.render()
    void this.send(question.text, question.anchor, threadId)
  }

  // --- Rendering --------------------------------------------------------------------

  private render(): void {
    const root = this.thread !== null ? this.rootOf(this.thread) : undefined
    if (this.thread !== null && !root) this.thread = null // its question was deleted
    const conversation = this.conversation()
    const showList = conversation.length > 0 || root !== undefined
    this.empty.hidden = showList
    this.list.hidden = !showList
    this.threadBar.hidden = !root
    const items: HTMLElement[] = []

    if (root) {
      // The thread: its question (and answer) at the top, then the follow-ups.
      const title = $('thread-title')
      title.replaceChildren()
      const b = document.createElement('b')
      b.textContent = 'Thread'
      title.append(b, ` · ${root.text}`)
      title.title = root.text
      // The root's answer is the next main-conversation turn after it.
      const next = this.turns.slice(this.turns.indexOf(root) + 1).find((t) => t.threadId === undefined)
      for (const t of next?.role === 'assistant' ? [root, next] : [root]) {
        const el = this.renderTurn(t)
        el.classList.add('thread-root')
        items.push(el)
      }
      const divider = document.createElement('div')
      divider.className = 'memory-divider'
      divider.textContent = conversation.length ? 'Follow-ups' : 'Ask a follow-up below. It stays in this thread.'
      items.push(divider)
    }

    // Older messages moved into memory stay readable, below a divider that says so.
    const firstLive = conversation.findIndex((t) => t.inWindow)
    conversation.forEach((t, i) => {
      if (i === firstLive && i > 0) {
        const divider = document.createElement('div')
        divider.className = 'memory-divider'
        divider.textContent = 'Older messages are in memory. Claude recalls them as notes when you come back to those pages.'
        items.push(divider)
      }
      // In a thread, a follow-up about the thread's own place doesn't repeat it.
      const samePlace = root !== undefined && JSON.stringify(t.anchor) === JSON.stringify(root.anchor)
      const el = this.renderTurn(t, samePlace)
      if (!t.inWindow) el.classList.add('compacted')
      items.push(el)
      // Main conversation: under each answered question, a way into its thread.
      const question = conversation[i - 1]
      if (!root && t.role === 'assistant' && question?.role === 'user' && t.text.trim() && this.streaming?.turn !== t) {
        items.push(this.threadLink(question))
      }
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
    // While an answer streams, Send becomes Stop.
    this.sendButton.textContent = this.streaming ? 'Stop' : 'Send'
  }

  private renderTurn(turn: Turn, hidePlace = false): HTMLElement {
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
      if (turn.anchor && !hidePlace) meta.append(this.anchorChip(turn))
      if (meta.childElementCount) el.append(meta)
      // The passage the question is about, quoted (a few lines; click to see all of it).
      if (turn.anchor?.kind === 'selection' && turn.anchor.text && !hidePlace) {
        const quote = document.createElement('blockquote')
        quote.className = 'turn-quote'
        quote.textContent = turn.anchor.text
        quote.title = 'Click to show the whole passage'
        quote.addEventListener('click', () => quote.classList.toggle('open'))
        el.append(quote)
      }
      // (Questions from the old Explain/Simpler/Analogy buttons show their prompt text.)
      const bubble = document.createElement('div')
      bubble.className = 'bubble'
      bubble.textContent = turn.text
      el.append(bubble)
      return el
    }
    this.fillAnswer(el, turn)
    return el
  }

  /** "Reply in thread", or "3 follow-ups" once the thread has some. */
  private threadLink(question: Turn): HTMLElement {
    const replies = this.turns.filter((t) => t.threadId === question.id && t.role === 'user').length
    const link = document.createElement('button')
    link.className = 'thread-link'
    link.classList.toggle('has-replies', replies > 0)
    link.append(icon('reply'), replies ? `${replies} follow-up${replies === 1 ? '' : 's'}` : 'Reply in thread')
    link.title = 'Follow up on this answer in a side thread (keeps the main conversation tidy)'
    link.addEventListener('click', () => this.openThread(question.id))
    return link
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
      const conversation = this.conversation()
      if (conversation[conversation.length - 1] === turn && !isStreaming) {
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
        // In a thread with nothing typed, Esc goes back to the main conversation.
        if (this.thread !== null && !this.input.value) this.closeThread()
        else this.input.blur()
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
