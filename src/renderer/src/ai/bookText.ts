// Text of the book around a passage, for giving Claude context.
//
// We reuse the ruler's line finder (ruler/lines.ts), so the text comes out in
// reading order (columns!) with paragraph breaks, instead of PDF.js's raw
// fragment order.

import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { AskRequest } from '../../../shared/api'
import { extractLines } from '../ruler/lines'

interface OutlineEntry {
  path: string[] // e.g. ["Chapter 1 A Tour of Computer Systems", "1.10 Summary"]
  page: number
}

export class BookText {
  private pages = new Map<number, Promise<string>>()
  private outline: Promise<OutlineEntry[]> | null = null

  constructor(private readonly doc: PDFDocumentProxy) {}

  /** One page as plain text: lines in reading order, a blank line between paragraphs. */
  pageText(page: number): Promise<string> {
    let text = this.pages.get(page)
    if (!text) {
      text = this.doc.getPage(page).then(async (p) => {
        const { lines } = extractLines(await p.getTextContent(), p.getViewport({ scale: 1 }))
        return lines
          .map((l, i) => (i > 0 && l.paraStart ? `\n${l.text}` : l.text))
          .join('\n')
          .trim()
      })
      this.pages.set(page, text)
      // Don't cache a failure: the next question tries again.
      text.catch(() => this.pages.delete(page))
    }
    return text
  }

  /** What goes along with a question: the text of `pages`, and the chapter it was asked in (at page `at`). */
  async forQuestion(pages: number[], at: number): Promise<{ pages: AskRequest['pages']; chapter: string | undefined }> {
    const [texts, chapter] = await Promise.all([Promise.all(pages.map((page) => this.pageText(page))), this.chapter(at)])
    return { pages: pages.map((page, i) => ({ page, text: texts[i] })), chapter }
  }

  /** "Chapter › Section" for a page, from the PDF's table of contents (if it has one). */
  async chapter(page: number): Promise<string | undefined> {
    const entries = await (this.outline ??= this.loadOutline())
    let best: OutlineEntry | undefined
    for (const e of entries) {
      // The last entry starting on or before this page; later (deeper) entries win ties.
      if (e.page <= page && (!best || e.page >= best.page)) best = e
    }
    return best?.path.slice(0, 2).join(' › ')
  }

  private async loadOutline(): Promise<OutlineEntry[]> {
    const out: OutlineEntry[] = []
    type Item = { title: string; dest: unknown; items?: Item[] }
    const walk = async (items: Item[], parents: string[]): Promise<void> => {
      for (const item of items) {
        const path = [...parents, item.title.trim()]
        const page = await this.pageOf(item.dest)
        if (page) out.push({ path, page })
        if (item.items?.length) await walk(item.items, path)
      }
    }
    try {
      await walk(((await this.doc.getOutline()) ?? []) as Item[], [])
    } catch {
      // No usable table of contents: answers just won't mention the chapter.
    }
    return out
  }

  /** Resolve an outline destination to a 1-based page number. */
  private async pageOf(dest: unknown): Promise<number | null> {
    try {
      const explicit = typeof dest === 'string' ? await this.doc.getDestination(dest) : dest
      if (!Array.isArray(explicit) || explicit.length === 0) return null
      const target = explicit[0]
      if (typeof target === 'number') return target + 1
      return (await this.doc.getPageIndex(target)) + 1
    } catch {
      return null
    }
  }
}
