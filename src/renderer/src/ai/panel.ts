// The AI side panel: threads about passages, one per highlight, like comments in
// a shared document. The answer streams in token by token from the backend.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { AiEvent, Anchor, BookThreads, ChatMessage, Thread } from '../../../shared/api'
import { BookText } from './bookText'
import type { HighlightLayer } from './highlights'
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
  private active: string | null = null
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
    $('ai-close').addEventListener('click', () => this.setOpen(false))
    $('ai-settings').addEventListener('click', () => this.openKeyDialog())
    this.setUpKeyDialog()
  }

  // --- Book & visibility -------------------------------------------------------------

  async setBook(doc: PDFDocumentProxy, bookId: string, title: string): Promise<void> {
    this.bookId = bookId
    this.title = title
    this.text = new BookText(doc)
    this.active = null
    this.drafts.clear()
    const saved = await window.readbuddy.threads.load(bookId)
    this.threads = saved?.threads ?? []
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
    this.panel.hidden = !open
    this.onOpenChange(open)
  }

  // --- Asking ------------------------------------------------------------------------

  /** Start (or reopen) a thread about a passage. With an action, ask right away. */
  askAbout(anchor: Anchor, action: QuickAction | null): void {
    let thread = this.threads.find((t) => t.anchor.page === anchor.page && t.anchor.text === anchor.text)
    if (!thread) {
      thread = { id: crypto.randomUUID(), anchor, messages: [], createdAt: Date.now() }
      this.threads.push(thread)
      this.save()
    }
    this.active = thread.id
    this.setOpen(true)
    this.render()
    if (action) void this.send(thread, ACTIONS[action].prompt, action)
    else this.focusComposer(thread.id)
  }

  /** Open a thread (e.g. after clicking its highlight). */
  showThread(id: string): void {
    this.active = id
    this.setOpen(true)
    this.render()
    this.list.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }

  private async send(thread: Thread, text: string, action?: QuickAction): Promise<void> {
    if (!text.trim() || this.isStreaming(thread)) return
    if (!(await window.readbuddy.ai.hasKey())) {
      this.afterKey = () => void this.send(thread, text, action)
      this.openKeyDialog()
      return
    }
    if (!this.text) return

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
    if (!confirm('Delete this thread and its highlight?')) return
    this.stop(thread)
    this.threads = this.threads.filter((t) => t !== thread)
    if (this.active === thread.id) this.active = null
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

  private render(): void {
    // In reading order: by page, then top to bottom.
    const sorted = [...this.threads].sort(
      (a, b) => a.anchor.page - b.anchor.page || (a.anchor.rects[0]?.y ?? 0) - (b.anchor.rects[0]?.y ?? 0)
    )
    this.list.replaceChildren(...sorted.map((t) => this.renderThread(t)))
    this.empty.hidden = this.threads.length > 0
    this.highlights.setThreads(this.threads, this.active)
  }

  private renderThread(thread: Thread): HTMLElement {
    const active = thread.id === this.active
    const card = document.createElement('article')
    card.className = 'thread' + (active ? ' active' : '')
    card.dataset.id = thread.id

    // The passage: click to open the thread and jump to it in the book.
    const passage = document.createElement('button')
    passage.className = 'thread-passage'
    passage.title = 'Show in the book'
    const page = document.createElement('span')
    page.className = 'thread-page'
    page.textContent = `p. ${thread.anchor.page}`
    const quote = document.createElement('span')
    quote.className = 'thread-quote'
    quote.textContent = `“${thread.anchor.text}”`
    passage.append(page, quote)
    passage.addEventListener('click', () => {
      this.active = thread.id
      this.render()
      const y = this.highlights.topOf(thread)
      if (y !== null) this.scrollToContentY(y)
    })
    card.append(passage)

    if (!active) {
      if (thread.messages.length) {
        const count = document.createElement('span')
        count.className = 'thread-count'
        const n = Math.ceil(thread.messages.length / 2)
        count.textContent = `${n} question${n === 1 ? '' : 's'}`
        card.append(count)
      }
      return card
    }

    const messages = document.createElement('div')
    messages.className = 'messages'
    for (const m of thread.messages) messages.append(this.renderMessage(thread, m))
    card.append(messages)
    card.append(this.renderComposer(thread))
    return card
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
      const box = this.list
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40
      this.fillAnswer(el, target.thread, m)
      if (atBottom) box.scrollTop = box.scrollHeight // follow the text as it arrives
    })
  }

  private renderComposer(thread: Thread): HTMLElement {
    const streaming = this.isStreaming(thread)
    const composer = document.createElement('div')
    composer.className = 'composer'

    const quick = document.createElement('div')
    quick.className = 'quick'
    for (const [key, { label }] of Object.entries(ACTIONS)) {
      const b = document.createElement('button')
      b.textContent = label
      b.disabled = streaming
      b.addEventListener('click', () => void this.send(thread, ACTIONS[key as QuickAction].prompt, key as QuickAction))
      quick.append(b)
    }

    const input = document.createElement('textarea')
    input.rows = 2
    input.placeholder = thread.messages.length ? 'Ask a follow-up…' : 'Ask about this passage…'
    input.value = this.drafts.get(thread.id) ?? ''
    input.addEventListener('input', () => this.drafts.set(thread.id, input.value))
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        void this.send(thread, input.value)
      } else if (e.key === 'Escape') {
        input.blur()
      }
    })

    const row = document.createElement('div')
    row.className = 'composer-row'
    const del = document.createElement('button')
    del.className = 'link-button danger'
    del.textContent = 'Delete thread'
    del.addEventListener('click', () => this.deleteThread(thread))
    const spacer = document.createElement('span')
    spacer.className = 'spacer'
    const action = document.createElement('button')
    action.className = 'primary'
    if (streaming) {
      action.textContent = 'Stop'
      action.addEventListener('click', () => this.stop(thread))
    } else {
      action.textContent = 'Send'
      action.addEventListener('click', () => void this.send(thread, input.value))
    }
    row.append(del, spacer, action)

    composer.append(quick, input, row)
    return composer
  }

  private focusComposer(threadId: string): void {
    requestAnimationFrame(() => {
      this.list.querySelector<HTMLTextAreaElement>(`[data-id="${threadId}"] textarea`)?.focus()
    })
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
