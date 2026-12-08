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
// The parts: chatList.ts draws the conversation (turnView.ts each turn), nextPlace.ts
// decides what the next question is about, contextPill.ts shows it above the input,
// chatStatus.ts the status line and screen-reader messages, keySetup.ts the key setup
// and dialog, conversation.ts and places.ts the rules over turns and places.
// This file holds the conversation's state, sending, and the backend's events.

import type { AiEvent, Anchor, Turn } from '../../../shared/api'
import type { BookView } from '../bookView'
import { $ } from '../dom'
import type { NotesPanel } from '../notes/notes'
import type { SidePanel } from '../panel'
import type { BookText } from './bookText'
import { ChatList } from './chatList'
import { ChatStatus } from './chatStatus'
import { Composer } from './composer'
import { finishTurn, lastExchange, newTurns, rootOf, turnsOf, updateInWindow } from './conversation'
import type { HighlightLayer } from './highlights'
import { KeySetup } from './keySetup'
import { NextPlace } from './nextPlace'
import { goToPlace, pagesToOffer, passageMarks, samePlace } from './places'

/** What the chat uses of the book view: pages on screen, jumping to a place, scrolling. */
type ChatBook = Pick<BookView, 'visiblePages' | 'scrollToContentY' | 'goToPage' | 'onScroll'>

/** What the chat uses of the Notes tab: show a note; reload after Claude changed notes
 *  (or one of its changes was undone). */
type ChatNotes = Pick<NotesPanel, 'show' | 'refresh'>

export class AiChat {
  private bookId = ''
  private title = ''
  private text: BookText | null = null
  /** Every turn of the book: the main conversation and all threads. */
  private turns: Turn[] = []
  /** The open side thread (the id of the main question it hangs off), or null for the main conversation. */
  private thread: number | null = null
  private readonly next = new NextPlace()
  /** The answer being streamed, if any (one at a time). */
  private streaming: { requestId: string; turn: Turn } | null = null
  /** A question is being prepared (page text, storing it): blocks a second send. */
  private sending = false
  /** The question whose highlight is marked active in the book. */
  private active: number | null = null
  private readonly status = new ChatStatus()
  private readonly composer = new Composer({
    send: (question) => void this.send(question),
    stop: () => this.stop(),
    back: () => this.closeThread()
  })
  private readonly keys = new KeySetup(
    () => this.composer.focus(),
    (message) => this.status.announce(message)
  )
  private readonly list = new ChatList({
    showNote: (id) => this.notes.show(id),
    showPlace: (turn) => this.showPlace(turn),
    undo: (turn, index, card) => void this.undoChange(turn, index, card),
    retry: () => void this.retry(),
    openThread: (rootId) => this.openThread(rootId)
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
    this.next.clear()
    this.active = null
    this.thread = null
    // An answer still streaming for the previous book keeps going in the
    // background (it's saved there); this book's chat isn't blocked by it.
    this.streaming = null
    this.composer.showStreaming(false)
    this.list.clear()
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
    this.list.scrollToEnd()
  }

  /** Redraw, and scroll to the newest message. */
  private showLatest(): void {
    this.render()
    this.refreshContext()
    this.list.scrollToEnd()
  }

  // --- Threads ----------------------------------------------------------------------

  /** The open thread's question (undefined in the main conversation). */
  private threadRoot(threadId = this.thread): Turn | undefined {
    return rootOf(this.turns, threadId)
  }

  /** Show the side thread on a main-conversation question. */
  openThread(rootId: number): void {
    const root = this.threadRoot(rootId)
    if (!root || root.role !== 'user' || root.threadId !== undefined) return
    this.thread = rootId
    this.side.show('chat')
    this.showLatest()
    this.composer.focus()
  }

  /** Back to the main conversation, at the question the thread was about.
   *  False if no thread is open. */
  closeThread(): boolean {
    const rootId = this.thread
    if (rootId === null) return false
    this.thread = null
    this.render()
    this.refreshContext()
    this.list.reveal(rootId)
    return true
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
      this.next.choose(anchor)
      if (this.thread !== null) {
        this.thread = null
        this.render()
        this.list.scrollToEnd() // where the new question will go
      }
    }
    this.setOpen(true)
    this.composer.focus()
  }

  /** What the next question will be about. */
  private currentAnchor(): Anchor {
    return this.next.current(this.threadRoot()?.anchor, this.book.visiblePages())
  }

