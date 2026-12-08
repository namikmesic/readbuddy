// The message list: the conversation on screen, drawn from the book's turns.
//
//   - Main conversation: each turn, and under each answered question a way into its
//     side thread ("Reply in thread" / "3 follow-ups").
//   - A thread: the title bar, its question and answer (.thread-root), a divider, then
//     the follow-ups. A follow-up about the thread's own place doesn't repeat it.
//   - Older messages moved into memory stay readable, below a divider that says so.
// While an answer streams, only that answer is redrawn, at most once per frame.
// turnView.ts draws each turn; conversation.ts says which turns belong where.

import type { Turn } from '../../../shared/api'
import { $ } from '../dom'
import { icon } from '../icons'
import { followUps, rootAnswer, rootOf, turnsOf } from './conversation'
import { TurnView, type TurnActions } from './turnView'

interface ChatListActions extends TurnActions {
  /** Show the side thread on a main-conversation question. */
  openThread(rootId: number): void
}

/** What a draw shows: every turn of the book, the open thread (null: main), the answer streaming. */
interface Shown {
  turns: Turn[]
  thread: number | null
  streaming: Turn | null
}

function divider(text: string): HTMLElement {
  const d = document.createElement('div')
  d.className = 'memory-divider'
  d.textContent = text
  return d
}

export class ChatList {
  private readonly list = $<HTMLDivElement>('chat-messages')
  private readonly empty = $<HTMLElement>('ai-empty')
  private readonly threadBar = $<HTMLElement>('thread-bar')
  private readonly view: TurnView
  private shown: Shown = { turns: [], thread: null, streaming: null }
  private frameQueued = false

  constructor(private readonly actions: ChatListActions) {
    this.view = new TurnView(actions)
  }

  /** Another book: nothing shown, no cached Markdown. */
  clear(): void {
    this.shown = { turns: [], thread: null, streaming: null }
    this.view.clear()
  }

  draw(shown: Shown): void {
    this.shown = shown
    const root = rootOf(shown.turns, shown.thread)
    const conversation = turnsOf(shown.turns, shown.thread)
    const showList = conversation.length > 0 || root !== undefined
    this.empty.hidden = showList
    this.list.hidden = !showList
    this.threadBar.hidden = !root
    const head = root ? this.threadHead(root, conversation.length > 0) : []
    this.list.replaceChildren(...head, ...this.items(conversation, root))
  }

  /** Streaming: redraw just the answer being written, at most once per frame. */
  queueStreamFrame(): void {
    if (this.frameQueued) return
    this.frameQueued = true
    requestAnimationFrame(() => {
      this.frameQueued = false
      const turn = this.shown.streaming
      const el = turn && this.elementOf(turn.id)
      if (!turn || !el) return
      const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 60
      this.view.fillAnswer(el, turn, this.answerState(turn))
      if (atBottom) this.scrollToEnd() // follow the text as it arrives
    })
  }

  elementOf(turnId: number): HTMLElement | null {
    return this.list.querySelector<HTMLElement>(`[data-turn="${turnId}"]`)
  }

  scrollToEnd(): void {
    this.list.scrollTop = this.list.scrollHeight
  }

  /** Bring a turn into view; `flash` it to show which one (after a highlight click). */
  reveal(turnId: number, flash = false): void {
    const el = this.elementOf(turnId)
    el?.scrollIntoView({ block: 'center', behavior: flash ? 'smooth' : 'auto' })
    if (!flash) return
    el?.classList.add('flash')
    setTimeout(() => el?.classList.remove('flash'), 1200)
  }

  /** A thread's top: the title bar, its question and answer, then a divider. */
  private threadHead(root: Turn, hasFollowUps: boolean): HTMLElement[] {
    const title = $('thread-title')
    const b = document.createElement('b')
    b.textContent = 'Thread'
    title.replaceChildren(b, ` · ${root.text}`)
    title.title = root.text
    const answer = rootAnswer(this.shown.turns, root)
    const items = (answer ? [root, answer] : [root]).map((t) => this.turnEl(t, false))
    for (const el of items) el.classList.add('thread-root')
    return [...items, divider(hasFollowUps ? 'Follow-ups' : 'Ask a follow-up below. It stays in this thread.')]
  }

  private items(conversation: Turn[], root: Turn | undefined): HTMLElement[] {
    const items: HTMLElement[] = []
    const firstLive = conversation.findIndex((t) => t.inWindow)
    const rootPlace = JSON.stringify(root?.anchor)
    conversation.forEach((t, i) => {
      if (i === firstLive && i > 0) items.push(divider('Older messages are in memory. Claude recalls them as notes when you come back to those pages.'))
      const el = this.turnEl(t, root !== undefined && JSON.stringify(t.anchor) === rootPlace)
      el.classList.toggle('compacted', !t.inWindow)
      items.push(el)
      const question = conversation[i - 1]
      if (!root && question?.role === 'user' && this.answered(t)) items.push(this.threadLink(question))
    })
    return items
  }

  /** A finished answer with text (it can have a thread). */
  private answered(t: Turn): boolean {
    return t.role === 'assistant' && t.text.trim() !== '' && this.shown.streaming !== t
  }

  private turnEl(turn: Turn, hidePlace: boolean): HTMLElement {
    if (turn.role === 'user') return this.view.question(turn, hidePlace)
    return this.view.answer(turn, this.answerState(turn))
  }

  private answerState(turn: Turn): { streaming: boolean; canRetry: boolean } {
    // Only an error offers "Try again", and only on the last answer of the conversation on screen.
    const last = turnsOf(this.shown.turns, this.shown.thread).at(-1)
    return { streaming: this.shown.streaming === turn, canRetry: turn.error !== undefined && last === turn }
  }

  /** "Reply in thread", or "3 follow-ups" once the thread has some. */
  private threadLink(question: Turn): HTMLElement {
    const replies = followUps(this.shown.turns, question.id)
    const link = document.createElement('button')
    link.className = 'thread-link'
    link.classList.toggle('has-replies', replies > 0)
    link.append(icon('reply'), replies ? `${replies} follow-up${replies === 1 ? '' : 's'}` : 'Reply in thread')
    link.title = 'Follow up on this answer in a side thread (keeps the main conversation tidy)'
    link.addEventListener('click', () => this.actions.openThread(question.id))
    return link
  }
}
