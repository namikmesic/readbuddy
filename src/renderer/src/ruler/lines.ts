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

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

/** Where a piece of the line's text sits horizontally. */
export interface TextSpan {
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
export interface ViewportLike {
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
function toFragments(content: TextContent, vp: ViewportLike): Frag[] {
  const frags: Frag[] = []
  const scaleX = Math.hypot(vp.transform[0], vp.transform[1])

  for (const raw of content.items) {
    if (!('str' in raw)) continue // marked-content markers, not text
    const item = raw as TextItem
    if (!item.str.trim()) continue

    // Item's text matrix, mapped into top-left page coordinates.
    const [a, b, c, d, e, f] = multiply(vp.transform, item.transform)
    const size = Math.hypot(c, d)
    if (size < 1) continue
    // Only horizontal, left-to-right text (skip rotated margin text etc.).
    if (a <= 0 || Math.abs(Math.atan2(b, a)) > 0.03) continue

    const style = content.styles[item.fontName]
    let ascent = style?.ascent ?? 0.8
    if (!(ascent >= 0.5 && ascent <= 1.2)) ascent = 0.8
    const descent = clamp(style?.descent ?? -0.2, -0.4, 0)

    const width = item.width > 0 ? item.width * scaleX : item.str.length * size * 0.5
    frags.push({
      text: item.str,
      size,
      parts: [{ text: item.str, left: e, right: e + width, size }],
      left: e,
      right: e + width,
      top: f - size * ascent, // f is the baseline
      bottom: f - size * descent
    })
  }
  return frags
}

// --- 1. fragments -> rows ------------------------------------------------------
// A fragment joins a row if its vertical center lies inside the row's "core"
// (the box of its main text). That keeps superscripts and footnote markers
// with their line, without chaining neighbouring lines together.
function toRows(frags: Frag[]): Row[] {
  const center = (r: { top: number; bottom: number }): number => (r.top + r.bottom) / 2
  const sorted = [...frags].sort((p, q) => center(p) - center(q))
  const rows: Row[] = []

  for (const frag of sorted) {
    const c = center(frag)
    let best: Row | null = null
    let bestOverlap = 0
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 12); i--) {
      const { core } = rows[i]
      if (c < core.top || c > core.bottom) continue
      const overlap = Math.min(frag.bottom, core.bottom) - Math.max(frag.top, core.top)
      if (overlap > bestOverlap) {
        best = rows[i]
        bestOverlap = overlap
      }
    }
    if (best) {
      best.frags.push(frag)
      // A bigger fragment (but not a giant drop cap) becomes the row's core.
      if (frag.size > best.core.size && frag.size <= best.core.size * 1.6) {
        best.core = { top: frag.top, bottom: frag.bottom, size: frag.size }
      }
    } else {
      rows.push({ core: { top: frag.top, bottom: frag.bottom, size: frag.size }, frags: [frag] })
    }
  }

  for (const row of rows) row.frags.sort((p, q) => p.left - q.left)
  return rows.sort((p, q) => center(p.core) - center(q.core))
}