  /** Update the "context" line above the input (call when the view changes). */
  refreshContext(): void {
    if (!this.isOpen) return
    const anchor = this.currentAnchor()
    this.composer.showPlace(anchor, {
      inThread: this.thread !== null,
      kept: this.next.kept,
      beyond: this.thread !== null ? this.pagesBeyond(anchor) : [],
      clear: () => {
        this.next.clear()
        this.refreshContext()
        this.composer.focus()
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
    this.list.reveal(id, true)
  }

  /** A question's place chip: go to the passage (and mark its highlight) or the pages. */
  private showPlace(turn: Turn): void {
    const a = turn.anchor!
    if (a.kind === 'selection') {
      this.active = turn.id
      this.render()
    }
    goToPlace(a, (rects) => this.highlights.topOf(rects), this.book)
  }

  // --- Asking -----------------------------------------------------------------------

  private async send(question: string, anchor = this.currentAnchor(), threadId = this.thread): Promise<void> {
    // A thread's questions are always about its own question's place.
    anchor = this.threadRoot(threadId)?.anchor ?? anchor
    if (!question.trim() || this.streaming || this.sending || !this.text) return
    // Claimed before the first await, so a second Enter can't send it twice.
    this.sending = true
    const draft = this.composer.take()
    try {
      await this.ask(question, anchor, threadId)
    } catch (err) {
      this.composer.restore(draft)
      this.status.show(`Couldn't send that: ${err instanceof Error ? err.message : String(err)}`, true)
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
      this.composer.restore(question)
      this.keys.missing()
      this.render()
      this.keys.need(() => void this.send(question, anchor, threadId))
      return
    }
    // In a thread, the question stays about the thread's place, but the reader has
    // often read on since: the pages on screen go along too.
    const viewing = threadId !== null ? this.pagesBeyond(anchor) : []
    const { pages, chapter } = await text.forQuestion(pagesToOffer(anchor, viewing), Math.min(...anchor.pages))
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
    this.next.asked(anchor, threadId !== null)
    this.status.announce('Asking Claude…')
    if (anchor.kind === 'selection') this.active = asked.id
    this.showLatest()
  }

  private stop(): void {
    if (this.streaming) window.readbuddy.ai.cancel(this.streaming.requestId)
  }

  /** Ask the last question of the conversation on screen again (after an error). */
  private async retry(): Promise<void> {
    const exchange = lastExchange(turnsOf(this.turns, this.thread))
    if (!exchange) return
    const [question, answer] = exchange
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
    if (!result.ok) return this.status.show(`Couldn't undo: ${result.error}`, true)
    const changes = [...(turn.noteChanges ?? [])]
    changes[index] = { ...changes[index], undone: true }
    turn.noteChanges = changes
    void this.notes.refresh(bookId)
    this.render()
  }

  // --- Memory -----------------------------------------------------------------------

  /** Move older messages into memory notes now (menu item; normally automatic). */
  compactNow(): void {
    if (!this.bookId) return
    void window.readbuddy.ai.compact(this.bookId, this.title)
  }

  private async onMemory(e: Extract<AiEvent, { type: 'memory' }>): Promise<void> {
    if (e.bookId !== this.bookId) return
    this.status.memory(e)
    if (e.state !== 'done') return
    // Which turns are in memory changed. Update just that flag on the turns we
    // have, so an answer streaming (or being sent) right now isn't replaced.
    const bookId = this.bookId
    const fresh = await window.readbuddy.session.load(bookId)
    if (this.bookId !== bookId) return
    updateInWindow(this.turns, fresh)
    this.render()
  }

  // --- Events from the backend ------------------------------------------------------

  private onEvent(e: AiEvent): void {
    if (e.type === 'memory') return void this.onMemory(e)
    if (e.type === 'steps') return this.onSteps(e)
    if (!this.streaming || e.requestId !== this.streaming.requestId) return
    if (e.type === 'delta') {
      this.streaming.turn.text += e.text
      return this.list.queueStreamFrame()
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
    if (this.streaming?.turn === turn) this.list.queueStreamFrame()
    else this.render()
  }

  /** The answer ended: done, stopped, or failed. */
  private finish(turn: Turn, e: Extract<AiEvent, { type: 'done' | 'error' }>): void {
    this.streaming = null
    finishTurn(turn, e)
    if (e.type === 'error' && e.needsKey) this.keys.need(() => void this.retry(), e.message)
    this.render()
    this.status.announceAnswer(turn, this.list.elementOf(turn.id))
  }

  // --- Rendering --------------------------------------------------------------------

  private render(): void {
    if (this.thread !== null && !this.threadRoot()) this.thread = null // its question was deleted
    this.list.draw({ turns: this.turns, thread: this.thread, streaming: this.streaming?.turn ?? null })
    this.keys.showEmptyState()
    // Questions about a passage get a highlight in the book.
    this.highlights.setMarks('chat', passageMarks(this.turns), this.active)
    this.composer.showStreaming(this.streaming !== null)
  }

  // --- API key ------------------------------------------------------------------------

  openKeyDialog(): void {
    this.keys.openDialog()
  }
}
