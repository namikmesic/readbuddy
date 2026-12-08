// What the chat tells the reader outside the conversation itself: the status line above
// the input (memory saves, errors) and, for screen readers, the polite live region
// (#sr-status). The message list's own live updates are off: it's redrawn every frame
// while an answer streams, so a finished answer is read out once from here instead.

import type { AiEvent, Turn } from '../../../shared/api'
import { $ } from '../dom'

/** Long answers are read up to here; the rest can be read in the conversation. */
const READ_OUT_MAX = 1200

export class ChatStatus {
  private readonly line = $('memory-status')
  private readonly live = $('sr-status')
  private timer: ReturnType<typeof setTimeout> | undefined

  /** Show `message` on the status line. Hides itself after a few seconds unless `sticky`. */
  show(message: string, error: boolean, sticky = false): void {
    clearTimeout(this.timer)
    this.line.hidden = false
    this.line.classList.toggle('error', error)
    this.line.textContent = message
    if (!sticky) this.timer = setTimeout(() => (this.line.hidden = true), 5000)
  }

  /** Compaction's progress, as the backend reports it. */
  memory(e: Extract<AiEvent, { type: 'memory' }>): void {
    if (e.state === 'compacting') return this.show('Saving older messages to memory…', false, true)
    if (e.state === 'error') return this.show(`Couldn't save to memory: ${e.message ?? 'unknown error'}`, true)
    this.show(e.notes ? `Saved ${e.notes} note${e.notes === 1 ? '' : 's'} to memory.` : 'Nothing older to save to memory yet.', false)
  }

  /** Say something once to screen readers. Cleared first, so the same words twice in a
   *  row are still read. */
  announce(message: string): void {
    this.live.textContent = ''
    setTimeout(() => (this.live.textContent = message), 50)
  }

  /** A finished answer, read out as plain text (`el`: the rendered answer, if on screen). */
  announceAnswer(turn: Turn, el: HTMLElement | null): void {
    if (turn.error && !turn.text.trim()) return this.announce(`No answer: ${turn.error}`)
    const text = (el?.textContent ?? turn.text).replace(/\s+/g, ' ').trim()
    this.announce(`Claude: ${text.length > READ_OUT_MAX ? `${text.slice(0, READ_OUT_MAX)}… (continues in the conversation)` : text}`)
  }
}
