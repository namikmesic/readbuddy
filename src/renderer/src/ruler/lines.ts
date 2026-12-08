// Turn PDF.js text fragments into *lines in reading order*.
//
// Remember: a PDF has no idea what a "line" is. It only has text fragments
// ("draw these glyphs at x, y"). Some generators emit one fragment per line,
// others one per word, or even per letter. So we rebuild lines from geometry:
//
//   1. fragments  -> rows      (group things that sit at the same height)
//   2. rows       -> pieces    (split a row where there's a big horizontal gap)
//   3. find column gutters     (an x position where most rows have a gap)
//   4. pieces     -> lines     (merge pieces that belong to the same column)
//   5. reading order           (column 1 top-to-bottom, then column 2, ...)
//   6. paragraph starts        (indent, vertical gap, or a short previous line)
//
// Everything here is plain geometry, no DOM, so it's easy to reason about.
// Coordinates: CSS pixels of the page at zoom 100%, origin TOP-left, y grows down.

import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api'

interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

/** Where a piece of the line's text sits horizontally. */
interface TextSpan {
  start: number // offset into Line.text
  end: number
  left: number
  right: number
}

export interface Line extends Rect {
  text: string
  /** The original fragments of the line, so text offsets can be mapped to x. */
  spans: TextSpan[]
  /** Typical font size of the line, in the same units as the coordinates. */
  size: number
  /** Horizontal extent of the column/text block this line belongs to. */
  colLeft: number
  colRight: number
  /** Which text block (column run) on the page this line belongs to. */
  block: number
  /** First line of a paragraph (or heading). Used for paragraph jumps. */
  paraStart: boolean
}

export interface PageLines {
  width: number
  height: number
  lines: Line[]
}

/** The subset of PDF.js's PageViewport we need. */
interface ViewportLike {
  width: number
  height: number
  transform: number[]
}

interface Part {
  text: string
  left: number
  right: number
  size: number
}

interface Frag extends Rect {
  text: string
  size: number
  parts: Part[]
}

interface Row {
  core: { top: number; bottom: number; size: number }
  frags: Frag[]
}

/** Multiply two PDF transformation matrices [a b c d e f]. */
function multiply(m: number[], n: number[]): number[] {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5]
  ]
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

/** The most frequent value (to the nearest unit), if at least 3 share it. */
function mostCommon(xs: number[]): number | null {
  const counts = new Map<number, number>()
  for (const x of xs) counts.set(Math.round(x), (counts.get(Math.round(x)) ?? 0) + 1)
  let best: number | null = null
  let bestCount = 2
  for (const [x, n] of counts) {
    if (n > bestCount) {
      best = x
      bestCount = n
    }
  }
  return best
}

/** Join a line's fragments into one string, remembering where each one sits. */
function composeText(parts: Part[]): { text: string; spans: TextSpan[] } {
  let text = ''
  const spans: TextSpan[] = []
  let prev: Part | null = null
  for (const part of [...parts].sort((a, b) => a.left - b.left)) {
    let t = part.text.replace(/\s+/g, ' ')
    if (!text) t = t.trimStart()
    if (!t) continue
    const gap = prev ? part.left - prev.right : 0
    if (prev && gap > 0.15 * part.size && !text.endsWith(' ') && !t.startsWith(' ')) text += ' '
    spans.push({ start: text.length, end: text.length + t.length, left: part.left, right: part.right })
    text += t
    prev = part
  }
  return { text: text.trimEnd(), spans }
}

// Rough relative glyph widths of a proportional font, so a position inside a
// fragment can be estimated (PDF.js gives fragment widths, not letter positions).
function glyphWeight(ch: string): number {
  if (ch === ' ') return 0.25
  if ('iIl.,;:!|\'`'.includes(ch)) return 0.28
  if ('fjrt()[]{}"-'.includes(ch)) return 0.36
  if ('mwMW@%'.includes(ch)) return 0.85
  if (ch >= 'A' && ch <= 'Z') return 0.68
  return 0.5
}

/** Estimated x of a character offset within a line (offset = text.length -> line end). */
export function xAtOffset(line: Line, offset: number): number {
  for (const span of line.spans) {
    if (offset < span.start) return span.left // in the gap before this fragment
    if (offset <= span.end) {
      const chars = line.text.slice(span.start, span.end)
      let total = 0
      let before = 0
      for (let i = 0; i < chars.length; i++) {
        const w = glyphWeight(chars[i])
        if (i < offset - span.start) before += w
        total += w
      }
      return total > 0 ? span.left + ((span.right - span.left) * before) / total : span.left
    }
  }
  return line.right
}

// --- 0. PDF.js items -> positioned fragments ------------------------------------

/** A font's ascent and descent (fractions of the size), with sane fallbacks: some
 *  PDFs report nonsense, which would make lines huge or overlap. */
function verticalMetrics(style: { ascent?: number; descent?: number } | undefined): { ascent: number; descent: number } {
  const ascent = style?.ascent ?? 0.8
  return {
    ascent: ascent >= 0.5 && ascent <= 1.2 ? ascent : 0.8,
    descent: clamp(style?.descent ?? -0.2, -0.4, 0)
  }
}

