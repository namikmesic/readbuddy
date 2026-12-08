import { describe, expect, it } from 'vitest'
import type { TextContent } from 'pdfjs-dist/types/src/display/api'
import { extractLines, xAtOffset, type Line } from '../../src/renderer/src/ruler/lines'

// Synthetic PDF.js text content. PDF coordinates have y going UP from the page bottom;
// the viewport flips them (like PDF.js's own viewport at scale 1).
const W = 600
const H = 800
const vp = { width: W, height: H, transform: [1, 0, 0, -1, 0, H] }

interface Frag {
  str: string
  x: number
  /** Baseline, measured from the TOP of the page (easier to read in tests). */
  y: number
  size?: number
  width?: number
  font?: string
  /** Rotation in radians (margin text). */
  angle?: number
}

function content(frags: Frag[], styles: TextContent['styles'] = {}): TextContent {
  const items = frags.map(({ str, x, y, size = 10, width, font = 'f1', angle = 0 }) => ({
    str,
    dir: 'ltr',
    width: width ?? str.length * size * 0.5,
    height: size,
    fontName: font,
    hasEOL: false,
    transform: [size * Math.cos(angle), size * Math.sin(angle), -size * Math.sin(angle), size * Math.cos(angle), x, H - y]
  }))
  return { items, styles: { f1: { ascent: 0.8, descent: -0.2, vertical: false, fontFamily: 'serif' }, ...styles }, lang: null } as unknown as TextContent
}

const texts = (lines: Line[]): string[] => lines.map((l) => l.text)

/** A column of `n` full lines at x, with 14-unit line pitch, starting at baseline y. */
function column(x: number, y: number, n: number, words = 'word word word word word word', width = 200): Frag[] {
  return Array.from({ length: n }, (_, i) => ({ str: `${words} ${i}`, x, y: y + i * 14, width }))
}

describe('extractLines: fragments to lines', () => {
  it('rebuilds lines from one fragment per word, in reading order', () => {
    const frags = ['Hello', 'there,', 'reader.'].map((str, i) => ({ str, x: 50 + i * 40, y: 100, width: 30 }))
    frags.push({ str: 'Second line', x: 50, y: 114, width: 80 })
    const { lines, width, height } = extractLines(content(frags.reverse()), vp)
    expect(texts(lines)).toEqual(['Hello there, reader.', 'Second line'])
    expect([width, height]).toEqual([W, H])
    expect(lines[0].top).toBeCloseTo(100 - 8) // baseline - ascent
    expect(lines[0].bottom).toBeCloseTo(100 + 2) // baseline - descent
  })

  it('joins touching fragments without adding a space', () => {
    const { lines } = extractLines(content([
      { str: 'Hyp', x: 50, y: 100, width: 15 },
      { str: 'hen', x: 65, y: 100, width: 15 }
    ]), vp)
    expect(texts(lines)).toEqual(['Hyphen'])
  })

  it('skips empty, tiny, rotated and non-text items', () => {
    const c = content([
      { str: 'Body text', x: 50, y: 100 },
      { str: '   ', x: 50, y: 120 },
      { str: 'tiny', x: 50, y: 140, size: 0.5 },
      { str: 'margin note', x: 10, y: 300, angle: Math.PI / 2 }
    ])
    ;(c.items as unknown[]).push({ type: 'beginMarkedContent', id: 'm1' })
    expect(texts(extractLines(c, vp).lines)).toEqual(['Body text'])
  })

  it('keeps a superscript footnote marker on its line', () => {
    const { lines } = extractLines(content([
      { str: 'A sentence with a footnote.', x: 50, y: 100, width: 150 },
      { str: '1', x: 201, y: 96, size: 6, width: 3 }
    ]), vp)
    expect(texts(lines)).toEqual(['A sentence with a footnote. 1'])
  })

})

describe('extractLines: columns and reading order', () => {
  it('reads two columns one after the other, with a full-width title first', () => {
    const frags = [
      { str: 'A Title Across Both Columns Of The Page', x: 100, y: 60, width: 400, size: 14 },
      ...column(40, 100, 8, 'left left left left'),
      ...column(330, 100, 8, 'right right right right')
    ]
    const { lines } = extractLines(content(frags), vp)
    expect(lines[0].text).toBe('A Title Across Both Columns Of The Page')
    expect(texts(lines.slice(1, 9)).every((t) => t.startsWith('left'))).toBe(true)
    expect(texts(lines.slice(9)).every((t) => t.startsWith('right'))).toBe(true)
    expect(new Set(lines.map((l) => l.block)).size).toBe(3)
    // Each column's extent is its own.
    expect(lines[1].colLeft).toBe(40)
    expect(lines[9].colLeft).toBe(330)
  })

  it('finds three columns', () => {
    const frags = [...column(20, 100, 8, 'one', 150), ...column(220, 100, 8, 'two', 150), ...column(420, 100, 8, 'three', 150)]
    const { lines } = extractLines(content(frags), vp)
    expect(lines.map((l) => l.text.split(' ')[0])).toEqual([...Array(8).fill('one'), ...Array(8).fill('two'), ...Array(8).fill('three')])
  })

})

