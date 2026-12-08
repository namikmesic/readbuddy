import type { ElectronApplication, Page } from '@playwright/test'
import type { MessagesBody, FakeAnthropic } from './fakeAnthropic'
import { expect, test } from './fixtures'
import { KERNEL, lastText, menuCommand, messageTexts, selectText, send, waitForAnswers } from './helpers'

/** Two main questions, then two follow-ups in Q1's thread. Returns the first thread request. */
async function askInAThread(win: Page, fake: FakeAnthropic): Promise<MessagesBody> {
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await send(win, 'Q1 what does the kernel do?')
  await waitForAnswers(win, 1)
  await send(win, 'Q2 main question about the view')
  await waitForAnswers(win, 2)
  await expect(win.locator('.thread-link')).toHaveCount(2)

  await win.locator('.thread-link').first().click()
  await expect(win.locator('#thread-bar')).toBeVisible()
  await expect(win.locator('.thread-root')).toHaveCount(2)
  await expect(win.locator('#context-pill')).toContainText('¶ p. 1')
  await expect(win.locator('#chat-input')).toHaveAttribute('placeholder', 'Ask a follow-up…')
  const before = fake.asks().length
  await send(win, 'T1 follow-up: say more')
  await waitForAnswers(win, 2)
  const r = fake.asks()[before]!
  const msgs = messageTexts(r)
  const hdr = msgs.findIndex((m) => m.includes('<side_thread>'))
  expect(hdr).toBe(4) // the main conversation (2 exchanges), then the header
  expect(msgs[hdr]).toContain('Your answer to it is in the conversation above')
  expect(msgs[hdr]).toContain('Q1 what does the kernel do?')
  expect(msgs[hdr + 1]).toMatch(/T1 follow-up: say more$/)
  expect(msgs[hdr + 1]).not.toContain('<page number="1">') // already in the conversation
  expect(msgs[hdr + 1]).toContain('<passage>')
  await send(win, 'T2 another follow-up')
  await waitForAnswers(win, 3)
  // The second follow-up's request starts with the first one's, byte for byte (cache).
  const r2 = fake.asks()[before + 1]!
  expect(JSON.stringify(r2.messages.slice(0, r.messages.length))).toBe(JSON.stringify(r.messages))
  await expect(win.locator('#chat-messages .turn.user:not(.thread-root)')).toHaveCount(2)
  return r
}

/** Esc goes back; the main conversation never sees the thread. */
async function mainNeverSeesThread(win: Page, fake: FakeAnthropic, thread: MessagesBody): Promise<void> {
  await win.focus('#chat-input')
  await win.keyboard.press('Escape')
  await expect(win.locator('#thread-bar')).toBeHidden()
  await expect(win.locator('.thread-link').first()).toContainText('2 follow-ups')
  await expect(win.locator('#chat-messages .turn.user')).toHaveCount(2)
  const b3 = fake.asks().length
  await send(win, 'Q3 back in main')
  await waitForAnswers(win, 3)
  const m3 = messageTexts(fake.asks()[b3]!)
  expect(m3.some((m) => m.includes('<side_thread>') || m.includes('T1 follow-up'))).toBe(false)
  expect(JSON.stringify(fake.asks()[b3]!.messages.slice(0, 4))).toBe(JSON.stringify(thread.messages.slice(0, 4)))
}

/** Compacting keeps Q3; Q1, Q2 and Q1's thread go to memory, the thread grouped with its root. */
async function compactWithRoot(app: ElectronApplication, win: Page, fake: FakeAnthropic): Promise<void> {
  await menuCommand(app, 'ai-compact')
  await expect.poll(() => fake.summaries().length).toBe(1)
  await expect(win.locator('.memory-divider')).not.toHaveCount(0)
  const sp = lastText(fake.summaries()[0]!)
  expect(sp.match(/kind="follow-up"/g)).toHaveLength(2)
  expect(sp).toMatch(/<group key="passage:1:[^"]+"[^>]*>[\s\S]*Q1 what[\s\S]*T1 follow-up[\s\S]*T2 another[\s\S]*?<\/group>/)
}

/** A follow-up in a compacted thread: the header points at memory, the old follow-ups are gone. */
async function followUpAfterCompaction(win: Page, fake: FakeAnthropic): Promise<void> {
  await win.locator('.thread-link').first().click()
  await expect(win.locator('#chat-messages .turn.user.compacted:not(.thread-root)')).toHaveCount(2)
  const b4 = fake.asks().length
  await send(win, 'T3 after compaction')
  await expect.poll(() => fake.asks().length).toBe(b4 + 1)
  const m4 = messageTexts(fake.asks()[b4]!)
  const h4 = m4.find((m) => m.includes('<side_thread>'))!
  expect(h4).toContain('<earlier_answer>')
  expect(h4).toContain('saved to memory notes')
  expect(m4.at(-1)).toContain('<memory>')
  expect(m4.at(-1)).toContain('<page number="1">')
  expect(m4.some((m) => m.includes('T1 follow-up'))).toBe(false)
  await waitForAnswers(win, 4)
}

test('side threads: kept out of the main conversation, cache-friendly, compacted with their root', async ({ launch, fake }) => {
  const { app, win, errors, close } = await launch()
  const thread = await test.step('follow-ups in a thread', () => askInAThread(win, fake))
  await test.step('the main conversation never sees the thread', () => mainNeverSeesThread(win, fake, thread))
  await test.step('compaction groups the thread with its root', () => compactWithRoot(app, win, fake))
  await test.step('a follow-up after compaction', () => followUpAfterCompaction(win, fake))
  expect(errors).toEqual([])
  await close()

  await test.step('the thread survives a restart', async () => {
    const { win } = await launch()
    await win.keyboard.press('Control+j')
    await expect(win.locator('.thread-link').first()).toContainText('3 follow-ups')
  })
})

