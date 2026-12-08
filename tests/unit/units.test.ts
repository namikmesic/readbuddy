import { describe, expect, it } from 'vitest'
import type { Line, PageLines } from '../../src/renderer/src/ruler/lines'
import { buildUnits, sentenceRanges } from '../../src/renderer/src/ruler/units'

const split = (text: string): string[] => sentenceRanges(text).map((r) => text.slice(r.start, r.end))

describe('sentenceRanges', () => {
  it('splits at sentence ends', () => {
    expect(split('The kernel runs. Then a process starts. It ends.')).toEqual(['The kernel runs.', 'Then a process starts.', 'It ends.'])
  })

  it('keeps abbreviations, tiny fragments and lowercase starts with their sentence', () => {
    expect(split('See e.g. Fig. 3 for the layout. Next one here.')).toEqual(['See e.g. Fig. 3 for the layout.', 'Next one here.'])
    expect(split('First claim. (1) Second claim here.')).toEqual(['First claim. (1) Second claim here.'])
    expect(split('Ok. Then more text here.')).toEqual(['Ok. Then more text here.'])
  })

  it('no text, no sentences', () => {
    expect(split('   ')).toEqual([])
  })
})

// Lines with a plain 6-units-per-character layout, so x positions are easy to check.
function line(text: string, extra: Partial<Line> = {}): Line {
  const left = extra.left ?? 0
  const right = left + text.length * 6
  return {
    text,
    spans: [{ start: 0, end: text.length, left, right }],
    size: 10,
    left,
    right,
    top: 0,
    bottom: 10,
    colLeft: 0,
    colRight: 600,
    block: 0,
    paraStart: false,
    ...extra
  }
}

const page = (lines: Line[]): PageLines => ({ width: 600, height: 800, lines })

describe('buildUnits', () => {
  const lines = [
    line('One sentence here. Another sen-', { paraStart: true }),
    line('tence follows.'),
    line('New paragraph starts here.', { paraStart: true })
  ]

  it('line mode: one unit per line', () => {
    const units = buildUnits(page(lines), 'line')
    expect(units.map((u) => u.text)).toEqual(lines.map((l) => l.text))
    expect(units.map((u) => u.paraStart)).toEqual([true, false, true])
  })

  it('paragraph mode: lines grouped by paragraph start', () => {
    const units = buildUnits(page(lines), 'paragraph')
    expect(units.map((u) => u.rows.map((r) => r.line))).toEqual([[0, 1], [2]])
    expect(units.every((u) => u.paraStart)).toBe(true)
  })

  it('a new block (column) starts a new paragraph too', () => {
    const units = buildUnits(page([line('Left column text.', { paraStart: true }), line('Right column text.', { block: 1 })]), 'paragraph')
    expect(units).toHaveLength(2)
  })

  it('sentence mode: sentences across lines, hyphenated words joined, mid-line starts', () => {
    const units = buildUnits(page(lines), 'sentence')
    expect(units.map((u) => u.text)).toEqual(['One sentence here.', 'Another sen-tence follows.', 'New paragraph starts here.'])
    expect(units.map((u) => u.paraStart)).toEqual([true, false, true])
    // The second sentence starts mid-line 0 and runs onto line 1.
    const [, second] = units
    expect(second.rows.map((r) => r.line)).toEqual([0, 1])
    expect(second.rows[0].x0).toBeGreaterThan(lines[0].left)
    expect(second.rows[0].x1).toBe(lines[0].right)
    expect(second.rows[1]).toEqual({ line: 1, x0: lines[1].left, x1: lines[1].right })
  })

  it('indented blocks (code) go line by line, not by sentence', () => {
    const code = [line('if (x) {', { left: 40, paraStart: true }), line('return y. Then z.', { left: 40 })]
    const units = buildUnits(page(code), 'sentence')
    expect(units.map((u) => u.text)).toEqual(['if (x) {', 'return y. Then z.'])
    expect(units.map((u) => u.paraStart)).toEqual([true, false])
  })
})
