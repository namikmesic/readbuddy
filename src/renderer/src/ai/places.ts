// Places in the book, as the chat talks about them: labels ("pp. 12–14"), whether
// two anchors are the same place, which pages go along with a question, and which
// passages get a highlight. Pure functions, no DOM.

import type { Anchor, PageRect, Turn } from '../../../shared/api'

/** Same passage (or same pages), ignoring how the anchor object was built. */
export const samePlace = (a: Anchor, b: Anchor | undefined): boolean =>
  b !== undefined &&
  a.kind === b.kind &&
  [...a.pages].sort().join() === [...b.pages].sort().join() &&
  (a.kind === 'view' || a.text === b.text)

/** "p. 4", "pp. 4–6" for a run, "pp. 4, 9" otherwise. */
export function pageLabel(pages: number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  if (sorted.length === 1) return `p. ${sorted[0]}`
  const contiguous = sorted.every((p, i) => i === 0 || p === sorted[i - 1] + 1)
  return contiguous ? `pp. ${sorted[0]}–${sorted[sorted.length - 1]}` : `pp. ${sorted.join(', ')}`
}

/**
 * Pages whose text to offer with a question: a selection's page(s) and the one
 * before it (for references like "as above"); for a view, the pages on screen.
 * `viewing`: in a thread, the pages the reader has read on to since (they go
 * along too). The backend only sends the ones Claude hasn't seen yet.
 */
export function pagesToOffer(anchor: Anchor, viewing: number[]): number[] {
  const own = anchor.kind === 'selection' ? [Math.min(...anchor.pages) - 1, ...anchor.pages] : anchor.pages
  return [...new Set([...own, ...viewing])].filter((p) => p >= 1).sort((a, b) => a - b)
}

/** The passages questions were asked about, one highlight each (several questions
 *  about the same passage share one: the first). */
export function passageMarks(turns: Turn[]): { id: number; rects: PageRect[] }[] {
  const seen = new Set<string>()
  const marks: { id: number; rects: PageRect[] }[] = []
  for (const t of turns) {
    const rects = t.role === 'user' && t.anchor?.kind === 'selection' ? t.anchor.rects : undefined
    const key = JSON.stringify(rects)
    if (!rects?.length || seen.has(key)) continue
    seen.add(key)
    marks.push({ id: t.id, rects })
  }
  return marks
}

/** Where a laid-out passage starts, in the book's scroll coordinates (HighlightLayer.topOf). */
type FindTop = (rects: PageRect[]) => number | null

/** Go to a place in the book: the passage itself when its page is laid out, else its first page. */
export function goToPlace(
  anchor: Anchor,
  topOf: FindTop,
  book: { scrollToContentY(y: number): void; goToPage(page: number): void }
): void {
  const y = anchor.rects?.length ? topOf(anchor.rects) : null
  if (y !== null) book.scrollToContentY(y)
  else book.goToPage(Math.min(...anchor.pages))
}
