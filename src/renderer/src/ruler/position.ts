// Where the ruler is, in the text: pure logic over lines and units, no DOM.
// (cursor.ts moves through them; placement.ts and ruler.ts turn them into pixels.)

import type { PageLines } from './lines'
import type { Unit } from './units'

/** A unit (line, sentence or paragraph) on a page. Indexes depend on the step mode. */
export interface Cursor {
  page: number
  unit: number
}

/** A saved reading position: a line, and where on it (sentences can start mid-line).
 *  Unlike a Cursor, it survives switching the step mode (`findUnit` maps it back). */
export interface RulerPosition {
  page: number // 1-based
  index: number // line index within the page, in reading order
  x?: number
}

/** The unit that contains line `line` at horizontal position `x` (any x if not given). */
export function findUnit(units: Unit[], line: number, x?: number): number {
  const covers = (r: Unit['rows'][number]): boolean => r.line === line && (x === undefined || (x >= r.x0 - 1 && x <= r.x1 + 1))
  const exact = units.findIndex((u) => u.rows.some(covers))
  if (exact >= 0) return exact
  const onLine = units.findIndex((u) => u.rows.some((r) => r.line === line))
  if (onLine >= 0) return onLine
  // Line not in any unit (shouldn't happen): nearest unit after it.
  const after = units.findIndex((u) => u.rows[0].line >= line)
  return after >= 0 ? after : Math.max(0, units.length - 1)
}

/** Every unit after (dir 1) or before (dir -1) `from`, crossing pages, to the end of the book. */
async function* walk(from: Cursor, dir: 1 | -1, numPages: number, unitsOf: (page: number) => Promise<Unit[]>): AsyncGenerator<Cursor & { of: Unit }> {
  let { page, unit } = from
  let units = await unitsOf(page)
  for (;;) {
    unit += dir
    while (unit < 0 || unit >= units.length) {
      page += dir
      if (page < 1 || page > numPages) return
      units = await unitsOf(page)
      unit = dir > 0 ? 0 : units.length - 1
    }
    yield { page, unit, of: units[unit] }
  }
}

/** The last line of a unit, where the paper edge sits. */
const edgeOf = (page: number, u: Unit): string => `${page}:${u.rows[u.rows.length - 1].line}`

/**
 * Where one step from `from` lands, or null at the start/end of the book.
 * A plain step skips units that wouldn't move the paper edge (a short sentence
 * ending on the line it already sits under). A paragraph step goes to the next
 * paragraph start; backward, to the start of this paragraph (or the previous one
 * if already at a start).
 */
export async function stepFrom(
  from: Cursor,
  dir: 1 | -1,
  paragraph: boolean,
  numPages: number,
  unitsOf: (page: number) => Promise<Unit[]>
): Promise<Cursor | null> {
  const shown = edgeOf(from.page, (await unitsOf(from.page))[from.unit])
  let guard = 0
  for await (const c of walk(from, dir, numPages, unitsOf)) {
    const stop = paragraph ? c.of.paraStart : edgeOf(c.page, c.of) !== shown
    if (stop || ++guard >= 10000) return { page: c.page, unit: c.unit }
  }
  return null
}

/** The line nearest a point (page units), or -1 if none is within reach vertically. */
export function lineAt(pl: PageLines, x: number, y: number): number {
  const outside = (v: number, lo: number, hi: number): number => (v < lo ? lo - v : v > hi ? v - hi : 0)
  let line = -1
  let best = Infinity
  pl.lines.forEach((l, i) => {
    const dy = outside(y, l.top, l.bottom)
    const score = dy * 2 + outside(x, l.colLeft, l.colRight)
    if (dy < l.size * 1.5 && score < best) {
      line = i
      best = score
    }
  })
  return line
}

/** A unit's rows as rectangles, in fractions of the page size (an Anchor's `rects`). */
export function unitRects(page: number, pl: PageLines, unit: Unit): { page: number; x: number; y: number; w: number; h: number }[] {
  return unit.rows.map((r) => {
    const l = pl.lines[r.line]
    return {
      page,
      x: r.x0 / pl.width,
      y: l.top / pl.height,
      w: (r.x1 - r.x0) / pl.width,
      h: (l.bottom - l.top) / pl.height
    }
  })
}

/** A rectangle in the scroll container's content coordinates (pixels). */
export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/**
 * Where the paper goes for a unit, given where its page sits: `origin` is the page's
 * top-left and `k` the zoom (pixels per page unit).
 * `hole`: from the unit's first line to its last, the page's full width (the paper
 * is a sheet laid across the page), padded a little. `text`: just the text, for
 * deciding whether to scroll sideways. `size`: the font size, in pixels.
 */
export function paperBox(pl: PageLines, unit: Unit, origin: { x: number; y: number }, k: number): { hole: Box; text: Box; size: number } {
  const lines = unit.rows.map((r) => pl.lines[r.line])
  const size = Math.max(...lines.map((l) => l.size)) * k
  const padX = size * 0.6
  const padY = size * 0.25
  const top = origin.y + Math.min(...lines.map((l) => l.top)) * k - padY
  const bottom = origin.y + Math.max(...lines.map((l) => l.bottom)) * k + padY
  const left = Math.min(...lines.map((l) => Math.min(l.colLeft, l.left)))
  const right = Math.max(...lines.map((l) => Math.max(l.colRight, l.right)))
  return {
    hole: { left: origin.x, right: origin.x + pl.width * k, top, bottom },
    text: { left: origin.x + left * k - padX, right: origin.x + right * k + padX, top, bottom },
    size
  }
}
