import { describe, expect, it, vi } from 'vitest'
import type Anthropic from '@anthropic-ai/sdk'
import type { Anchor } from '../../src/shared/api'

vi.mock('electron', () => import('./electronStub'))

const memory = await import('../../src/main/memory')
const session = await import('../../src/main/session')

let n = 0
const book = (): string => `mem-book-${++n}`
const passage: Anchor = { kind: 'selection', pages: [4], text: 'Virtual <memory> is an illusion.', rects: [{ page: 4, x: 0.1, y: 0.1, w: 0.4, h: 0.02 }] }
const view = (...pages: number[]): Anchor => ({ kind: 'view', pages })
const keep = { streaming: new Set<number>() }

/** Store a question and its answer ('' = the answer failed). Returns the question's id. */
function exchange(bookId: string, anchor: Anchor, question: string, answer: string, threadId?: number): number {
  const q = session.insertTurn(bookId, { role: 'user', text: question, content: `<page>…</page>\n${question}`, anchor, ...(threadId ? { threadId } : {}) })
  const a = session.insertTurn(bookId, { role: 'assistant', ...(threadId ? { threadId } : {}) })
  session.finishAnswer(a, answer, answer ? undefined : 'failed')
  return q
}

/** A stand-in client: records the prompt, answers one note per group (or leaves some out). */
function summarizer(opts: { skip?: string; stop?: string } = {}) {
  const prompts: string[] = []
  const client = {
    beta: {
      messages: {
        create: async (params: { messages: { content: string }[] }) => {
          const prompt = params.messages[0]!.content
          prompts.push(prompt)
          const keys = [...prompt.matchAll(/<group key="([^"]+)"/g)].map((m) => m[1]!).filter((k) => k !== opts.skip)
          const out = { notes: keys.map((key) => ({ key, note: ` note ${prompts.length} for ${key} ` })), summary: ` summary ${prompts.length} ` }
          return { stop_reason: opts.stop ?? 'end_turn', content: [{ type: 'text', text: JSON.stringify(out) }] }
        }
      }
    }
  }
  return { client: client as unknown as Anthropic, prompts }
}

describe('compaction: notes per place, recall, merging', () => {
  it('groups by place, merges into existing notes, retires turns, and updates the summary', async () => {
    const bookId = book()
    const q1 = exchange(bookId, passage, 'What is virtual memory?', 'An **illusion** of private memory.')
    exchange(bookId, view(5, 6), 'Summarize these pages', 'Pages 5–6 cover paging.')
    exchange(bookId, view(7), 'please fail', '') // failed: retired, no note
    exchange(bookId, passage, 'Follow-up on it', 'It maps addresses.', q1) // a thread on q1
    exchange(bookId, view(9), 'Latest question', 'Still live.')

    const picked = memory.selectForManual(bookId, keep)
    expect(picked.map((e) => e.question.text)).toEqual(['What is virtual memory?', 'Summarize these pages', 'please fail', 'Follow-up on it'])
    const { client, prompts } = summarizer()
    expect(await memory.compactExchanges(client, 'm', bookId, 'CS:<APP>', picked)).toBe(2)

    const prompt = prompts[0]!
    expect(prompt).toContain('<book title="CS:‹APP›">')
    expect(prompt).toContain('<conversation_summary>(none yet)</conversation_summary>')
    expect(prompt).toContain('<passage>Virtual ‹memory› is an illusion.</passage>')
    expect(prompt).toMatch(/<exchange kind="follow-up">\n<question>Follow-up on it<\/question>/)
    expect(prompt).not.toContain('please fail')
    expect(prompt).not.toContain('<page>') // questions as typed, never the injected content
    expect(memory.sessionSummary(bookId)).toBe('summary 1')
    const live = session.loadTurns(bookId).filter((t) => t.inWindow).map((t) => t.text)
    expect(live).toEqual(['Latest question', 'Still live.'])

    // Back on the passage: its note is recalled; a second compaction merges into it.
    const recalled = memory.recallFor(bookId, passage)
    expect(recalled[0]).toMatchObject({ pages: [4], note: expect.stringMatching(/^note 1 for passage:4:/) })
    expect(memory.memoryBlock(recalled)).toContain('note 1 for passage:4:')
    exchange(bookId, passage, 'Once more about it', 'Sure.')
    exchange(bookId, view(10), 'Newest', 'Live.')
    const again = summarizer()
    await memory.compactExchanges(again.client, 'm', bookId, 'CS:APP', memory.selectForManual(bookId, keep))
    expect(again.prompts[0]).toContain('<conversation_summary>\nsummary 1\n</conversation_summary>')
    expect(again.prompts[0]).toMatch(/<existing_note>\nnote 1 for passage:4:[^\n]*\n<\/existing_note>/)
  })

})

describe('compaction: failures and what is kept', () => {
  it('changes nothing when a note is missing or the summarizer stops early', async () => {
    const bookId = book()
    exchange(bookId, passage, 'Q1', 'A1')
    exchange(bookId, view(2), 'Q2', 'A2')
    const picked = memory.selectForManual(bookId, keep)
    const key = memory.anchorKey(passage).key
    await expect(memory.compactExchanges(summarizer({ skip: key }).client, 'm', bookId, 't', picked)).rejects.toThrow(`No note came back for ${key}.`)
    await expect(memory.compactExchanges(summarizer({ stop: 'refusal' }).client, 'm', bookId, 't', picked)).rejects.toThrow(/declined/)
    await expect(memory.compactExchanges(summarizer({ stop: 'max_tokens' }).client, 'm', bookId, 't', picked)).rejects.toThrow(/cut off/)
    expect(session.loadTurns(bookId).every((t) => t.inWindow)).toBe(true)
    expect(memory.sessionSummary(bookId)).toBeNull()
  })

  it('only retires failed questions when nothing was answered', async () => {
    const bookId = book()
    exchange(bookId, view(1), 'broken', '')
    exchange(bookId, view(1), 'latest', 'ok')
    const { client, prompts } = summarizer()
    expect(await memory.compactExchanges(client, 'm', bookId, 't', memory.selectForManual(bookId, keep))).toBe(0)
    expect(prompts).toHaveLength(0)
    expect(session.loadTurns(bookId).filter((t) => t.inWindow).map((t) => t.text)).toEqual(['latest', 'ok'])
  })

  it('auto keeps the last two exchanges and whatever else fits', () => {
    const bookId = book()
    for (let i = 1; i <= 4; i++) exchange(bookId, view(i), `Q${i}`, `A${i}`)
    // KEEP_CHARS defaults to 160000 characters: all four fit.
    expect(memory.selectForAuto(bookId, keep)).toEqual([])
    expect(memory.selectForManual(bookId, keep).map((e) => e.question.text)).toEqual(['Q1', 'Q2', 'Q3'])
  })
})
