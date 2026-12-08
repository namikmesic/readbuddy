// The box you type questions into, the line above it saying what the question will be
// about (contextPill.ts), and its button: Send, or Stop while an answer streams.
// Enter sends (Shift+Enter is a new line); Esc goes back from a thread when nothing is
// typed, and otherwise leaves the box.

import type { Anchor } from '../../../shared/api'
import { $ } from '../dom'
import { fillPill, type PillState } from './contextPill'

interface ComposerActions {
  send(question: string): void
  /** Stop the answer being written. */
  stop(): void
  /** Esc with nothing typed: go back (from a thread). False if there's nowhere to go. */
  back(): boolean
}

export class Composer {
  private readonly input = $<HTMLTextAreaElement>('chat-input')
  private readonly button = $<HTMLButtonElement>('chat-send')
  private readonly pill = $('context-pill')
  private streaming = false

  constructor(private readonly actions: ComposerActions) {
    this.button.addEventListener('click', () => this.submit())
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        // Enter never stops an answer: only the button does.
        if (!this.streaming) this.submit()
      } else if (e.key === 'Escape' && !(this.input.value === '' && actions.back())) {
        this.input.blur()
      }
    })
  }

  /** While an answer streams, Send becomes Stop. */
  showStreaming(on: boolean): void {
    this.streaming = on
    this.button.textContent = on ? 'Stop' : 'Send'
  }

  focus(): void {
    this.input.focus()
  }

  /** Show what the next question will be about: the line above the box, and the hint in it. */
  showPlace(anchor: Anchor, state: PillState): void {
    this.input.placeholder = fillPill(this.pill, anchor, state)
  }

  /** Empty the box for sending; returns what was in it. */
  take(): string {
    const text = this.input.value
    this.input.value = ''
    return text
  }

  /** Put a question back (it wasn't sent), unless something new was typed meanwhile. */
  restore(text: string): void {
    if (!this.input.value) this.input.value = text
  }

  private submit(): void {
    if (this.streaming) this.actions.stop()
    else this.actions.send(this.input.value)
  }
}
