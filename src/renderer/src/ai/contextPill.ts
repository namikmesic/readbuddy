// The line above the chat input that says what the next question is about:
// "Viewing pp. 12–13", "¶ p. 12" + the passage (× to drop it), "Still on ¶ p. 12"
// (the passage just asked about, kept for a follow-up), or in a thread
// "Follow-up on ¶ p. 12" (+ the pages read on to since, which go along too).

import type { Anchor } from '../../../shared/api'
import { icon } from '../icons'
import { pageLabel } from './places'

export interface PillState {
  inThread: boolean
  /** The passage is the one just asked about, kept for a follow-up. */
  kept: boolean
  /** In a thread: pages on screen beyond the thread's place. */
  beyond: number[]
  /** The × on a passage: use the visible pages instead. */
  clear(): void
}

function span(className: string, text: string): HTMLSpanElement {
  const s = document.createElement('span')
  s.className = className
  s.textContent = text
  return s
}

/** Fill the pill for `anchor`. Returns the input's placeholder to go with it. */
export function fillPill(pill: HTMLElement, anchor: Anchor, state: PillState): string {
  const passage = anchor.kind === 'selection'
  const where = pageLabel(anchor.pages)
  pill.classList.toggle('selection', passage)
  if (state.inThread) {
    // A follow-up: about the same place as the thread's question.
    pill.replaceChildren(
      span('pill-label', `Follow-up on ${passage ? '¶ ' : ''}${where}`),
      span('pill-quote', passage ? (anchor.text ?? '') : 'Same pages as the question')
    )
    // Read on since? Those pages go along with the follow-up; say so.
    if (state.beyond.length) {
      const also = span('pill-also', `+ ${pageLabel(state.beyond)} on screen`)
      also.title = 'Claude also gets the text of the pages you’re looking at'
      pill.append(also)
    }
    return 'Ask a follow-up…'
  }
  if (!passage) {
    pill.replaceChildren(span('pill-label', `Viewing ${where}`))
    return 'Ask about these pages…'
  }
  const clear = document.createElement('button')
  clear.className = 'tool pill-clear'
  clear.title = 'Use the visible pages instead'
  clear.setAttribute('aria-label', 'Remove selection')
  clear.append(icon('close'))
  clear.addEventListener('click', state.clear)
  pill.replaceChildren(span('pill-label', `${state.kept ? 'Still on ' : ''}¶ ${where}`), span('pill-quote', anchor.text ?? ''), clear)
  return 'Ask about this passage…'
}
