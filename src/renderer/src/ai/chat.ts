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
// A thread only digs into its own question's place: choosing another passage (Ask,
// A, a note's ✨) goes back to the main conversation with it, so a new topic can't
// get buried in a thread you forgot you were in.
//
// Before the first question: with no API key, the empty panel is the setup (paste the
// key right there; a question typed meanwhile is kept and sent once it works). With a
// key, it offers a few starter questions about what's on screen, so the first move is
// one click. The key dialog stays for changing the key and for errors.
//
// After an answer about a passage, the next question stays on that passage ("Still on
// ¶ p. 12") while it's on screen, so a quick follow-up doesn't need a thread. Scrolling
// it out of view, choosing another passage or the × drops it.
//
// Screen readers: the list is role="log" with its own live updates off (it's redrawn
// while streaming); a finished answer is read out once through #sr-status.
//
// Tool steps: when the reader asks, Claude can search, add, change or delete their
// notes (tools in src/main/noteTools.ts). Every call shows up in the answer, where it
// happened: searches, no-ops and errors as a quiet one-line row (click for details),
// changes as a card with Undo. A call shows as "running" as soon as Claude starts
// writing it. The Notes tab is told to reload (ChatNotes.refresh).

import type { AiEvent, Anchor, NoteChange, ToolStep, Turn } from '../../../shared/api'
import { icon } from '../icons'
import type { SidePanel } from '../panel'
import type { BookText } from './bookText'
import type { HighlightLayer } from './highlights'
import { renderMarkdown } from './markdown'
import { $ } from '../dom'


/** Same passage (or same pages), ignoring how the anchor object was built. */
const samePlace = (a: Anchor, b: Anchor | undefined): boolean =>
  b !== undefined &&
  a.kind === b.kind &&
  [...a.pages].sort().join() === [...b.pages].sort().join() &&
  (a.kind === 'view' || a.text === b.text)

const pageLabel = (pages: number[]): string => {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  if (sorted.length === 1) return `p. ${sorted[0]}`
  const contiguous = sorted.every((p, i) => i === 0 || p === sorted[i - 1] + 1)
  return contiguous ? `pp. ${sorted[0]}–${sorted[sorted.length - 1]}` : `pp. ${sorted.join(', ')}`
}

/** What the chat needs from the book view. */
interface ChatBook {
  /** Pages currently on screen. */
  visiblePages(): number[]
  /** Scroll the book so a content-coordinate y is in view. */
  scrollToContentY(y: number): void
  /** Show a page (for questions asked about the view). */
  goToPage(page: number): void
  /** The book scrolled (at most once per frame). */
  onScroll(listener: () => void): void
}

/** What the chat needs from the Notes tab. */
interface ChatNotes {
  /** Show one of the reader's notes. */
  show(id: number): void
  /** Claude changed the book's notes (or one of its changes was undone): reload them. */
  refresh(bookId: string): Promise<void>
}

export class AiChat {
  private readonly list = $<HTMLDivElement>('chat-messages')
  private readonly empty = $<HTMLElement>('ai-empty')
  private readonly input = $<HTMLTextAreaElement>('chat-input')
  private readonly sendButton = $<HTMLButtonElement>('chat-send')
  private readonly pill = $<HTMLElement>('context-pill')
  private readonly dialog = $<HTMLDialogElement>('key-dialog')
  private readonly threadBar = $<HTMLElement>('thread-bar')
  private readonly setup = $<HTMLElement>('ai-setup')
  private readonly start = $<HTMLElement>('ai-start')
  private readonly setupKey = $<HTMLInputElement>('setup-key')
  private readonly setupStatus = $<HTMLElement>('setup-status')

  private bookId = ''
  private title = ''
  private text: BookText | null = null
  /** Every turn of the book: the main conversation and all threads. */
  private turns: Turn[] = []
  /** The open side thread (the id of the main question it hangs off), or null for the main conversation. */
  private thread: number | null = null
  /** A passage chosen for the next question (selection, popover or A). */
  private pending: Anchor | null = null
  /** `pending` is the passage just asked about, kept for a follow-up: dropped once it's off screen. */
  private pendingKept = false
  /** Is an API key set? null until the backend has answered. Decides setup vs starters. */
  private hasKey: boolean | null = null
  /** The answer being streamed, if any (one at a time). */
  private streaming: { requestId: string; turn: Turn } | null = null
  /** A question is being prepared (page text, storing it): blocks a second send. */
  private sending = false
  /** Rendered answers, so a redraw doesn't re-parse every Markdown answer. */
  private rendered = new Map<string, { text: string; html: DocumentFragment }>()
  /** Tool step rows the reader expanded ("turnId:index"), kept open across redraws. */
  private openSteps = new Set<string>()
  private renderQueued = false
  private active: number | null = null
  private afterKey: (() => void) | null = null

