// The paper on screen: the frosted sheet under the text you're reading.
//
// A transparent layer sits on top of the PDF.js pages inside the scroll container, so it
// scrolls with the pages for free (pointer-events: none lets clicks and text selection
// pass through). In it, a blurred copy of each nearby page laid exactly over it
// (veils.ts): pages already read stay sharp, the current page is frosted from the paper
// edge down, pages after it fully frosted. The paper and the page scroll move on one
// clock (motion.ts). Where things are on screen comes from placement.ts.
//
// This draws and scrolls where it's told; ruler.ts decides when and how.

import { Motion, scrollTarget } from './motion'
import type { Placement } from './placement'
import type { Cursor } from './position'
import { Veils, type ViewerLike } from './veils'

/** Where the reading window is relative to the view ('none' = no paper). */
type Visibility = 'visible' | 'above' | 'below' | 'none'

export class Paper {
  /** Called when the reading window comes on screen, goes above or below it, or away. */
  onVisibility: (where: Visibility) => void = () => {}
  private lastVisibility = ''
  private readonly layer = document.createElement('div')
  private readonly veils: Veils
  readonly motion: Motion
  /** The unit the paper is under (null: no paper), and how strong the frost is. */
  private shown: Cursor | null = null
  private blur = 0
  private scrollCheck = 0

  constructor(
    private readonly container: HTMLElement,
    private readonly viewerEl: HTMLElement,
    private readonly viewer: ViewerLike,
    private readonly place: Pick<Placement, 'paper' | 'where'>,
    private readonly numPages: () => number
  ) {
    this.layer.className = 'ruler-layer'
    this.layer.hidden = true
    container.append(this.layer)
    this.veils = new Veils(this.layer, container, viewer)
    this.motion = new Motion(container, () => this.writeWindow(), () => this.reportVisibility())

    // Pages coming into view need their frosted piece.
    container.addEventListener('scroll', () => {
      this.scrollCheck ||= requestAnimationFrame(() => {
        this.scrollCheck = 0
        this.measurePages()
        this.writeWindow()
        this.reportVisibility()
      })
    })
    // Zoom, window resize, spreads: page sizes change, so redraw (without gliding).
    const ro = new ResizeObserver(() => this.show(this.shown, this.blur, false))
    ro.observe(viewerEl)
    ro.observe(container)
  }

  /** Put the paper under `cur` (null: no paper). `glide`: move there smoothly (else jump). */
  show(cur: Cursor | null, blur: number, glide: boolean): void {
    this.shown = cur
    this.blur = blur
    const g = cur && this.place.paper(cur)
    this.layer.hidden = !g
    if (!g) return this.reportVisibility()

    // The layer covers exactly the scrollable content, so it never adds extra scrolling.
    this.layer.style.width = `${Math.max(this.viewerEl.scrollWidth, this.container.clientWidth)}px`
    this.layer.style.height = `${this.viewerEl.offsetTop + this.viewerEl.offsetHeight}px`
    // Soft paper edge, fading in within the line's own padding.
    this.layer.style.setProperty('--fy', `${Math.max(2, g.size * 0.22)}px`)

    this.motion.movePaper(g.hole, glide)
    this.measurePages()
    this.writeWindow()
  }

  /** Scroll so `cur` sits where the settings put the reading spot (see `scrollTarget`). */
  scrollTo(cur: Cursor, follow: 'fixed' | 'edges', edgeAt: number, instant: boolean): void {
    const g = this.place.paper(cur)
    const to = g && scrollTarget(g.hole, g.text, this.container, follow, edgeAt)
    if (to) this.motion.scrollTo(to.left, to.top, instant)
  }

  /** PDF.js (re)drew a page: its blurred copy is out of date. */
  pageRendered(page: number): void {
    if (this.veils.forget(page)) this.writeWindow()
  }

  /** Another book: forget every page's copy. */
  clear(): void {
    this.veils.clear()
  }

  /** Tell the UI whether the reading window is on screen. Not during our own
   *  scroll animation, so the "back" button doesn't flash while gliding. */
  private reportVisibility(): void {
    const placed = this.shown && this.place.where(this.shown)
    if (placed && this.motion.ours) return
    const where = placed ?? 'none'
    if (where === this.lastVisibility) return
    this.lastVisibility = where
    this.onVisibility(where)
  }

  /** Find the pages that could be on screen (or near it) and where they are. */
  private measurePages(): void {
    this.veils.measure([this.viewer.currentPageNumber, this.shown?.page ?? 0], this.numPages())
  }

  /** Give each nearby page its frosted piece for the current paper edge. */
  private writeWindow(): void {
    const paper = this.motion.paper
    if (paper) this.veils.write(paper.bottom, this.shown?.page ?? 0, this.blur)
  }
}