/** One PDF.js text item as a fragment in top-left page coordinates, or null for
 *  text we skip: whitespace, tiny text, rotated or right-to-left text. */
function toFragment(item: TextItem, content: TextContent, vp: ViewportLike, scaleX: number): Frag | null {
  if (!item.str.trim()) return null
  // Item's text matrix, mapped into top-left page coordinates.
  const [a, b, c, d, e, f] = multiply(vp.transform, item.transform)
  const size = Math.hypot(c, d)
  // Only horizontal, left-to-right text (skip rotated margin text etc.).
  if (size < 1 || a <= 0 || Math.abs(Math.atan2(b, a)) > 0.03) return null
  const { ascent, descent } = verticalMetrics(content.styles[item.fontName])
  const width = item.width > 0 ? item.width * scaleX : item.str.length * size * 0.5
  return {
    text: item.str,
    size,
    parts: [{ text: item.str, left: e, right: e + width, size }],
    left: e,
    right: e + width,
    top: f - size * ascent, // f is the baseline
    bottom: f - size * descent
  }
}

function toFragments(content: TextContent, vp: ViewportLike): Frag[] {
  const scaleX = Math.hypot(vp.transform[0], vp.transform[1])
  // Items without `str` are marked-content markers, not text.
  const items = content.items.filter((raw): raw is TextItem => 'str' in raw)
  return items.map((item) => toFragment(item, content, vp, scaleX)).filter((f): f is Frag => f !== null)
}

// --- 1. fragments -> rows ------------------------------------------------------
// A fragment joins a row if its vertical center lies inside the row's "core"
// (the box of its main text). That keeps superscripts and footnote markers
// with their line, without chaining neighbouring lines together.

const center = (r: { top: number; bottom: number }): number => (r.top + r.bottom) / 2

/** The recent row whose core holds the fragment's center, overlapping it most. */
function rowFor(frag: Frag, rows: Row[]): Row | null {
  const c = center(frag)
  let best: Row | null = null
  let bestOverlap = 0
  // Newest first: on a tie, the latest row wins.
  for (const row of rows.slice(-12).reverse()) {
    const { core } = row
    const overlap = Math.min(frag.bottom, core.bottom) - Math.max(frag.top, core.top)
    if (c >= core.top && c <= core.bottom && overlap > bestOverlap) {
      best = row
      bestOverlap = overlap
    }
  }
  return best
}

function toRows(frags: Frag[]): Row[] {
  const rows: Row[] = []
  for (const frag of [...frags].sort((p, q) => center(p) - center(q))) {
    const row = rowFor(frag, rows)
    const core = { top: frag.top, bottom: frag.bottom, size: frag.size }
    if (!row) {
      rows.push({ core, frags: [frag] })
      continue
    }
    row.frags.push(frag)
    // A bigger fragment (but not a giant drop cap) becomes the row's core.
    if (frag.size > row.core.size && frag.size <= row.core.size * 1.6) row.core = core
  }
  for (const row of rows) row.frags.sort((p, q) => p.left - q.left)
  return rows.sort((p, q) => center(p.core) - center(q.core))
}

/** Add `f` to the end of `last` (same line): text, parts and extent. */
function absorb(last: Frag, f: Frag, separator: string): void {
  last.text += separator + f.text
  last.parts.push(...f.parts)
  last.right = Math.max(last.right, f.right)
  last.top = Math.min(last.top, f.top)
  last.bottom = Math.max(last.bottom, f.bottom)
  last.size = Math.max(last.size, f.size)
}

// --- 2. rows -> pieces (split at gaps wider than ~1em) ----------------------------
function toPieces(row: Row): Frag[] {
  const pieces: Frag[] = []
  for (const f of row.frags) {
    const last = pieces[pieces.length - 1]
    const gap = last ? f.left - last.right : Infinity
    if (last && gap < Math.max(last.size, f.size) * 1.0) {
      const needsSpace = gap > 0.15 * f.size && !last.text.endsWith(' ') && !f.text.startsWith(' ')
      absorb(last, f, needsSpace ? ' ' : '')
    } else {
      pieces.push({ ...f, parts: [...f.parts] })
    }
  }
  return pieces
}
// --- 3. column gutters ----------------------------------------------------------
// A gutter is an x position where many rows have a gap and few pieces cross it.
// Searched recursively so 3-column layouts work too.
function findGutters(rows: Frag[][], x0: number, x1: number, depth = 0): number[] {
  if (depth > 2 || x1 - x0 < 150) return []
  const inRegion = rows
    .map((pieces) => pieces.filter((p) => p.right > x0 && p.left < x1))
    .filter((pieces) => pieces.length > 0)
  if (inRegion.length < 6) return []

  let bestX = 0
  let bestScore = 0
  const margin = (x1 - x0) * 0.15
  for (let x = x0 + margin; x <= x1 - margin; x += 2) {
    let gaps = 0
    let crossing = 0
    for (const pieces of inRegion) {
      if (pieces.some((p) => p.left < x && p.right > x)) crossing++
      else if (pieces.some((p) => p.right <= x) && pieces.some((p) => p.left >= x)) gaps++
    }
    const score = gaps - crossing
    if (score > bestScore) {
      bestScore = score
      bestX = x
    }
  }

  const gapsNeeded = Math.max(4, inRegion.length * 0.3)
  if (bestScore < gapsNeeded) return []
  return [
    ...findGutters(inRegion, x0, bestX, depth + 1),
    bestX,
    ...findGutters(inRegion, bestX, x1, depth + 1)
  ]
}

