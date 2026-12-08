import { describe, expect, it } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { presetScale, typicalPageSize } from '../../src/renderer/src/zoom'

// A fake document: just page sizes, in PDF points.
function doc(sizes: [number, number][]): PDFDocumentProxy {
  return {
    numPages: sizes.length,
    getPage: async (n: number) => ({ getViewport: () => ({ width: sizes[n - 1][0], height: sizes[n - 1][1] }) })
  } as unknown as PDFDocumentProxy
}

describe('typicalPageSize', () => {
  it('ignores a small cover: the most common size wins', async () => {
    expect(await typicalPageSize(doc([[300, 400], ...Array(9).fill([612, 792])]))).toEqual({ width: 612, height: 792 })
  })

  it('breaks a tie with the larger page, so it still fits', async () => {
    expect(await typicalPageSize(doc([[300, 400], [612, 792]]))).toEqual({ width: 612, height: 792 })
  })

  it('samples long books instead of reading every page', async () => {
    const pages: [number, number][] = Array(1000).fill([500, 700])
    let read = 0
    const big = doc(pages)
    const getPage = big.getPage.bind(big)
    big.getPage = (n: number) => {
      read++
      return getPage(n)
    }
    expect(await typicalPageSize(big)).toEqual({ width: 500, height: 700 })
    expect(read).toBeLessThanOrEqual(40)
  })
})

describe('presetScale', () => {
  // 600pt wide = 800 CSS px at 100%; 750pt tall = 1000 CSS px.
  const page = { width: 600, height: 750 }

  it('fit width fills the visible width', () => {
    expect(presetScale('page-width', page, { clientWidth: 800, clientHeight: 500 }, 1)).toBeCloseTo(1)
  })

  it('two pages per row share the width, minus the hairline between them', () => {
    expect(presetScale('page-width', page, { clientWidth: 1601, clientHeight: 500 }, 2)).toBeCloseTo(1)
  })

  it('fit page also fits the height', () => {
    expect(presetScale('page-fit', page, { clientWidth: 800, clientHeight: 500 }, 1)).toBeCloseTo(0.5)
    expect(presetScale('page-fit', page, { clientWidth: 400, clientHeight: 5000 }, 1)).toBeCloseTo(0.5)
  })
})