  constructor(
    private readonly highlights: HighlightLayer,
    private readonly book: ChatBook,
    private readonly notes: ChatNotes,
    private readonly side: SidePanel
  ) {
    window.readbuddy.ai.onEvent((e) => this.onEvent(e))
    // The "Viewing pp. …" line follows scrolling.
    book.onScroll(() => this.refreshContext())
    $('ai-toggle').addEventListener('click', () => this.setOpen(!this.isOpen))
    // Switching to this tab: the context line may be stale (the view moved meanwhile).
    side.onChange((open, tab) => {
      if (open && tab === 'chat') {
        this.refreshContext()
        void this.refreshKey()
      }
    })
    this.setUpComposer()
    this.setUpKeyDialog()
    this.setUpEmpty()
    $('thread-back').addEventListener('click', () => this.closeThread())
    void this.refreshKey()
  }

  /** Ask the backend whether a key is set (it never sends the key itself). */
  private async refreshKey(): Promise<void> {
    this.hasKey = await window.readbuddy.ai.hasKey()
    this.renderEmpty()
  }

  // --- Book & visibility ------------------------------------------------------------

  async setBook(text: BookText, bookId: string, title: string): Promise<void> {
    this.bookId = bookId
    this.title = title
    this.text = text
    this.pending = null
    this.pendingKept = false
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

  /** Is the chat on screen (panel open, on the Ask AI tab)? */
  get isOpen(): boolean {
    return this.side.showing('chat')
  }

  setOpen(open: boolean): void {
    if (open) this.side.show('chat')
    else if (this.isOpen) this.side.hide()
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

  /** Use a passage for the next question, and put the cursor in the input.
   *  In a thread, a different place starts in the main conversation (what you'd
   *  typed stays in the input); the thread's own place stays a follow-up. */
  askAbout(anchor: Anchor): void {
    const root = this.thread !== null ? this.rootOf(this.thread) : undefined
    if (root && samePlace(anchor, root.anchor)) {
      this.setOpen(true)
      this.input.focus()
      return
    }
    this.pending = anchor
    this.pendingKept = false
    if (this.thread !== null) {
      this.thread = null
      this.render()
      this.list.scrollTop = this.list.scrollHeight // where the new question will go
    }
    this.setOpen(true)
    this.refreshContext()
    this.input.focus()
  }

  /** What the next question will be about. In a thread, always the place of the
   *  question the thread follows up on. */
  private currentAnchor(): Anchor {
    const root = this.thread !== null ? this.rootOf(this.thread) : undefined
    if (root?.anchor) return root.anchor
    const pages = this.book.visiblePages()
    // The passage from the last answer only stays while it's still on screen.
    if (this.pending && this.pendingKept && pages.length && !this.pending.pages.some((p) => pages.includes(p))) {
      this.pending = null
      this.pendingKept = false
    }
    if (this.pending) return this.pending
    return { kind: 'view', pages: pages.length ? pages : [1] }
  }

  /** Update the "context" line above the input (call when the view changes). */
  refreshContext(): void {
    if (!this.isOpen) return
    const anchor = this.currentAnchor()
    this.pill.replaceChildren()
    this.pill.classList.toggle('selection', anchor.kind === 'selection')
    const label = document.createElement('span')
    label.className = 'pill-label'
    if (this.thread !== null) {
      // A follow-up: about the same place as the thread's question.
      label.textContent = `Follow-up on ${anchor.kind === 'selection' ? '¶ ' : ''}${pageLabel(anchor.pages)}`
      const quote = document.createElement('span')
      quote.className = 'pill-quote'
      quote.textContent = anchor.kind === 'selection' ? (anchor.text ?? '') : 'Same pages as the question'
      this.pill.append(label, quote)
      // Read on since? Those pages go along with the follow-up; say so.
      const beyond = this.pagesBeyond(anchor)
      if (beyond.length) {
        const also = document.createElement('span')
        also.className = 'pill-also'
        also.textContent = `+ ${pageLabel(beyond)} on screen`
        also.title = 'Claude also gets the text of the pages you’re looking at'
        this.pill.append(also)
      }
      this.input.placeholder = 'Ask a follow-up…'
      return
    }
    if (anchor.kind === 'selection') {
      label.textContent = `${this.pendingKept ? 'Still on ' : ''}¶ ${pageLabel(anchor.pages)}`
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
        this.pendingKept = false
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

  /** Pages on screen that aren't part of `anchor` (in a thread: where the reader read on to). */
  private pagesBeyond(anchor: Anchor): number[] {
    return this.book.visiblePages().filter((p) => !anchor.pages.includes(p))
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
    // A thread's questions are always about its own question's place.
    const root = threadId !== null ? this.rootOf(threadId) : undefined
    if (root?.anchor) anchor = root.anchor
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
      this.hasKey = false
      this.render()
      // The setup sits inside the empty panel, which a conversation hides.
      if (!this.empty.hidden && !this.setup.hidden) {
        // The setup is on screen: no pop-up, point at the key field instead.
        this.setupStatus.className = 'setup-status'
        this.setupStatus.textContent = 'Paste your key first. Your question is kept and goes out once you’re connected.'
        this.setupKey.focus()
      } else {
        this.openKeyDialog()
      }
      return
    }

    // Pages to offer: a selection's page and the one before it (for references
    // like "as above"); for a view, the pages on screen. The backend only sends
    // the ones Claude hasn't seen yet in this conversation.
    // In a thread, the question stays about the thread's place, but the reader has
    // often read on since: the pages on screen go along too.
    const first = Math.min(...anchor.pages)
    const viewing = threadId !== null ? this.pagesBeyond(anchor) : []
    const offer = [...(anchor.kind === 'selection' ? [first - 1, ...anchor.pages] : anchor.pages), ...viewing]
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
      ...(threadId !== null ? { threadId } : {}),
      ...(viewing.length ? { viewing } : {})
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
      ...(started.readerNotes.length ? { readerNotes: started.readerNotes } : {}),
      ...inThread
    })
    const answer: Turn = { id: started.assistantTurnId, role: 'assistant', text: '', createdAt: now, inWindow: true, ...inThread }
    this.turns.push(answer)
    this.streaming = { requestId, turn: answer }
    // A passage stays for the next main-conversation question, while it's on screen.
    this.pending = anchor.kind === 'selection' && threadId === null ? anchor : null
    this.pendingKept = this.pending !== null
    this.announce('Asking Claude…')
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
    if (e.type === 'steps') {
      // Can arrive for another book's answer still running in the background: its
      // notes changed all the same, but only this book's chat shows the steps.
      if (e.notesChanged) void this.notes.refresh(e.bookId)
      if (e.bookId !== this.bookId) return
      const turn = this.turns.find((t) => t.id === e.turnId)
      if (!turn) return
      turn.toolSteps = e.steps
      turn.noteChanges = e.changes
      if (this.streaming?.turn === turn) this.queueStreamRender()
      else this.render()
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
    // A call Claude was still writing when the answer ended never ran.
    if (turn.toolSteps?.some((s) => s.status === 'running')) turn.toolSteps = turn.toolSteps.filter((s) => s.status !== 'running')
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
    this.announceAnswer(turn)
  }

  // --- Screen readers ---------------------------------------------------------------

  /** Say something once through the polite live region. Cleared first, so the same
   *  words twice in a row are still read. */
  private announce(message: string): void {
    const status = $('sr-status')
    status.textContent = ''
    setTimeout(() => (status.textContent = message), 50)
  }

  /** A finished answer, read out as plain text (from the rendered Markdown). */
  private announceAnswer(turn: Turn): void {
    const el = this.list.querySelector<HTMLElement>(`[data-turn="${turn.id}"]`)
    const text = (el?.textContent ?? turn.text).replace(/\s+/g, ' ').trim()
    if (turn.error && !turn.text.trim()) return this.announce(`No answer: ${turn.error}`)
    const MAX = 1200 // long answers: the start, then they can read the rest in the log
    this.announce(`Claude: ${text.length > MAX ? `${text.slice(0, MAX)}… (continues in the conversation)` : text}`)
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
    this.renderEmpty()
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
    this.highlights.setMarks('chat', marks, this.active)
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
      if (turn.readerNotes?.length) {
        // The reader's own notes near this place went along with the question.
        const notes = turn.readerNotes
        const chip = document.createElement('button')
        chip.className = 'notes-chip'
        chip.textContent = `your notes · ${notes.length}`
        chip.title = `Claude was shown ${notes.length === 1 ? 'your note' : `${notes.length} of your notes`} from around here. Click to see ${notes.length === 1 ? 'it' : 'the first'}.`
        chip.addEventListener('click', () => this.notes.show(notes[0]))
        meta.append(chip)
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
        if (y !== null) this.book.scrollToContentY(y)
        else this.book.goToPage(a.pages[0])
      })
    } else {
      chip.textContent = pageLabel(a.pages)
      chip.title = 'Asked while viewing these pages'
      chip.addEventListener('click', () => this.book.goToPage(a.pages[0]))
    }
    return chip
  }

