// "Units" are what the ruler steps through: lines, sentences or paragraphs.
//
// A sentence can start and end in the middle of a line, so a unit is a list of
// rows: which line, and the x range on that line the unit covers.
//
// Sentence splitting uses Intl.Segmenter, the sentence splitter built into the
// browser (it knows Unicode's sentence rules). On top of that we fix the usual
// trouble spots: abbreviations like "e.g." and tiny fragments like "(1)".

import { xAtOffset, type Line, type PageLines } from './lines'

export type StepMode = 'line' | 'sentence' | 'paragraph'

interface UnitRow {
  line: number // index into PageLines.lines
  x0: number
  x1: number
}

export interface Unit {
  rows: UnitRow[]
  /** First unit of a paragraph (for paragraph jumps). */
  paraStart: boolean
  text: string
}

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' })

// A "sentence" ending in one of these is probably an abbreviation, not a real end.
const ABBREVIATION = /\b(e\.g|i\.e|etc|cf|vs|viz|al|approx|Fig|Figs|Sec|Secs|Eq|Eqs|Ch|Chap|Vol|No|pp|p|Dr|Mr|Mrs|Ms|Prof|Inc|Ltd|Jr|Sr|St)\.\s*$/i

/** A whole line as a row. */
const wholeLine = (lines: Line[], i: number): UnitRow => ({ line: i, x0: lines[i].left, x1: lines[i].right })

/** Line indexes per paragraph: a new one at each paragraph start or block change. */
function paragraphsOf(lines: Line[]): number[][] {
  const paragraphs: number[][] = []
  lines.forEach((l, i) => {
    const prev = lines[i - 1]
    if (!prev || l.paraStart || prev.block !== l.block) paragraphs.push([])
    paragraphs[paragraphs.length - 1].push(i)
  })
  return paragraphs
}

/** A paragraph's lines joined into one string, with where each line starts in it. */
function joinLines(lines: Line[], para: number[]): { text: string; starts: number[] } {
  let text = ''
  const starts: number[] = []
  for (const i of para) {
    if (text && !text.endsWith('-')) text += ' ' // a trailing hyphen joins the word: "applica-tion"
    starts.push(text.length)
    text += lines[i].text
  }
  return { text, starts }
}

/** Sentence ranges in `text`, with the usual false splits merged back: after an
 *  abbreviation, tiny fragments like "(1)", and "sentences" starting in lowercase. */
export function sentenceRanges(text: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = []
  for (const { segment, index } of segmenter.segment(text)) {
    const start = index + (segment.length - segment.trimStart().length)
    const end = index + segment.trimEnd().length
    if (end <= start) continue
    const prev = ranges[ranges.length - 1]
    const piece = text.slice(start, end)
    const prevText = prev ? text.slice(prev.start, prev.end) : ''
    const falseSplit = ABBREVIATION.test(prevText) || piece.length < 4 || /^[a-z(,;]/.test(piece) || prevText.length < 4
    if (prev && falseSplit) prev.end = end
    else ranges.push({ start, end })
  }
  return ranges
}

/** Where a range of the joined paragraph text falls on each of its lines. */
function rowsFor(range: { start: number; end: number }, lines: Line[], para: number[], starts: number[]): UnitRow[] {
  const rows: UnitRow[] = []
  para.forEach((lineIndex, j) => {
    const line = lines[lineIndex]
    const ls = starts[j]
    const le = ls + line.text.length
    if (range.end <= ls || range.start >= le) return
    const a = Math.max(range.start, ls) - ls
    const b = Math.min(range.end, le) - ls
    rows.push({
      line: lineIndex,
      x0: a === 0 ? line.left : xAtOffset(line, a),
      x1: b >= line.text.length ? line.right : xAtOffset(line, b)
    })
  })
  return rows
}

const indented = (l: Line): boolean => l.left - l.colLeft > 0.7 * l.size

/** A paragraph's sentences. Code listings and other indented blocks go line by
 *  line instead: sentences make no sense there. */
function sentencesOf(lines: Line[], para: number[]): Unit[] {
  if (para.length > 1 && para.every((i) => indented(lines[i]))) {
    return para.map((i, k) => ({ rows: [wholeLine(lines, i)], paraStart: k === 0, text: lines[i].text }))
  }
  const { text, starts } = joinLines(lines, para)
  return sentenceRanges(text)
    .map((r, k) => ({ rows: rowsFor(r, lines, para, starts), paraStart: k === 0, text: text.slice(r.start, r.end) }))
    .filter((u) => u.rows.length > 0)
}

export function buildUnits(pl: PageLines, mode: StepMode): Unit[] {
  const { lines } = pl
  if (mode === 'line') return lines.map((l, i) => ({ rows: [wholeLine(lines, i)], paraStart: l.paraStart, text: l.text }))
  const paragraphs = paragraphsOf(lines)
  if (mode === 'sentence') return paragraphs.flatMap((para) => sentencesOf(lines, para))
  return paragraphs.map((para) => ({
    rows: para.map((i) => wholeLine(lines, i)),
    paraStart: true,
    text: para.map((i) => lines[i].text).join(' ')
  }))
}
