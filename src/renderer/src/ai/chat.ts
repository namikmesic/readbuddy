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

//
// The parts: turnView.ts draws each turn, contextPill.ts the line above the input,
// keySetup.ts the key setup and dialog, places.ts the page labels and highlights.
// This file holds the conversation: its state, sending, and the backend's events.

import type { AiEvent, Anchor, AskStarted, Turn } from '../../../shared/api'
import type { BookView } from '../bookView'
import { $ } from '../dom'
import type { NotesPanel } from '../notes/notes'
import type { SidePanel } from '../panel'
import type { BookText } from './bookText'
import { fillPill } from './contextPill'
import type { HighlightLayer } from './highlights'
import { KeySetup } from './keySetup'
import { icon } from '../icons'
import { pagesToOffer, passageMarks, samePlace } from './places'
import { TurnView } from './turnView'

/** What the chat uses of the book view: pages on screen, jumping to a place, scrolling. */
type ChatBook = Pick<BookView, 'visiblePages' | 'scrollToContentY' | 'goToPage' | 'onScroll'>

/** What the chat uses of the Notes tab: show a note; reload after Claude changed notes
 *  (or one of its changes was undone). */
type ChatNotes = Pick<NotesPanel, 'show' | 'refresh'>

/** The question and the (empty, about to stream) answer, as the backend stored them. */
function newTurns(started: AskStarted, question: string, anchor: Anchor, threadId: number | null): [Turn, Turn] {
  const now = Date.now()
  const inThread = threadId !== null ? { threadId } : {}
  return [
    {
      id: started.userTurnId,
      role: 'user',
      text: question,
      anchor,
      createdAt: now,
      inWindow: true,
      ...(started.recalled.length ? { recalled: started.recalled } : {}),
      ...(started.readerNotes.length ? { readerNotes: started.readerNotes } : {}),
      ...inThread
    },
    { id: started.assistantTurnId, role: 'assistant', text: '', createdAt: now, inWindow: true, ...inThread }
  ]
}

/** Why a finished answer shows an error, if it does. */
function answerError(turn: Turn, e: Extract<AiEvent, { type: 'done' | 'error' }>): string | undefined {
  if (e.type === 'error') return e.message
  return e.error ?? (e.refused && !turn.text ? 'Claude declined to answer this one.' : undefined)
}

function divider(text: string): HTMLElement {
  const d = document.createElement('div')
  d.className = 'memory-divider'
  d.textContent = text
  return d
}

