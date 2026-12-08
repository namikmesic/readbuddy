import { describe, expect, it } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { BookText } from '../../src/renderer/src/ai/bookText'

type Item = { title: string; dest: unknown; items?: Item[] }

// A fake document with a table of contents. Destinations come in the shapes PDF.js
// uses: a named destination (string), or an explicit one whose first element is a
// page reference object or a 0-based page index.
function book(outline: Item[] | null | (() => never)): BookText {
  const refs = new Map<object, number>()
  const ref = (pageIndex: number): object => {
    const r = { num: pageIndex }
    refs.set(r, pageIndex)
    return r
  }
  const named: Record<string, unknown[]> = { intro: [ref(0)], broken: [] }
  const doc = {
    getOutline: async () => (typeof outline === 'function' ? outline() : outline),
    getDestination: async (name: string) => named[name] ?? null,
    getPageIndex: async (r: object) => {
      const i = refs.get(r)
      if (i === undefined) throw new Error('bad ref')
      return i
    }
  }
  return new BookText(doc as unknown as PDFDocumentProxy)
}

describe('BookText.chapter', () => {
  it('names the chapter and section a page is in, from any kind of destination', async () => {
    const text = book([
      { title: ' Introduction ', dest: 'intro' },
      {
        title: 'Chapter 1',
        dest: [4],
        items: [
          { title: '1.1 Bits', dest: [4] },
          { title: '1.2 Bytes', dest: [{ unknown: true }] }, // unresolvable: skipped
          { title: '1.3 Words', dest: [9] }
        ]
      },
      { title: 'Broken', dest: 'broken' },
      { title: 'Missing', dest: 'nowhere' }
    ])
    expect(await text.chapter(1)).toBe('Introduction')
    expect(await text.chapter(5)).toBe('Chapter 1 › 1.1 Bits')
    expect(await text.chapter(8)).toBe('Chapter 1 › 1.1 Bits')
    expect(await text.chapter(12)).toBe('Chapter 1 › 1.3 Words')
  })

  it('a page before the first entry has no chapter', async () => {
    expect(await book([{ title: 'Late', dest: [5] }]).chapter(2)).toBeUndefined()
  })

  it('no table of contents, or an unreadable one: no chapter', async () => {
    expect(await book(null).chapter(3)).toBeUndefined()
    expect(
      await book(() => {
        throw new Error('corrupt')
      }).chapter(3)
    ).toBeUndefined()
  })
})