test('a thread stays on its root passage; other passages go to the main conversation', async ({ launch, fake, userData }) => {
  const { win, errors } = await launch()
  const spans = await win.locator('.page[data-page-number="1"] .textLayer span').allTextContents()
  const other = spans.find((t) => t.trim().length > 20 && !t.includes('kernel'))!
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await send(win, 'Root question')
  await waitForAnswers(win)
  await win.locator('.thread-link').first().click()
  await expect(win.locator('#context-pill')).toContainText(/^Follow-up on ¶ p. 1/)

  // Reading on in a thread: the follow-up also carries the pages now on screen.
  await win.evaluate(() => {
    const c = document.getElementById('viewerContainer')!
    c.scrollTop = (document.querySelector('.page[data-page-number="3"]') as HTMLElement).offsetTop
  })
  await expect(win.locator('#context-pill')).toContainText('on screen')
  await send(win, 'What about the code here?')
  await waitForAnswers(win, 2)
  const fq = lastText(fake.asks().at(-1)!)
  expect(fq).toContain("I'm now looking at")
  expect(fq).toContain('<page number="3">')
  await win.evaluate(() => (document.getElementById('viewerContainer')!.scrollTop = 0))
  // Wait for the scroll to land: a drag over text that's still moving selects something else.
  await expect(win.locator('.page[data-page-number="1"] .textLayer span', { hasText: KERNEL }).first()).toBeInViewport({ ratio: 1 })

  // The same passage stays in the thread; another one goes to main, keeping the draft.
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await expect(win.locator('#thread-bar')).toBeVisible()
  await win.fill('#chat-input', 'my draft')
  await selectText(win, other)
  await win.click('#ask-popover button[data-action="ask"]')
  await expect(win.locator('#thread-bar')).toBeHidden()
  await expect(win.locator('#chat-input')).toHaveValue('my draft')
  await expect(win.locator('#context-pill')).toContainText(other.trim().slice(0, 15))
  await win.press('#chat-input', 'Enter')
  await waitForAnswers(win, 2)
  const q = fake.asks().at(-1)!
  expect(JSON.stringify(q.messages)).not.toContain('<side_thread>')
  expect(lastText(q)).not.toContain("I'm now looking at")

  // The backend enforces it too: a thread question claiming another place is stored at the root's.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(`${userData}/readbuddy.db`, { readOnly: true })
  const root = db.prepare("SELECT id, book_id, anchor FROM turns WHERE role = 'user' AND thread_id IS NULL ORDER BY id LIMIT 1").get() as { id: number; book_id: string; anchor: string }
  await win.evaluate(async ({ bookId, threadId }) => {
    await window.readbuddy.ai.ask({ requestId: 'sneaky', bookId, book: { title: 'x' }, anchor: { kind: 'view', pages: [2] }, question: 'sneaky', pages: [], threadId })
  }, { bookId: root.book_id, threadId: root.id })
  await expect.poll(() => (db.prepare("SELECT anchor FROM turns WHERE text = 'sneaky'").get() as { anchor: string } | undefined)?.anchor).toBe(root.anchor)
  db.close()
  expect(errors).toEqual([])
})

test('tool steps work inside a thread and come back after a restart', async ({ launch, fake }) => {
  let { win, errors, close } = await launch()
  await win.keyboard.press('Control+j')
  await send(win, 'Main question')
  await waitForAnswers(win)
  await win.locator('.thread-link').first().click()
  await send(win, 'Add a note [[tools: find_notes {} ; add_note {"text":"From a thread","todo":false,"place":"question"}]]')
  await expect(win.locator('.tool-step.running')).not.toHaveCount(0)
  await waitForAnswers(win, 2)
  expect(fake.asks().at(-1)!.tools).toHaveLength(4)
  await expect(win.locator('.turn.msg.assistant').last().locator('.tool-step')).toHaveCount(1)
  await expect(win.locator('.turn.msg.assistant').last().locator('.note-change')).toHaveCount(1)
  await win.click('#thread-back')
  await win.locator('.thread-link').first().click()
  await expect(win.locator('.tool-step')).toHaveCount(1)
  await expect(win.locator('.note-change')).toHaveCount(1)
  expect(errors).toEqual([])
  await close()

  ;({ win } = await launch())
  await win.keyboard.press('Control+j')
  await win.locator('.thread-link').first().click()
  await expect(win.locator('.tool-step')).toHaveCount(1)
  await expect(win.locator('.note-change')).toHaveCount(1)
})

test('compaction never shows tool plumbing to the summarizer, and stops replaying tool answers', async ({ launch, fake }) => {
  const { app, win } = await launch()
  await win.keyboard.press('Control+j')
  await send(win, 'Make a note [[tools: add_note {"text":"Compact me","todo":false,"place":"page","page":1}]]')
  await waitForAnswers(win, 1)
  await send(win, 'Second')
  await waitForAnswers(win, 2)
  await menuCommand(app, 'ai-compact')
  await expect.poll(() => fake.summaries().length).toBe(1)
  const sum = JSON.stringify(fake.summaries()[0])
  expect(sum).not.toContain('tool_use')
  expect(sum).not.toContain('sig_round')
  await expect(win.locator('.compacted .note-change')).not.toHaveCount(0)
  await send(win, 'After compaction')
  await waitForAnswers(win, 3)
  expect(JSON.stringify(fake.asks().at(-1)!.messages)).not.toContain('tool_use')
})
