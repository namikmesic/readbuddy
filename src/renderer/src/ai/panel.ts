// The AI side panel: threads about passages, one per highlight, like comments in
// a shared document. The answer streams in token by token from the backend.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { AiEvent, Anchor, BookThreads, ChatMessage, Thread } from '../../../shared/api'
import { BookText } from './bookText'
import type { HighlightLayer } from './highlights'
import { icon } from '../icons'
import { renderMarkdown } from './markdown'

export type QuickAction = 'explain' | 'simpler' | 'analogy'

const ACTIONS: Record<QuickAction, { label: string; prompt: string }> = {
  explain: { label: 'Explain', prompt: 'Explain this passage.' },
  simpler: { label: 'Simpler', prompt: 'Explain this passage in simpler terms, for someone new to the topic.' },
  analogy: { label: 'Analogy', prompt: 'Give me an analogy or a concrete example that makes this passage click.' }
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

export class AiPanel {
  private readonly panel = $<HTMLElement>('ai-panel')
  private readonly list = $<HTMLDivElement>('ai-threads')
  private readonly empty = $<HTMLElement>('ai-empty')
  private readonly dialog = $<HTMLDialogElement>('key-dialog')

  private bookId = ''
  private title = ''
  private text: BookText | null = null
  private threads: Thread[] = []
  /** The most recently opened thread (its highlight is emphasised). */
  private active: string | null = null
  /** A new thread you haven't asked anything in yet. It only becomes a real
   *  (saved, listed) thread when the first question is sent; leaving discards it. */
  private draft: Thread | null = null
  /** The thread shown in chat mode, or null for the compact list. */
  private chat: string | null = null
  /** The chat view on screen, built once per thread so typing is never interrupted. */
  private chatView: {
    threadId: string
    messages: HTMLElement
    input: HTMLTextAreaElement
    quick: HTMLButtonElement[]
    action: HTMLButtonElement
    count: number
  } | null = null
  private drafts = new Map<string, string>()
  /** Answers being streamed: request id -> where the text goes. */
  private streams = new Map<string, { thread: Thread; message: ChatMessage }>()
  private renderQueued = new Set<ChatMessage>()
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  /** Something to do once the user has saved an API key (e.g. the question they asked). */
  private afterKey: (() => void) | null = null

  /** Called when the panel opens or closes (the page layout makes room for it). */
  onOpenChange: (open: boolean) => void = () => {}

  constructor(
    private readonly highlights: HighlightLayer,
    private readonly scrollToContentY: (y: number) => void
  ) {
    window.readbuddy.ai.onEvent((e) => this.onEvent(e))
    $('ai-settings').addEventListener('click', () => this.openKeyDialog())
    this.setUpResize()
    this.setUpKeyDialog()
  }

  // --- Book & visibility -------------------------------------------------------------

  async setBook(doc: PDFDocumentProxy, bookId: string, title: string): Promise<void> {
    this.bookId = bookId
    this.title = title
    this.text = new BookText(doc)
    this.active = null
    this.chat = null
    this.draft = null
    this.drafts.clear()
    const saved = await window.readbuddy.threads.load(bookId)
    // Threads without a single question are leftovers (older versions saved them).
    this.threads = (saved?.threads ?? []).filter((t) => t.messages.length > 0)
    if (saved && this.threads.length !== saved.threads.length) this.save()
    // An answer interrupted by quitting the app: mark it rather than show it as "thinking".
    for (const t of this.threads) {
      const last = t.messages[t.messages.length - 1]
      if (last?.role === 'assistant' && !last.text && !last.error) last.error = 'This answer was interrupted.'
    }
    this.render()
  }

  get isOpen(): boolean {
    return !this.panel.hidden
  }

  setOpen(open: boolean): void {
    if (!open) this.discardDraft()
    this.panel.hidden = !open
    this.onOpenChange(open)
  }

  /** Drop the unsent new thread (and its typed text), if there is one. */
  private discardDraft(): void {
    if (!this.draft) return
    this.drafts.delete(this.draft.id)
    if (this.chat === this.draft.id) this.chat = null
    if (this.active === this.draft.id) this.active = null
    this.draft = null
    this.render()
  }

  /** Saved threads plus the draft being composed (it gets a highlight too). */
  private visibleThreads(): Thread[] {
    return this.draft ? [...this.threads, this.draft] : this.threads
  }

  // --- Asking ------------------------------------------------------------------------

  /** Start (or reopen) a thread about a passage. With an action, ask right away. */
  askAbout(anchor: Anchor, action: QuickAction | null): void {
    // Same passage = same page, same text, same spot (books repeat sentences sometimes).
    const samePlace = (t: Thread): boolean => Math.abs((t.anchor.rects[0]?.y ?? 0) - (anchor.rects[0]?.y ?? 0)) < 0.005
    let thread = this.threads.find((t) => t.anchor.page === anchor.page && t.anchor.text === anchor.text && samePlace(t))
    if (!thread) {
      this.discardDraft()
      // Not saved yet: it becomes a real thread when the first question is sent.
      thread = { id: crypto.randomUUID(), anchor, messages: [], createdAt: Date.now() }
      this.draft = thread
    }
    this.openChat(thread.id)
    if (action) void this.send(thread, ACTIONS[action].prompt, action)
    else this.focusComposer()
  }

  /** Open a thread in chat mode (e.g. after clicking its highlight). */
  showThread(id: string): void {
    this.openChat(id)
  }

  private openChat(id: string): void {
    if (this.draft && this.draft.id !== id) this.discardDraft()
    this.active = id
    this.chat = id
    this.setOpen(true)
    this.render()
  }

  /** Back to the compact list of all threads. */
  showList(): void {
    this.chat = null
    this.discardDraft()
    this.render()
  }

  private async send(thread: Thread, text: string, action?: QuickAction): Promise<void> {
    if (!text.trim() || this.isStreaming(thread)) return
    if (!(await window.readbuddy.ai.hasKey())) {
      this.afterKey = () => void this.send(thread, text, action)
      this.openKeyDialog()
      return
    }
    if (!this.text) return

    // First question in a new thread: now it's real (listed and saved).
    if (thread === this.draft) {
      this.threads.push(thread)
      this.draft = null
    }
    thread.messages.push({ role: 'user', text, ...(action ? { action } : {}) })
    const answer: ChatMessage = { role: 'assistant', text: '' }
    thread.messages.push(answer)
    this.drafts.delete(thread.id)
    this.render()
    this.save()

    const page = thread.anchor.page
    const [context, chapter] = await Promise.all([this.text.context(page), this.text.chapter(page)])
    const requestId = crypto.randomUUID()
    this.streams.set(requestId, { thread, message: answer })
    this.render() // shows the Stop button
    await window.readbuddy.ai.ask({
      requestId,
      book: { title: this.title, chapter },
      context,
      anchor: thread.anchor,
      messages: thread.messages.slice(0, -1) // everything up to the new question
    })
  }

  private onEvent(e: AiEvent): void {
    const target = this.streams.get(e.requestId)
    if (!target) return
    const { thread, message } = target

    if (e.type === 'delta') {
      message.text += e.text
      this.queueMessageRender(message)
      return
    }
    this.streams.delete(e.requestId)
    if (e.type === 'done') {
      if (e.refused && !message.text) message.error = 'Claude declined to answer this one.'
    } else {
      message.error = e.message
      if (e.needsKey) {
        this.afterKey = () => this.retry(thread)
        this.openKeyDialog(e.message)
      }
    }
    this.render()
    this.save()
  }

  private isStreaming(thread: Thread): boolean {
    return [...this.streams.values()].some((s) => s.thread === thread)
  }

  private stop(thread: Thread): void {
    for (const [requestId, s] of this.streams) if (s.thread === thread) window.readbuddy.ai.cancel(requestId)
  }

  /** Ask the last question again (after an error). */
  private retry(thread: Thread): void {
    const answer = thread.messages.pop()
    const question = thread.messages.pop()
    if (answer?.role !== 'assistant' || question?.role !== 'user') return
    void this.send(thread, question.text, question.action as QuickAction | undefined)
  }

  private deleteThread(thread: Thread): void {
    if (thread === this.draft) {
      this.discardDraft() // nothing asked yet: nothing to confirm
      return
    }
    if (!confirm('Delete this thread and its highlight?')) return
    this.stop(thread)
    this.threads = this.threads.filter((t) => t !== thread)
    if (this.active === thread.id) this.active = null
    if (this.chat === thread.id) this.chat = null
    this.render()
    this.save()
  }

  // --- Saving ------------------------------------------------------------------------

  private save(): void {
    clearTimeout(this.saveTimer)
    const bookId = this.bookId
    const data: BookThreads = { version: 1, threads: this.threads }
    this.saveTimer = setTimeout(() => void window.readbuddy.threads.save(bookId, data), 300)
  }

  // --- Rendering ---------------------------------------------------------------------
  //
  // Two modes. Compact list (default): a narrow column of short cards, so many
  // threads fit. Chat: one thread, a wider panel (sized to the window), with the
  // messages scrolling on their own and the input pinned at the bottom.

  private render(): void {
    const thread = this.chat ? this.visibleThreads().find((t) => t.id === this.chat) : undefined
    if (!thread) this.chat = null
    // Chat mode widens the panel; the book makes room (and "fit width" re-fits).
    document.body.classList.toggle('ai-chat', Boolean(thread))
    this.applyWidth()
    $('ai-panel').querySelector<HTMLElement>('.ai-foot')!.hidden = Boolean(thread)
    this.empty.hidden = Boolean(thread) || this.threads.length > 0
    this.highlights.setThreads(this.visibleThreads(), this.active)
    if (thread) this.renderChat(thread)
    else this.renderList()
  }

  private renderList(): void {
    this.chatView = null
    this.list.className = 'list'
    // In reading order: by page, then top to bottom.
    const sorted = [...this.threads].sort(
      (a, b) => a.anchor.page - b.anchor.page || (a.anchor.rects[0]?.y ?? 0) - (b.anchor.rects[0]?.y ?? 0)
    )
    this.list.replaceChildren(
      ...sorted.map((thread) => {
        const item = document.createElement('button')
        item.className = 'thread-item' + (thread.id === this.active ? ' active' : '')
        item.dataset.id = thread.id
        const page = document.createElement('span')
        page.className = 'thread-page'
        page.textContent = `p. ${thread.anchor.page}`
        const quote = document.createElement('span')
        quote.className = 'thread-quote'
        quote.textContent = thread.anchor.text
        const meta = document.createElement('span')
        meta.className = 'thread-meta'
        const n = thread.messages.filter((m) => m.role === 'user').length
        meta.textContent = this.isStreaming(thread) ? 'Answering…' : n ? `${n} question${n === 1 ? '' : 's'}` : 'No questions yet'
        item.append(page, quote, meta)
        item.addEventListener('click', () => {
          this.openChat(thread.id)
          this.jumpTo(thread)
        })
        return item
      })
    )
  }

  private renderChat(thread: Thread): void {
    if (this.chatView?.threadId !== thread.id) this.buildChat(thread)
    const view = this.chatView!

    // Messages: rebuild (cheap) and keep the newest in view when something was added.
    const box = view.messages
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60
    box.replaceChildren(...thread.messages.map((m) => this.renderMessage(thread, m)))
    if (!thread.messages.length) {
      const hint = document.createElement('p')
      hint.className = 'chat-hint'
      hint.textContent = 'Pick a quick action or type a question below.'
      box.append(hint)
    }
    if (nearBottom || thread.messages.length !== view.count) box.scrollTop = box.scrollHeight
    view.count = thread.messages.length

    // Composer state: while an answer streams, Send becomes Stop.
    const streaming = this.isStreaming(thread)
    for (const b of view.quick) b.disabled = streaming
    view.action.textContent = streaming ? 'Stop' : 'Send'
    view.input.placeholder = thread.messages.length ? 'Ask a follow-up…' : 'Ask about this passage…'
  }

  private buildChat(thread: Thread): void {
    this.list.className = 'chat'

    // Header: back to the list, the passage (click to jump to it), delete.
    const head = document.createElement('div')
    head.className = 'chat-head'
    const back = document.createElement('button')
    back.className = 'tool'
    back.append(icon('back'))
    back.title = 'All threads'
    back.setAttribute('aria-label', 'All threads')
    back.addEventListener('click', () => this.showList())
    const passage = document.createElement('button')
    passage.className = 'chat-passage'
    passage.title = 'Show in the book'
    const page = document.createElement('span')
    page.className = 'thread-page'
    page.textContent = `p. ${thread.anchor.page}`
    const quote = document.createElement('span')
    quote.className = 'thread-quote'
    quote.textContent = thread.anchor.text
    passage.append(page, quote)
    passage.addEventListener('click', () => this.jumpTo(thread))
    const del = document.createElement('button')
    del.className = 'tool'
    del.append(icon('trash'))
    del.title = 'Delete this thread'
    del.setAttribute('aria-label', 'Delete this thread')
    del.addEventListener('click', () => this.deleteThread(thread))
    head.append(back, passage, del)

    const messages = document.createElement('div')
    messages.className = 'chat-messages'

    // Composer, pinned at the bottom.
    const composer = document.createElement('div')
    composer.className = 'composer'
    const quickRow = document.createElement('div')
    quickRow.className = 'quick'
    const quick = (Object.entries(ACTIONS) as [QuickAction, { label: string; prompt: string }][]).map(([key, a]) => {
      const b = document.createElement('button')
      b.textContent = a.label
      b.addEventListener('click', () => void this.send(thread, a.prompt, key))
      quickRow.append(b)
      return b
    })
    const input = document.createElement('textarea')
    input.rows = 2
    input.value = this.drafts.get(thread.id) ?? ''
    input.addEventListener('input', () => this.drafts.set(thread.id, input.value))
    const submit = (): void => {
      if (this.isStreaming(thread)) return
      const text = input.value
      if (!text.trim()) return
      input.value = ''
      void this.send(thread, text)
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        submit()
      } else if (e.key === 'Escape') {
        input.blur()
      }
    })
    const row = document.createElement('div')
    row.className = 'composer-row'
    const hint = document.createElement('span')
    hint.className = 'composer-hint'
    hint.textContent = 'Enter to send · Shift+Enter for a new line'
    const action = document.createElement('button')
    action.className = 'primary'
    action.addEventListener('click', () => (this.isStreaming(thread) ? this.stop(thread) : submit()))
    row.append(hint, action)
    composer.append(quickRow, input, row)

    this.list.replaceChildren(head, messages, composer)
    this.chatView = { threadId: thread.id, messages, input, quick, action, count: -1 }
  }

  private jumpTo(thread: Thread): void {
    // Wait a frame: opening chat mode resizes the book first.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const y = this.highlights.topOf(thread)
        if (y !== null) this.scrollToContentY(y)
      })
    )
  }

  private renderMessage(thread: Thread, m: ChatMessage): HTMLElement {
    const el = document.createElement('div')
    el.className = `msg ${m.role}`
    if (m.role === 'user') {
      if (m.action && m.action in ACTIONS) {
        const chip = document.createElement('span')
        chip.className = 'chip'
        chip.textContent = ACTIONS[m.action as QuickAction].label
        el.append(chip)
      } else {
        el.textContent = m.text
      }
      return el
    }
    this.fillAnswer(el, thread, m)
    messageElements.set(m, el)
    return el
  }

  private fillAnswer(el: HTMLElement, thread: Thread, m: ChatMessage): void {
    const streaming = [...this.streams.values()].some((s) => s.message === m)
    el.replaceChildren()
    if (m.text) el.append(renderMarkdown(m.text))
    if (streaming && !m.text) {
      const thinking = document.createElement('span')
      thinking.className = 'thinking'
      thinking.textContent = 'Thinking'
      el.append(thinking)
    }
    el.classList.toggle('streaming', streaming)
    if (m.error) {
      const err = document.createElement('div')
      err.className = 'msg-error'
      err.textContent = m.error
      const isLast = thread.messages[thread.messages.length - 1] === m
      if (isLast && !streaming) {
        const retry = document.createElement('button')
        retry.textContent = 'Try again'
        retry.addEventListener('click', () => this.retry(thread))
        err.append(' ', retry)
      }
      el.append(err)
    }
  }

  /** Streaming: redraw just the message being written, at most once per frame. */
  private queueMessageRender(m: ChatMessage): void {
    if (this.renderQueued.has(m)) return
    this.renderQueued.add(m)
    requestAnimationFrame(() => {
      this.renderQueued.delete(m)
      const el = messageElements.get(m)
      const target = [...this.streams.values()].find((s) => s.message === m)
      if (!el || !el.isConnected || !target) return
      const box = this.chatView?.messages
      const atBottom = box ? box.scrollHeight - box.scrollTop - box.clientHeight < 60 : false
      this.fillAnswer(el, target.thread, m)
      if (box && atBottom) box.scrollTop = box.scrollHeight // follow the text as it arrives
    })
  }

  private focusComposer(): void {
    requestAnimationFrame(() => this.chatView?.input.focus())
  }

  // --- Resizing ----------------------------------------------------------------------
  // Drag the panel's left edge. The list and the chat remember their own width;
  // double-click the edge to go back to the default. The book keeps at least 360px.

  private widthKey(): string {
    return this.chat ? 'readbuddy.aiWidth.chat' : 'readbuddy.aiWidth.list'
  }

  private clampWidth(w: number): number {
    const min = this.chat ? 320 : 220
    return Math.round(Math.max(min, Math.min(w, window.innerWidth - 360)))
  }

  /** Use the saved width for the current mode, or the CSS default. */
  private applyWidth(): void {
    let saved = 0
    try {
      saved = Number(localStorage.getItem(this.widthKey())) || 0
    } catch {
      // storage unavailable: defaults are fine
    }
    if (saved) document.body.style.setProperty('--ai-w', `${this.clampWidth(saved)}px`)
    else document.body.style.removeProperty('--ai-w')
  }

  private setUpResize(): void {
    const handle = document.createElement('div')
    handle.className = 'ai-resize'
    handle.title = 'Drag to resize · double-click to reset'
    this.panel.append(handle)

    let dragging = false
    handle.addEventListener('pointerdown', (e) => {
      dragging = true
      handle.setPointerCapture(e.pointerId)
      document.body.classList.add('resizing-panel')
      e.preventDefault()
    })
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return
      // The panel sits at the right edge, so its width is the distance to it.
      const width = this.clampWidth(window.innerWidth - e.clientX)
      document.body.style.setProperty('--ai-w', `${width}px`)
    })
    const stop = (): void => {
      if (!dragging) return
      dragging = false
      document.body.classList.remove('resizing-panel')
      const width = parseFloat(document.body.style.getPropertyValue('--ai-w'))
      try {
        if (width) localStorage.setItem(this.widthKey(), String(width))
      } catch {
        // not remembered; fine
      }
    }
    handle.addEventListener('pointerup', stop)
    handle.addEventListener('pointercancel', stop)
    handle.addEventListener('dblclick', () => {
      try {
        localStorage.removeItem(this.widthKey())
      } catch {
        // ignore
      }
      this.applyWidth()
    })
    // A smaller window may no longer fit the saved width.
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
    const close = (): void => {
      this.afterKey = null
      this.dialog.close()
    }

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
    $('key-cancel').addEventListener('click', close)
    $('key-remove').addEventListener('click', async () => {
      await window.readbuddy.ai.clearKey()
      status.classList.remove('error')
      status.textContent = 'Key removed.'
      $('key-remove').hidden = true
    })
    this.dialog.addEventListener('cancel', () => (this.afterKey = null)) // Esc
  }
}

/** The element showing each answer, for streaming updates. */
const messageElements = new WeakMap<ChatMessage, HTMLElement>()
