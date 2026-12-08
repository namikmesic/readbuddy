// What the next question will be about. No DOM, so it's unit-tested.
//
//   - In a thread: always the place of the thread's question (a thread digs into one place).
//   - Otherwise a passage the reader chose (selection, popover, A, a note's ✨), or
//   - the passage just asked about, kept for a quick follow-up while it's on screen
//     ("Still on ¶ p. 12"), or
//   - with nothing chosen, the pages on screen.

import type { Anchor } from '../../../shared/api'

export class NextPlace {
  /** A passage chosen for the next question. */
  private chosen: Anchor | null = null
  /** `chosen` is the passage just asked about: dropped once it's off screen. */
  private keptAfterAsk = false

  /** Was the passage kept from the last question (rather than chosen for this one)? */
  get kept(): boolean {
    return this.keptAfterAsk
  }

  /** The reader chose a passage for the next question. */
  choose(anchor: Anchor): void {
    this.chosen = anchor
    this.keptAfterAsk = false
  }

  /** A question was asked: a passage in the main conversation stays for a follow-up. */
  asked(anchor: Anchor, inThread: boolean): void {
    const keep = anchor.kind === 'selection' && !inThread
    this.chosen = keep ? anchor : null
    this.keptAfterAsk = keep
  }

  clear(): void {
    this.chosen = null
    this.keptAfterAsk = false
  }

  /** The place, given the thread's own place (if in one) and the pages on screen. */
  current(threadPlace: Anchor | undefined, visible: number[]): Anchor {
    if (threadPlace) return threadPlace
    // The passage from the last answer only stays while it's still on screen.
    const offScreen = visible.length > 0 && !this.chosen?.pages.some((p) => visible.includes(p))
    if (this.keptAfterAsk && offScreen) this.clear()
    return this.chosen ?? { kind: 'view', pages: visible.length ? visible : [1] }
  }
}
