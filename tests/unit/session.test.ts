import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type Anthropic from '@anthropic-ai/sdk'
import type { Anchor } from '../../src/shared/api'

vi.mock('electron', () => import('./electronStub'))

const { app } = await import('./electronStub')
const session = await import('../../src/main/session')
const memory = await import('../../src/main/memory')
const { getDb } = await import('../../src/main/db')

const text = (m: { content?: unknown }): string => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))

describe('pageRange', () => {
  it('names one page, a run, or a list', () => {
    expect(session.pageRange([5])).toBe('page 5')
    expect(session.pageRange([7, 5, 6, 6])).toBe('pages 5–7')
    expect(session.pageRange([9, 3])).toBe('pages 3, 9')
  })
})

describe('old per-passage threads', () => {
  const books = join(app.getPath('userData'), 'books')
  const write = (bookId: string, body: string): string => {
    mkdirSync(books, { recursive: true })
    const file = join(books, `${bookId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)
    writeFileSync(file, body)
    return file
  }

  it('are imported once, oldest first, as questions about their passage', () => {
    const bookId = 'legacy/one'
    const rects = [{ page: 2, x: 0, y: 0, w: 1, h: 0.1 }]
    const file = write(bookId, JSON.stringify({
      threads: [
        { createdAt: 20, anchor: { page: 3, text: 'Later passage', rects }, messages: [{ role: 'user', text: 'Q later' }, { role: 'assistant', text: '', error: 'Network' }] },
        { createdAt: 10, anchor: { page: 2, text: 'First passage', rects }, messages: [{ role: 'user', text: 'Q first', action: 'explain' }, { role: 'assistant', text: 'A first' }] },
        { createdAt: 5, anchor: { page: 1, text: 'Empty', rects }, messages: [] }
      ]
    }))
    const turns = session.loadTurns(bookId)
    expect(turns.map((t) => [t.role, t.text, t.error ?? null])).toEqual([
      ['user', 'Q first', null], ['assistant', 'A first', null], ['user', 'Q later', null], ['assistant', '', 'Network']
    ])
    expect(turns[0]).toMatchObject({ action: 'explain', anchor: { kind: 'selection', pages: [2], text: 'First passage', rects } })
    const sent = session.apiMessages(bookId, Number.MAX_SAFE_INTEGER)
    expect(text(sent[0]!)).toBe('I selected this passage on page 2:\n<passage>\nFirst passage\n</passage>\n\nQ first')
    expect(existsSync(file)).toBe(false)
    expect(existsSync(`${file}.imported`)).toBe(true)
  })

  it('stay put when unreadable, or are just set aside if the book already has a conversation', () => {
    const broken = write('legacy-broken', '{ not json')
    expect(session.loadTurns('legacy-broken')).toEqual([])
    expect(existsSync(broken)).toBe(true) // another try next time

    session.insertTurn('legacy-busy', { role: 'user', text: 'already here' })
    const busy = write('legacy-busy', JSON.stringify({ threads: [{ createdAt: 1, anchor: { page: 1, text: 'x', rects: [] }, messages: [{ role: 'user', text: 'old' }] }] }))
    expect(session.loadTurns('legacy-busy').map((t) => t.text)).toEqual(['already here'])
    expect(existsSync(`${busy}.imported`)).toBe(true)
  })
})

describe('side threads', () => {
  const passage: Anchor = { kind: 'selection', pages: [12], text: 'Caches exploit locality.' }

  it('get a header naming the root question: answer above while live, quoted once compacted', async () => {
    const bookId = 'thread-book'
    const root = session.insertTurn(bookId, { role: 'user', text: 'Why caches?', content: 'Why caches? (with page)', anchor: passage })
    session.finishAnswer(session.insertTurn(bookId, { role: 'assistant' }), 'Because of locality.')
    session.insertTurn(bookId, { role: 'user', text: 'Follow-up 1', threadId: root, anchor: passage })
    session.finishAnswer(session.insertTurn(bookId, { role: 'assistant', threadId: root }), 'Temporal and spatial.')
    expect(session.threadRoot(bookId, root)).toMatchObject({ text: 'Why caches?' })

    const live = session.apiMessages(bookId, Number.MAX_SAFE_INTEGER, root)
    const header = text(live[2]!)
    expect(header).toContain('Their earlier question (about the passage on page 12): "Why caches?"')
    expect(header).toContain('Your answer to it is in the conversation above.')
    expect(live.slice(3).map(text)).toEqual(['Follow-up 1', 'Temporal and spatial.'])
    expect(session.apiMessages(bookId, Number.MAX_SAFE_INTEGER).map(text)).toEqual(['Why caches? (with page)', 'Because of locality.'])

    // Compact the root (and its thread with it); a newer main question stays live.
    session.insertTurn(bookId, { role: 'user', text: 'Next', anchor: { kind: 'view', pages: [13] } })
    session.finishAnswer(session.insertTurn(bookId, { role: 'assistant' }), 'Next answer.')
    const client = {
      beta: { messages: { create: async (p: { messages: { content: string }[] }) => ({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ notes: [...p.messages[0]!.content.matchAll(/<group key="([^"]+)"/g)].map((m) => ({ key: m[1], note: 'n' })), summary: 'S' }) }]
      }) } }
    } as unknown as Anthropic
    await memory.compactExchanges(client, 'm', bookId, 't', memory.selectForManual(bookId, { streaming: new Set() }))
    const after = session.apiMessages(bookId, Number.MAX_SAFE_INTEGER, root)
    expect(text(after[0]!)).toContain('<conversation_summary>')
    const header2 = text(after.find((m) => text(m).includes('<side_thread>'))!)
    expect(header2).toContain('Your answer back then:\n<earlier_answer>\nBecause of locality.\n</earlier_answer>')
    expect(header2).toContain('Earlier messages in this thread were saved to memory notes')
  })

  it('without a place, or with a failed root answer, the header says less', () => {
    const bookId = 'thread-plain'
    const root = session.insertTurn(bookId, { role: 'user', text: 'Hmm?' })
    session.finishAnswer(session.insertTurn(bookId, { role: 'assistant' }), '', 'failed')
    getDb().prepare('UPDATE turns SET in_window = 0 WHERE book_id = ?').run(bookId)
    const header = text(session.apiMessages(bookId, Number.MAX_SAFE_INTEGER, root).at(-1)!)
    expect(header).toContain('Their earlier question: "Hmm?"')
    expect(header).not.toContain('Your answer')
  })
})