// --- 2. rows -> pieces (split at gaps wider than ~1em) ----------------------------
function toPieces(row: Row): Frag[] {
  const pieces: Frag[] = []
  for (const f of row.frags) {
    const last = pieces[pieces.length - 1]
    const gap = last ? f.left - last.right : Infinity
    if (last && gap < Math.max(last.size, f.size) * 1.0) {
      const needsSpace = gap > 0.15 * f.size && !last.text.endsWith(' ') && !f.text.startsWith(' ')
      last.text += (needsSpace ? ' ' : '') + f.text
      last.parts.push(...f.parts)
      last.right = Math.max(last.right, f.right)
      last.top = Math.min(last.top, f.top)
      last.bottom = Math.max(last.bottom, f.bottom)
      last.size = Math.max(last.size, f.size)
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

// --- 4-6. lines, reading order, paragraphs ------------------------------------------
export function extractLines(content: TextContent, vp: ViewportLike): PageLines {
  const rows = toRows(toFragments(content, vp))
  const rowPieces = rows.map(toPieces)
  const gutters = findGutters(rowPieces, 0, vp.width)

  const columnOf = (p: Rect): number => {
    for (const g of gutters) if (p.left < g && p.right > g) return -1 // spans a gutter
    return gutters.filter((g) => g <= p.left).length
  }

  // 4. Merge pieces of the same row & column into one line.
  type Draft = Frag & { col: number }
  const draftRows: Draft[][] = rowPieces.map((pieces) => {
    const spans = pieces.some((p) => columnOf(p) === -1)
    const out: Draft[] = []
    for (const p of pieces) {
      const col = spans ? -1 : columnOf(p)
      const last = out[out.length - 1]
      if (last && last.col === col) {
        last.text += ' ' + p.text
        last.parts.push(...p.parts)
        last.right = Math.max(last.right, p.right)
        last.top = Math.min(last.top, p.top)
        last.bottom = Math.max(last.bottom, p.bottom)
        last.size = Math.max(last.size, p.size)
      } else {
        out.push({ ...p, col })
      }
    }
    return out
  })

  // 5. Reading order: walk rows top to bottom. Column lines are collected and
  // emitted column by column whenever a full-width line (or the page end) comes.
  const ordered: Draft[][] = [] // groups ("bands"), each one column's run of lines
  let pending = new Map<number, Draft[]>()
  const flush = (): void => {
    for (const col of [...pending.keys()].sort((a, b) => a - b)) ordered.push(pending.get(col)!)
    pending = new Map()
  }
  for (const row of draftRows) {
    if (row.some((l) => l.col === -1)) {
      flush()
      ordered.push(row)
    } else {
      for (const l of row) {
        if (!pending.has(l.col)) pending.set(l.col, [])
        pending.get(l.col)!.push(l)
      }
    }
  }
  flush()

  // Column extent for each band: the left/right edge most lines share (exact for
  // justified text), so headers and page numbers in the margin don't widen it.
  const lines: Line[] = []
  for (const [block, band] of ordered.entries()) {
    const maxWidth = Math.max(...band.map((l) => l.right - l.left))
    const body = band.filter((l) => l.right - l.left >= maxWidth * 0.5)
    const colLeft = mostCommon(body.map((l) => l.left)) ?? Math.min(...body.map((l) => l.left))
    const colRight = mostCommon(body.map((l) => l.right)) ?? Math.max(...body.map((l) => l.right))
    for (const l of band) {
      const { text, spans } = composeText(l.parts)
      lines.push({
        text,
        spans,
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
      })
    }
  }

  // 6. Paragraph starts.
  const pitches: number[] = []
  for (let i = 1; i < lines.length; i++) {
    const d = lines[i].top - lines[i - 1].top
    if (d > 0 && d < lines[i].size * 3) pitches.push(d)
  }
  const pitch = median(pitches) || 14
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    const prev = lines[i - 1]
    if (!prev || prev.block !== l.block || l.top < prev.top) {
      l.paraStart = true // first line of the page or of a new column
      continue
    }
    const isIndented = (x: Line): boolean => x.left - x.colLeft > 0.7 * x.size
    const bigGap = l.top - prev.top > pitch * 1.45
    const fontChange = Math.abs(l.size - prev.size) > 0.15 * Math.max(l.size, prev.size)
    // A run of indented lines (code listing, block quote) is one block, even
    // though its lines are short.
    const inIndentedBlock = isIndented(l) && isIndented(prev)
    const indentStart = isIndented(l) && prev.left - prev.colLeft < 0.3 * prev.size
    const prevShort = prev.right < prev.colRight - 3 * prev.size
    l.paraStart = bigGap || fontChange || (!inIndentedBlock && (indentStart || prevShort))
  }

  return { width: vp.width, height: vp.height, lines }
}
