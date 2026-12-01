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

export interface UnitRow {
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

export function buildUnits(pl: PageLines, mode: StepMode): Unit[] {
  const { lines } = pl
  if (mode === 'line') {
    return lines.map((l, i) => ({
      rows: [{ line: i, x0: l.left, x1: l.right }],
      paraStart: l.paraStart,
      text: l.text
    }))
  }

  // Split into paragraphs: a new one at each paragraph start or block change.
  const paragraphs: number[][] = []
  lines.forEach((l, i) => {
    const prev = lines[i - 1]
    if (!prev || l.paraStart || prev.block !== l.block) paragraphs.push([])
    paragraphs[paragraphs.length - 1].push(i)
  })

  if (mode === 'paragraph') {
    return paragraphs.map((para) => ({
      rows: para.map((i) => ({ line: i, x0: lines[i].left, x1: lines[i].right })),
      paraStart: true,
      text: para.map((i) => lines[i].text).join(' ')
    }))
  }

  const units: Unit[] = []
  for (const para of paragraphs) {
    // Code listings and other indented blocks: sentences make no sense, go line by line.
    const indented = (l: Line): boolean => l.left - l.colLeft > 0.7 * l.size
    if (para.length > 1 && para.every((i) => indented(lines[i]))) {
      para.forEach((i, k) =>
        units.push({ rows: [{ line: i, x0: lines[i].left, x1: lines[i].right }], paraStart: k === 0, text: lines[i].text })
      )
      continue
    }

    // Join the paragraph's lines into one string, remembering where each line starts.
    let text = ''
    const starts: number[] = []
    for (const i of para) {
      if (text && !text.endsWith('-')) text += ' ' // a trailing hyphen joins the word: "applica-tion"
      starts.push(text.length)
      text += lines[i].text
    }

    // Sentence ranges, then merge the false splits.
    const ranges: { start: number; end: number }[] = []
    for (const seg of segmenter.segment(text)) {
      const raw = seg.segment
      const start = seg.index + (raw.length - raw.trimStart().length)
      const end = seg.index + raw.trimEnd().length
      if (end <= start) continue
      const prev = ranges[ranges.length - 1]
      const piece = text.slice(start, end)
      const prevText = prev ? text.slice(prev.start, prev.end) : ''
      const falseSplit =
        prev && (ABBREVIATION.test(prevText) || piece.length < 4 || /^[a-z(,;]/.test(piece) || prevText.length < 4)
      if (falseSplit) prev.end = end
      else ranges.push({ start, end })
    }

    // Map each sentence back onto lines and x positions.
    ranges.forEach((r, k) => {
      const rows: UnitRow[] = []
      para.forEach((lineIndex, j) => {
        const line = lines[lineIndex]
        const ls = starts[j]
        const le = ls + line.text.length
        if (r.end <= ls || r.start >= le) return
        const a = Math.max(r.start, ls) - ls
        const b = Math.min(r.end, le) - ls
        rows.push({
          line: lineIndex,
          x0: a === 0 ? line.left : xAtOffset(line, a),
          x1: b >= line.text.length ? line.right : xAtOffset(line, b)
        })
      })
      if (rows.length) units.push({ rows, paraStart: k === 0, text: text.slice(r.start, r.end) })
    })
  }
  return units
}