describe('extractLines: paragraph starts', () => {
  it('marks paragraph starts: indent, short previous line, big gap, font change', () => {
    const frags: Frag[] = [
      { str: 'First paragraph starts here and runs on', x: 50, y: 100, width: 300 },
      { str: 'and ends short.', x: 50, y: 114, width: 100 }, // short line -> next starts a paragraph
      { str: 'Second paragraph runs the full width of it', x: 50, y: 128, width: 300 },
      { str: 'Indented third paragraph starts on this line', x: 70, y: 142, width: 280 }, // indent
      { str: 'and continues to the full column width here', x: 50, y: 156, width: 300 },
      { str: 'After a big vertical gap a new paragraph is', x: 50, y: 200, width: 300 }, // gap
      { str: 'A Heading In Bigger Type', x: 50, y: 220, width: 300, size: 16 }, // font change
      { str: 'body text after the heading in normal size', x: 50, y: 240, width: 300 }
    ]
    const { lines } = extractLines(content(frags), vp)
    expect(lines.map((l) => l.paraStart)).toEqual([true, false, true, true, false, true, true, true])
  })

  it('keeps an indented block (code) as one paragraph', () => {
    const frags: Frag[] = [
      { str: 'Some text before the listing runs full width', x: 50, y: 100, width: 300 },
      { str: 'int main()', x: 80, y: 114, width: 60 },
      { str: '{', x: 80, y: 128, width: 6 },
      { str: 'return 0;', x: 90, y: 142, width: 54 },
      { str: '}', x: 80, y: 156, width: 6 }
    ]
    const { lines } = extractLines(content(frags), vp)
    expect(lines.map((l) => l.paraStart)).toEqual([true, true, false, false, false])
  })

})

describe('extractLines: column extents and odd input', () => {
  it('lets a heading sticking out of the column widen only itself', () => {
    const frags: Frag[] = [{ str: 'Outdented', x: 20, y: 86, width: 60 }, ...column(50, 100, 5, 'body', 300)]
    const { lines } = extractLines(content(frags), vp)
    expect(lines[0].colLeft).toBe(20)
    expect(lines[1].colLeft).toBe(50)
  })

  it('falls back to defaults for odd font metrics and missing widths', () => {
    const c = content(
      [{ str: 'Odd metrics', x: 50, y: 100, font: 'odd', width: 0 }],
      { odd: { ascent: 5, descent: -3, vertical: false, fontFamily: 'x' } }
    )
    const [line] = extractLines(c, vp).lines
    expect(line.top).toBeCloseTo(100 - 8) // ascent 5 is nonsense: 0.8 used
    expect(line.bottom).toBeCloseTo(100 + 4) // descent clamped to -0.4
    expect(line.right - line.left).toBeCloseTo('Odd metrics'.length * 10 * 0.5) // width estimated
  })

  it('handles an empty page', () => {
    expect(extractLines(content([]), vp).lines).toEqual([])
  })
})

describe('xAtOffset', () => {
  const [line] = extractLines(content([
    { str: 'Wide', x: 50, y: 100, width: 40 },
    { str: 'iii', x: 120, y: 100, width: 12 }
  ]), vp).lines

  it('maps offsets inside a fragment by glyph widths', () => {
    expect(line.text).toBe('Wide iii')
    expect(xAtOffset(line, 0)).toBe(50)
    expect(xAtOffset(line, 4)).toBe(90) // end of "Wide"
    const mid = xAtOffset(line, 1)
    expect(mid).toBeGreaterThan(50 + 40 / 4) // a W is wider than average
  })

  it('puts the gap between fragments at the next fragment, and past the end at the line end', () => {
    expect(xAtOffset(line, 5)).toBe(120)
    expect(xAtOffset(line, 99)).toBe(line.right)
  })

  it('weights every kind of glyph', () => {
    const [l] = extractLines(content([{ str: 'a I.f(m)Z -', x: 0, y: 100, width: 110 }]), vp).lines
    const xs = Array.from({ length: l.text.length + 1 }, (_, i) => xAtOffset(l, i))
    expect(xs).toEqual([...xs].sort((a, b) => a - b))
    expect(xs[xs.length - 1]).toBeCloseTo(110)
  })
})
