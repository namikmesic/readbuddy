// Motion: the paper and the page scroll, animated by ONE clock, in the same frame.
// In "stays put" mode both move by the same distance with the same easing, so
// paper-on-screen = paper-in-page minus scroll stays exactly constant: the paper
// holds still and the book slides underneath.
//
// It also tells our own scrolling apart from the reader's (`ours`), so the ruler
// knows when the reader scrolled away.

import type { Box } from './position'

/** One duration and easing for the paper and the page scroll, so they move as one. */
const DURATION = 360
const easeInOutSine = (t: number): number => -(Math.cos(Math.PI * t) - 1) / 2
const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches

interface Clock {
  t0: number
  raf: number
  paper?: { from: Box; to: Box }
  scroll?: { fromTop: number; toTop: number; fromLeft: number; toLeft: number }
}

export class Motion {
  /** Where the paper is right now, in content coordinates (null until first placed). */
  paper: Box | null = null
  private clock: Clock | null = null
  /** Scrolling before this time is ours, not the reader's. */
  private oursUntil = 0
  /** The reader scrolled the book themselves since we last set this back to false
   *  (i.e. since the ruler last moved). */
  readerScrolled = false

  /**
   * `frame`: draw the paper where it is now (every animation frame).
   * `settled`: a move finished (things on screen are where they'll stay).
   */
  constructor(
    private readonly container: HTMLElement,
    private readonly frame: () => void,
    private readonly settled: () => void
  ) {
    container.addEventListener('scroll', () => {
      if (!this.ours) this.readerScrolled = true
    })
    // The reader grabbing the wheel/trackpad cancels our scroll animation.
    container.addEventListener('wheel', () => this.stopScroll(), { passive: true })
  }

  /** Is the scrolling happening now ours? */
  get ours(): boolean {
    return performance.now() < this.oursUntil
  }

  /** Count scrolling in the next `ms` as ours (e.g. PDF.js re-scrolling after zoom). */
  claimScroll(ms: number): void {
    this.oursUntil = performance.now() + ms
  }

  /** Move the paper: glide there, or jump. */
  movePaper(to: Box, glide: boolean): void {
    if (glide && this.paper && !reducedMotion()) {
      this.restart().paper = { from: { ...this.paper }, to }
      this.run()
    } else {
      if (this.clock) this.clock.paper = undefined
      this.paper = to
    }
  }

  /** Scroll the book: glide there (with the paper, if it's moving), or jump. */
  scrollTo(left: number, top: number, instant: boolean): void {
    const c = this.container
    if (instant || reducedMotion()) {
      this.stopScroll()
      this.claimScroll(100)
      c.scrollTo(left, top)
      setTimeout(this.settled, 120)
      return
    }
    this.restart().scroll = { fromTop: c.scrollTop, toTop: top, fromLeft: c.scrollLeft, toLeft: left }
    this.claimScroll(DURATION + 150)
    this.run()
  }

  /** The reader grabbed the wheel/trackpad: stop scrolling for them (the paper may finish). */
  private stopScroll(): void {
    if (this.clock) this.clock.scroll = undefined
  }

  /** Restart the clock from where everything is right now (for retargeting mid-move). */
  private restart(): Clock {
    const c = this.container
    this.clock ??= { t0: 0, raf: 0 }
    const a = this.clock
    a.t0 = performance.now()
    if (a.paper && this.paper) a.paper.from = { ...this.paper }
    if (a.scroll) {
      a.scroll.fromTop = c.scrollTop
      a.scroll.fromLeft = c.scrollLeft
    }
    return a
  }

  private run(): void {
    const a = this.clock
    if (!a || a.raf) return
    const tick = (now: number): void => {
      const t = Math.max(0, Math.min(1, (now - a.t0) / DURATION))
      const e = easeInOutSine(t)
      const lerp = (from: number, to: number): number => from + (to - from) * e
      if (a.paper) {
        const { from, to } = a.paper
        this.paper = { left: lerp(from.left, to.left), right: lerp(from.right, to.right), top: lerp(from.top, to.top), bottom: lerp(from.bottom, to.bottom) }
      }
      if (a.scroll) this.container.scrollTo(lerp(a.scroll.fromLeft, a.scroll.toLeft), lerp(a.scroll.fromTop, a.scroll.toTop))
      this.frame()
      if (t < 1 && this.clock === a) {
        a.raf = requestAnimationFrame(tick)
        return
      }
      if (this.clock === a) this.clock = null
      setTimeout(this.settled, 160)
    }
    a.raf = requestAnimationFrame(tick)
  }
}

/** The scroll container's state, as far as deciding where to scroll goes. */
interface View {
  scrollTop: number
  scrollLeft: number
  scrollHeight: number
  clientHeight: number
  clientWidth: number
}

/**
 * Where to scroll so the reading spot is in place, or null to stay.
 * `hole`: the line(s) under the ruler, page-wide. `text`: the text itself (for
 * sideways scrolling when zoomed in). `edgeAt`: % from the top where the paper edge
 * goes. 'fixed' always puts it there; 'edges' only once it gets near the screen edge.
 */
export function scrollTarget(hole: Box, text: Box, view: View, follow: 'fixed' | 'edges', edgeAt: number): { left: number; top: number } | null {
  const h = view.clientHeight
  // Put the paper edge at the chosen height. If the unit (a long paragraph) is
  // taller than the space above the edge, keep its first line in view instead.
  const edgeTop = Math.min(hole.bottom - h * (edgeAt / 100), hole.top - h * 0.06)
  const nearEdge = hole.top < view.scrollTop + h * 0.06 || hole.bottom > view.scrollTop + h * 0.9
  const top = follow === 'fixed' || nearEdge ? edgeTop : undefined
  const sideways = text.left < view.scrollLeft || text.right > view.scrollLeft + view.clientWidth
  const left = sideways ? Math.max(0, text.left) : undefined
  if (top === undefined && left === undefined) return null
  return {
    left: left ?? view.scrollLeft,
    top: top === undefined ? view.scrollTop : Math.max(0, Math.min(view.scrollHeight - h, top))
  }
}