// --- 4. pieces -> lines (one per row and column) -----------------------------------

type Draft = Frag & { col: number }

/** Merge pieces of the same row & column into one line. A row with a piece that
 *  spans a gutter is full-width (column -1): a heading or a figure caption. */
function toDrafts(rowPieces: Frag[][], gutters: number[]): Draft[][] {
  const columnOf = (p: Rect): number =>
    gutters.some((g) => p.left < g && p.right > g) ? -1 : gutters.filter((g) => g <= p.left).length
  return rowPieces.map((pieces) => {
    const fullWidth = pieces.some((p) => columnOf(p) === -1)
    const out: Draft[] = []
    for (const p of pieces) {
      const col = fullWidth ? -1 : columnOf(p)
      const last = out[out.length - 1]
      if (last?.col === col) absorb(last, p, ' ')
      else out.push({ ...p, col })
    }
    return out
  })
}

// --- 5. reading order ------------------------------------------------------------------
// Walk rows top to bottom. Column lines are collected and emitted column by column
// whenever a full-width line (or the page end) comes. Each group is a "band": one
// column's run of lines.
function readingOrder(rows: Draft[][]): Draft[][] {
  const bands: Draft[][] = []
  let columns = new Map<number, Draft[]>()
  const flush = (): void => {
    for (const col of [...columns.keys()].sort((a, b) => a - b)) bands.push(columns.get(col)!)
    columns = new Map()
  }
  for (const row of rows) {
    if (row.some((l) => l.col === -1)) {
      flush()
      bands.push(row)
      continue
    }
    for (const l of row) {
      const column = columns.get(l.col) ?? []
      column.push(l)
      columns.set(l.col, column)
    }
  }
  flush()
  return bands
}

/** The band's lines, with the column extent: the left/right edge most lines share
 *  (exact for justified text), so headers and page numbers in the margin don't widen it. */
function bandLines(band: Draft[], block: number): Line[] {
  const maxWidth = Math.max(...band.map((l) => l.right - l.left))
  const body = band.filter((l) => l.right - l.left >= maxWidth * 0.5)
  const colLeft = mostCommon(body.map((l) => l.left)) ?? Math.min(...body.map((l) => l.left))
  const colRight = mostCommon(body.map((l) => l.right)) ?? Math.max(...body.map((l) => l.right))
  return band.map((l) => ({
    ...composeText(l.parts),
    size: l.size,
    left: l.left,
    right: l.right,
    top: l.top,
    bottom: l.bottom,
    // Lines sticking out of the column (headings in the margin) widen only themselves.
    colLeft: l.left < colLeft - 1 ? l.left : colLeft,
    colRight: l.right > colRight + 1 ? l.right : colRight,
    block,
    paraStart: false
  }))
}

// --- 6. paragraph starts -----------------------------------------------------------------

/** The usual distance between consecutive lines' tops (for spotting bigger gaps). */
function linePitch(lines: Line[]): number {
  const pitches = lines.slice(1).map((l, i) => l.top - lines[i].top).filter((d, i) => d > 0 && d < lines[i + 1].size * 3)
  return median(pitches) || 14
}

const isIndented = (x: Line): boolean => x.left - x.colLeft > 0.7 * x.size

/** Does `l` start a paragraph, given the line before it? */
function startsParagraph(l: Line, prev: Line | undefined, pitch: number): boolean {
  // First line of the page or of a new column.
  if (!prev || prev.block !== l.block || l.top < prev.top) return true
  const bigGap = l.top - prev.top > pitch * 1.45
  const fontChange = Math.abs(l.size - prev.size) > 0.15 * Math.max(l.size, prev.size)
  if (bigGap || fontChange) return true
  // A run of indented lines (code listing, block quote) is one block, even
  // though its lines are short.
  if (isIndented(l) && isIndented(prev)) return false
  const indentStart = isIndented(l) && prev.left - prev.colLeft < 0.3 * prev.size
  const prevShort = prev.right < prev.colRight - 3 * prev.size
  return indentStart || prevShort
}

// --- All steps ------------------------------------------------------------------------------
export function extractLines(content: TextContent, vp: ViewportLike): PageLines {
  const rowPieces = toRows(toFragments(content, vp)).map(toPieces)
  const gutters = findGutters(rowPieces, 0, vp.width)
  const lines = readingOrder(toDrafts(rowPieces, gutters)).flatMap(bandLines)
  const pitch = linePitch(lines)
  lines.forEach((l, i) => (l.paraStart = startsParagraph(l, lines[i - 1], pitch)))
  return { width: vp.width, height: vp.height, lines }
}