export class AiChat {
  private readonly list = $<HTMLDivElement>('chat-messages')
  private readonly empty = $<HTMLElement>('ai-empty')
  private readonly input = $<HTMLTextAreaElement>('chat-input')
  private readonly sendButton = $<HTMLButtonElement>('chat-send')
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
  /** `pending` is the passage just asked about, kept for a follow-up: dropped once it's off screen. */
  private pendingKept = false
  /** The answer being streamed, if any (one at a time). */
  private streaming: { requestId: string; turn: Turn } | null = null
  /** A question is being prepared (page text, storing it): blocks a second send. */
  private sending = false
  private renderQueued = false
  /** The question whose highlight is marked active in the book. */
  private active: number | null = null
  private statusTimer: ReturnType<typeof setTimeout> | undefined
  private readonly keys = new KeySetup(
    () => this.input.focus(),
    (message) => this.announce(message)
  )
  private readonly view = new TurnView({
    showNote: (id) => this.notes.show(id),
    showPlace: (turn) => this.showPlace(turn),
    undo: (turn, index, card) => void this.undoChange(turn, index, card),
    retry: () => void this.retry()
  })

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
      if (!open || tab !== 'chat') return
      this.refreshContext()
      void this.keys.refresh()
    })
    this.setUpComposer()
    // Starters (empty panel, with a key): one click asks about what's on screen (or the chosen passage).
    for (const b of $('ai-start').querySelectorAll<HTMLButtonElement>('[data-starter]')) {
      b.addEventListener('click', () => void this.send(b.textContent ?? ''))
    }
    $('thread-back').addEventListener('click', () => this.closeThread())
    void this.keys.refresh()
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
    this.view.clear()
    this.turns = []
    const turns = await window.readbuddy.session.load(bookId)
    if (this.bookId !== bookId) return // another book was opened meanwhile
    this.turns = turns
    this.showLatest()
  }

  /** Is the chat on screen (panel open, on the Ask AI tab)? */
  get isOpen(): boolean {
    return this.side.showing('chat')
  }

  setOpen(open: boolean): void {
    if (!open) {
      if (this.isOpen) this.side.hide()
      return
    }
    this.side.show('chat')
    this.refreshContext()
    this.list.scrollTop = this.list.scrollHeight
  }

  /** Redraw, and scroll to the newest message. */
  private showLatest(): void {
    this.render()
    this.refreshContext()
    this.list.scrollTop = this.list.scrollHeight
  }

  // --- Threads ----------------------------------------------------------------------

  /** The turns of the conversation on screen: the main one, or the open thread. */
  private conversation(): Turn[] {
    return this.turns.filter((t) => (this.thread === null ? t.threadId === undefined : t.threadId === this.thread))
  }

  /** The open thread's question (undefined in the main conversation). */
  private threadRoot(threadId = this.thread): Turn | undefined {
    return threadId === null ? undefined : this.turns.find((t) => t.id === threadId)
  }

  /** Show the side thread on a main-conversation question. */
  openThread(rootId: number): void {
    const root = this.threadRoot(rootId)
    if (!root || root.role !== 'user' || root.threadId !== undefined) return
    this.thread = rootId
    this.side.show('chat')
    this.showLatest()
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
    if (!samePlace(anchor, this.threadRoot()?.anchor)) {
      this.pending = anchor
      this.pendingKept = false
      if (this.thread !== null) {
        this.thread = null
        this.render()
        this.list.scrollTop = this.list.scrollHeight // where the new question will go
      }
    }
    this.setOpen(true)
    this.input.focus()
  }

  /** What the next question will be about. In a thread, always the place of the
   *  question the thread follows up on. */
  private currentAnchor(): Anchor {
    const rootAnchor = this.threadRoot()?.anchor
    if (rootAnchor) return rootAnchor
    const pages = this.book.visiblePages()
    // The passage from the last answer only stays while it's still on screen.
    const offScreen = pages.length > 0 && !this.pending?.pages.some((p) => pages.includes(p))
    if (this.pendingKept && offScreen) this.dropPending()
    return this.pending ?? { kind: 'view', pages: pages.length ? pages : [1] }
  }

  private dropPending(): void {
    this.pending = null
    this.pendingKept = false
  }

  /** Update the "context" line above the input (call when the view changes). */
  refreshContext(): void {
    if (!this.isOpen) return
    const anchor = this.currentAnchor()
    this.input.placeholder = fillPill($('context-pill'), anchor, {
      inThread: this.thread !== null,
      kept: this.pendingKept,
      beyond: this.thread !== null ? this.pagesBeyond(anchor) : [],
      clear: () => {
        this.dropPending()
        this.refreshContext()
        this.input.focus()
      }
    })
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

  /** A question's place chip: go to the passage (and mark its highlight) or the pages. */
  private showPlace(turn: Turn): void {
    const a = turn.anchor!
    if (a.kind === 'selection') {
      this.active = turn.id
      this.render()
    }
    const y = a.kind === 'selection' && a.rects ? this.highlights.topOf(a.rects) : null
    if (y !== null) this.book.scrollToContentY(y)
    else this.book.goToPage(a.pages[0])
  }

  // --- Asking -----------------------------------------------------------------------

  private async send(question: string, anchor = this.currentAnchor(), threadId = this.thread): Promise<void> {
    // A thread's questions are always about its own question's place.
    anchor = this.threadRoot(threadId)?.anchor ?? anchor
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
      // Keep the question; it goes out once a key works.
      if (!this.input.value) this.input.value = question
      this.keys.missing()
      this.render()
      this.keys.need(() => void this.send(question, anchor, threadId))
      return
    }
    // In a thread, the question stays about the thread's place, but the reader has
    // often read on since: the pages on screen go along too.
    const viewing = threadId !== null ? this.pagesBeyond(anchor) : []
    const [pages, chapter] = await Promise.all([
      Promise.all(pagesToOffer(anchor, viewing).map(async (page) => ({ page, text: await text.pageText(page) }))),
      text.chapter(Math.min(...anchor.pages))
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
    const [asked, answer] = newTurns(started, question, anchor, threadId)
    this.turns.push(asked, answer)
    this.streaming = { requestId, turn: answer }
    // A passage stays for the next main-conversation question, while it's on screen.
    this.pending = anchor.kind === 'selection' && threadId === null ? anchor : null
    this.pendingKept = this.pending !== null
    this.announce('Asking Claude…')
    if (anchor.kind === 'selection') this.active = asked.id
    this.showLatest()
  }

  private stop(): void {
    if (this.streaming) window.readbuddy.ai.cancel(this.streaming.requestId)
  }

  /** Ask the last question of the conversation on screen again (after an error). */
  private async retry(): Promise<void> {
    const [question, answer] = this.conversation().slice(-2)
    if (answer?.role !== 'assistant' || question?.role !== 'user' || !question.anchor) return
    const threadId = this.thread
    await window.readbuddy.session.deleteTurns(this.bookId, [question.id, answer.id])
    this.turns = this.turns.filter((t) => t !== question && t !== answer)
    this.render()
    void this.send(question.text, question.anchor, threadId)
  }

  private async undoChange(turn: Turn, index: number, card: HTMLElement): Promise<void> {
    const bookId = this.bookId
    card.classList.add('busy')
    const result = await window.readbuddy.ai.undoNoteChange(bookId, turn.id, index)
    card.classList.remove('busy')
    if (this.bookId !== bookId) return
    if (!result.ok) return this.showStatus(`Couldn't undo: ${result.error}`, true)
    const changes = [...(turn.noteChanges ?? [])]
    changes[index] = { ...changes[index], undone: true }
    turn.noteChanges = changes
    void this.notes.refresh(bookId)
    this.render()
  }

  // --- Memory and status ------------------------------------------------------------

  /** Move older messages into memory notes now (menu item; normally automatic). */
  compactNow(): void {
    if (!this.bookId) return
    void window.readbuddy.ai.compact(this.bookId, this.title)
  }

  /** The status line above the composer. Hides itself after a few seconds unless `sticky`. */
  private showStatus(message: string, error: boolean, sticky = false): void {
    const status = $('memory-status')
    clearTimeout(this.statusTimer)
    status.hidden = false
    status.classList.toggle('error', error)
    status.textContent = message
    if (!sticky) this.statusTimer = setTimeout(() => (status.hidden = true), 5000)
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

  // --- Events from the backend ------------------------------------------------------

  private onEvent(e: AiEvent): void {
    if (e.type === 'memory') return void this.onMemory(e)
    if (e.type === 'steps') return this.onSteps(e)
    if (!this.streaming || e.requestId !== this.streaming.requestId) return
    if (e.type === 'delta') {
      this.streaming.turn.text += e.text
      return this.queueStreamRender()
    }
    this.finish(this.streaming.turn, e)
  }

  private onSteps(e: Extract<AiEvent, { type: 'steps' }>): void {
    // Can arrive for another book's answer still running in the background: its
    // notes changed all the same, but only this book's chat shows the steps.
    if (e.notesChanged) void this.notes.refresh(e.bookId)
    const turn = e.bookId === this.bookId ? this.turns.find((t) => t.id === e.turnId) : undefined
    if (!turn) return
    turn.toolSteps = e.steps
    turn.noteChanges = e.changes
    if (this.streaming?.turn === turn) this.queueStreamRender()
    else this.render()
  }

  /** The answer ended: done, stopped, or failed. */
  private finish(turn: Turn, e: Extract<AiEvent, { type: 'done' | 'error' }>): void {
    this.streaming = null
    // A call Claude was still writing when the answer ended never ran.
    if (turn.toolSteps?.some((s) => s.status === 'running')) turn.toolSteps = turn.toolSteps.filter((s) => s.status !== 'running')
    const error = answerError(turn, e)
    if (error) turn.error = error
    if (e.type === 'error' && e.needsKey) this.keys.need(() => void this.retry(), e.message)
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

  // --- Rendering --------------------------------------------------------------------

  private render(): void {
    const root = this.threadRoot()
    if (this.thread !== null && !root) this.thread = null // its question was deleted
    const conversation = this.conversation()
    const showList = conversation.length > 0 || root !== undefined
    this.empty.hidden = showList
    this.list.hidden = !showList
    this.keys.showEmptyState()
    this.threadBar.hidden = !root
    const head = root ? this.threadHead(root, conversation.length > 0) : []
    this.list.replaceChildren(...head, ...this.conversationItems(conversation, root))
    // Questions about a passage get a highlight in the book.
    this.highlights.setMarks('chat', passageMarks(this.turns), this.active)
    // While an answer streams, Send becomes Stop.
    this.sendButton.textContent = this.streaming ? 'Stop' : 'Send'
  }

  /** A thread's top: the title bar, its question and answer, then a divider. */
  private threadHead(root: Turn, hasFollowUps: boolean): HTMLElement[] {
    const title = $('thread-title')
    const b = document.createElement('b')
    b.textContent = 'Thread'
    title.replaceChildren(b, ` · ${root.text}`)
    title.title = root.text
    // The root's answer is the next main-conversation turn after it.
    const next = this.turns.slice(this.turns.indexOf(root) + 1).find((t) => t.threadId === undefined)
    const items = (next?.role === 'assistant' ? [root, next] : [root]).map((t) => this.turnEl(t, false))
    for (const el of items) el.classList.add('thread-root')
    return [...items, divider(hasFollowUps ? 'Follow-ups' : 'Ask a follow-up below. It stays in this thread.')]
  }

  private conversationItems(conversation: Turn[], root: Turn | undefined): HTMLElement[] {
    const items: HTMLElement[] = []
    // Older messages moved into memory stay readable, below a divider that says so.
    const firstLive = conversation.findIndex((t) => t.inWindow)
    conversation.forEach((t, i) => {
      if (i === firstLive && i > 0) items.push(divider('Older messages are in memory. Claude recalls them as notes when you come back to those pages.'))
      // In a thread, a follow-up about the thread's own place doesn't repeat it.
      const el = this.turnEl(t, root !== undefined && JSON.stringify(t.anchor) === JSON.stringify(root.anchor))
      el.classList.toggle('compacted', !t.inWindow)
      items.push(el)
      // Main conversation: under each answered question, a way into its thread.
      const question = conversation[i - 1]
      if (!root && question?.role === 'user' && this.answered(t)) items.push(this.threadLink(question))
    })
    return items
  }

  /** A finished answer with text (it can have a thread). */
  private answered(t: Turn): boolean {
    return t.role === 'assistant' && t.text.trim() !== '' && this.streaming?.turn !== t
  }

  private turnEl(turn: Turn, hidePlace: boolean): HTMLElement {
    if (turn.role === 'user') return this.view.question(turn, hidePlace)
    return this.view.answer(turn, this.answerState(turn))
  }

  private answerState(turn: Turn): { streaming: boolean; canRetry: boolean } {
    // Only an error offers "Try again", and only on the last answer of the conversation on screen.
    return { streaming: this.streaming?.turn === turn, canRetry: turn.error !== undefined && this.conversation().at(-1) === turn }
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
      this.view.fillAnswer(el, turn, this.answerState(turn))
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

  // --- API key ------------------------------------------------------------------------

  openKeyDialog(): void {
    this.keys.openDialog()
  }
}