  private fillAnswer(el: HTMLElement, turn: Turn): void {
    const isStreaming = this.streaming?.turn === turn
    el.replaceChildren()
    // The text, with each tool step where it happened (`at` = text length then).
    const steps = turn.toolSteps ?? []
    let pos = 0
    let group: HTMLElement | null = null
    steps.forEach((step, i) => {
      const at = Math.min(Math.max(step.at, pos), turn.text.length)
      if (turn.text.slice(pos, at).trim()) {
        el.append(this.markdown(turn, pos, at))
        group = null
      }
      pos = at
      if (!group) {
        // Steps in a row share one box, so a search and the edit after it read as one action.
        group = document.createElement('div')
        group.className = 'tool-steps'
        el.append(group)
      }
      group.append(this.stepEl(turn, step, i))
    })
    if (turn.text.slice(pos).trim()) el.append(this.markdown(turn, pos, turn.text.length))
    // Answers from before steps were recorded: their change cards at the end.
    if (!steps.length && turn.noteChanges?.length) {
      const changes = document.createElement('div')
      changes.className = 'tool-steps'
      turn.noteChanges.forEach((c, i) => changes.append(this.changeCard(turn, c, i)))
      el.append(changes)
    }
    // "Thinking" while nothing is coming in: before the first word, and after a tool
    // ran (Claude reads the result and decides what's next).
    const last = steps[steps.length - 1]
    const afterTool = last !== undefined && last.status !== 'running' && last.at >= turn.text.length
    if (isStreaming && ((!turn.text && !steps.length) || afterTool)) {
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

  /** One tool call. A change to a note is a card with Undo; anything else (a
   *  search, a change that wasn't needed, an error) a quiet one-line row that
   *  expands to show details. */
  private stepEl(turn: Turn, step: ToolStep, index: number): HTMLElement {
    const change = step.change !== undefined ? turn.noteChanges?.[step.change] : undefined
    if (change) return this.changeCard(turn, change, step.change!)

    const key = `${turn.id}:${index}`
    const row = document.createElement(step.detail ? 'details' : 'div')
    row.className = `tool-step ${step.status}`
    const line = document.createElement(step.detail ? 'summary' : 'div')
    line.className = 'tool-step-line'
    line.append(icon(step.status === 'error' ? 'alert' : step.tool === 'find_notes' ? 'search' : step.tool === 'delete_note' ? 'trash' : 'edit'))
    const label = document.createElement('span')
    label.textContent = step.summary
    line.append(label)
    row.append(line)
    if (step.detail && row instanceof HTMLDetailsElement) {
      const detail = document.createElement('div')
      detail.className = 'tool-step-detail'
      detail.textContent = step.detail // plain text: note text and error messages
      row.append(detail)
      // Redraws (every frame while streaming) rebuild the row: keep it open if it was.
      row.open = this.openSteps.has(key)
      row.addEventListener('toggle', () => {
        if (row.open) this.openSteps.add(key)
        else this.openSteps.delete(key)
      })
    }
    return row
  }

  /** A change Claude made to a note: what it did, where, the text (old struck
   *  through, new below), and Undo. */
  private changeCard(turn: Turn, c: NoteChange, index: number): HTMLElement {
    const card = document.createElement('div')
    card.className = `note-change ${c.action}`
    card.classList.toggle('undone', Boolean(c.undone))

    const head = document.createElement('div')
    head.className = 'note-change-head'
    const onlyTicked = c.action === 'updated' && c.before && c.after && c.before.text === c.after.text && c.before.todo === c.after.todo
    const label =
      c.action === 'added'
        ? c.after?.todo ? 'Added a to-do' : 'Added a note'
        : c.action === 'deleted'
          ? 'Deleted a note'
          : onlyTicked
            ? c.after!.done ? 'Ticked off a to-do' : 'Reopened a to-do'
            : 'Changed a note'
    head.append(icon(c.action === 'deleted' ? 'trash' : c.action === 'added' ? 'note' : 'edit'))
    const what = document.createElement('span')
    what.className = 'note-change-label'
    what.textContent = label
    head.append(what)
    const place = document.createElement('button')
    place.className = 'anchor-chip'
    place.textContent = pageLabel(c.pages)
    place.title = 'Show the note'
    // A deleted note (still deleted) has nothing to show.
    place.disabled = c.action === 'deleted' ? !c.undone : c.action === 'added' && Boolean(c.undone)
    place.addEventListener('click', () => this.notes.show(c.noteId))
    head.append(place)
    const spacer = document.createElement('span')
    spacer.className = 'spacer'
    head.append(spacer)
    if (c.undone) {
      const done = document.createElement('span')
      done.className = 'note-change-undone'
      done.textContent = 'Undone'
      head.append(done)
    } else {
      const undo = document.createElement('button')
      undo.className = 'note-change-undo'
      undo.textContent = 'Undo'
      undo.title = 'Put the note back the way it was'
      undo.addEventListener('click', () => void this.undoChange(turn, index, card))
      head.append(undo)
    }
    card.append(head)

    // The words. Plain text (textContent): they're notes, not Markdown.
    const line = (text: string, cls: string): HTMLElement => {
      const div = document.createElement('div')
      div.className = cls
      div.textContent = text
      return div
    }
    if (c.action === 'deleted' && c.before) card.append(line(c.before.text, 'note-change-old'))
    else if (c.action === 'added' && c.after) card.append(line(c.after.text, 'note-change-new'))
    else if (c.before && c.after) {
      if (c.before.text !== c.after.text) card.append(line(c.before.text, 'note-change-old'), line(c.after.text, 'note-change-new'))
      else card.append(line(c.after.text, 'note-change-same'))
    }
    return card
  }

  private async undoChange(turn: Turn, index: number, card: HTMLElement): Promise<void> {
    const bookId = this.bookId
    card.classList.add('busy')
    const result = await window.readbuddy.ai.undoNoteChange(bookId, turn.id, index)
    card.classList.remove('busy')
    if (this.bookId !== bookId) return
    if (!result.ok) {
      this.showStatus(`Couldn't undo: ${result.error}`, true)
      return
    }
    const changes = [...(turn.noteChanges ?? [])]
    changes[index] = { ...changes[index], undone: true }
    turn.noteChanges = changes
    void this.notes.refresh(bookId)
    this.render()
  }

  /** Part of an answer's Markdown (between tool steps) as HTML, parsed once per
   *  version of that part. A part is wrapped, so the steps can sit between parts. */
  private markdown(turn: Turn, start: number, end: number): HTMLElement {
    const key = `${turn.id}:${start}`
    const text = turn.text.slice(start, end)
    let cached = this.rendered.get(key)
    if (cached?.text !== text) {
      cached = { text, html: renderMarkdown(text) }
      this.rendered.set(key, cached)
    }
    const part = document.createElement('div')
    part.className = 'answer-part'
    part.append(cached.html.cloneNode(true))
    return part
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

  // --- Empty panel: setup or starters -------------------------------------------------

  /** Which empty state shows: setup without a key, starters with one, nothing until we know. */
  private renderEmpty(): void {
    this.setup.hidden = this.hasKey !== false
    this.start.hidden = this.hasKey !== true
  }

  private setUpEmpty(): void {
    // Starters: one click sends the question about what's on screen (or the chosen passage).
    for (const b of this.start.querySelectorAll<HTMLButtonElement>('[data-starter]')) {
      b.addEventListener('click', () => void this.send(b.textContent ?? ''))
    }
    const connect = $<HTMLButtonElement>('setup-connect')
    const status = this.setupStatus
    const run = async (): Promise<void> => {
      const key = this.setupKey.value.trim()
      if (!key) {
        status.className = 'setup-status error'
        status.textContent = 'Paste the key first.'
        this.setupKey.focus()
        return
      }
      connect.disabled = true
      status.className = 'setup-status'
      status.textContent = 'Checking the key with Anthropic…'
      const result = await window.readbuddy.ai.setKey(key)
      connect.disabled = false
      if (!result.ok) {
        status.className = 'setup-status error'
        status.textContent = result.error
        return
      }
      this.setupKey.value = ''
      status.className = 'setup-status ok'
      status.textContent = 'Works. Saved.'
      this.hasKey = true
      this.renderEmpty()
      this.announce('Connected. You can ask now.')
      const next = this.afterKey
      this.afterKey = null
      if (next) next()
      else this.input.focus()
    }
    connect.addEventListener('click', () => void run())
    this.setupKey.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void run()
      }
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
      this.hasKey = true
      this.renderEmpty()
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
      void this.refreshKey() // ANTHROPIC_API_KEY may still count as a key
    })
    this.dialog.addEventListener('cancel', () => (this.afterKey = null)) // Esc
  }
}
