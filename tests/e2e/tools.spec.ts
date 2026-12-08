import type { Page } from '@playwright/test'
import type { FakeAnthropic, MessagesBody } from './fakeAnthropic'
import { expect, test } from './fixtures'
import { KERNEL, selectText, send, waitForAnswers } from './helpers'

type Msg = { role: string; content: string | { type: string; content?: string; is_error?: boolean }[] }

/** Two reader notes: a passage note (id 1) and a page to-do (id 2). */
async function twoNotes(win: Page): Promise<void> {
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="note"]')
  await win.keyboard.type('Kernel = the middleman between programs and hardware, which is a long-winded way to say it.')
  await win.keyboard.press('Enter')
  await win.click('#title')
  await win.keyboard.press('n')
  await win.keyboard.type('Reread this page')
  await win.locator('.note.editing .todo-toggle input').check()
  await win.locator('.note.editing button.primary').click()
  await expect(win.locator('.note')).toHaveCount(2)
}

async function askHere(win: Page, question: string, answers: number): Promise<void> {
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await send(win, question)
  await waitForAnswers(win, answers)
}

const lastAnswer = (win: Page) => win.locator('.turn.msg.assistant').last()
const results = (msgs: Msg[]) => msgs[msgs.length - 1]!.content as { type: string; content?: string; is_error?: boolean }[]

/** Find, then update: two tool rounds, a running row while the call streams in; the request shape stays cache-friendly. */
async function findThenUpdate(win: Page, fake: FakeAnthropic): Promise<void> {
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await send(win, 'Shorten my kernel note [[tools: find_notes {"query":"kernel"} ; update_note {"id":1,"text":"Kernel: the middleman."}]]')
  await expect(win.locator('.tool-step.running').first()).toHaveText('Searching your notes…')
  await waitForAnswers(win)
  await expect(win.locator('.tool-step.running')).toHaveCount(0)

  const r = fake.asks()
  expect(r).toHaveLength(3) // two tool rounds + the final answer
  const tools = r[0]!.tools as { name: string; strict?: boolean; eager_input_streaming?: boolean }[]
  expect(tools.map((t) => t.name)).toEqual(['find_notes', 'add_note', 'update_note', 'delete_note'])
  expect(tools.every((t) => t.strict && t.eager_input_streaming)).toBe(true)
  expect(r[0]!['tool_choice']).toBeUndefined()
  expect(JSON.stringify(r[0]!.messages)).toContain('<reader_note id=\\"1\\"')
  const m2 = r[1]!.messages as Msg[]
  const m3 = r[2]!.messages as Msg[]
  expect(JSON.stringify(m2.slice(-2))).toContain('sig_round_1') // thinking goes back mid-loop
  expect(results(m2)[0]!.type).toBe('tool_result')
  expect(JSON.stringify(m3)).toContain('sig_round_2')
  expect(JSON.stringify(m3.slice(0, m2.length))).toBe(JSON.stringify(m2)) // same prefix every round
  expect(r.every((x) => JSON.stringify(x.tools) === JSON.stringify(r[0]!.tools) && JSON.stringify(x.system) === JSON.stringify(r[0]!.system))).toBe(true)
  const found = results(m2)[0]!.content!
  expect(found).toContain('"id":1')
  expect(found).toContain('Kernel = the middleman')
}

/** The steps sit between the text parts, where they happened; the edited note gets Claude's sparkle. */
async function stepsInline(win: Page): Promise<void> {
  await expect(win.locator('.note-change.updated')).toHaveCount(1)
  const order = await lastAnswer(win).evaluate((el) =>
    [...el.children].map((c) =>
      c.className === 'answer-part' ? 'T:' + c.textContent!.trim().slice(0, 7)
        : c.className === 'tool-steps' ? 'S:' + [...c.children].map((x) => x.className).join('+') : c.className))
  expect(order).toEqual(['T:Step 1.', 'S:tool-step ok', 'T:Step 2.', 'S:note-change updated', 'T:All don'])
  const search = win.locator('.tool-step.ok').last()
  await expect(search.locator('.tool-step-line')).toContainText('Searched your notes for “kernel”: 1 found')
  await search.locator('summary').click()
  await expect(search.locator('.tool-step-detail')).toContainText('p. 1 · Kernel = the middleman')
  await win.click('#notes-toggle')
  await expect(win.locator('.note', { hasText: 'Kernel: the middleman.' }).locator('.by-claude')).toHaveCount(1)
  await win.click('#ai-toggle')
}

/** Finished answers replay without thinking; the note Claude just wrote isn't re-sent. */
async function replayWithoutThinking(win: Page, fake: FakeAnthropic): Promise<void> {
  await send(win, 'Plain question one')
  await waitForAnswers(win, 2)
  const p1 = fake.asks().at(-1)!
  expect(JSON.stringify(p1.messages)).not.toContain('"thinking"')
  expect(JSON.stringify(p1.messages)).toContain('"tool_use"')
  expect(JSON.stringify(p1.messages.at(-1))).not.toContain('<reader_notes>')
  await send(win, 'Plain question two')
  await waitForAnswers(win, 3)
  expect(JSON.stringify(fake.asks().at(-1)!.messages.slice(0, p1.messages.length))).toBe(JSON.stringify(p1.messages))
}

/** Parallel calls: add + delete, results in one message. */
async function parallelCalls(win: Page, fake: FakeAnthropic): Promise<void> {
  await askHere(win, 'Add a to-do here and drop the reread one [[tools: add_note {"text":"Look up syscalls","todo":true,"place":"question"} & delete_note {"id":2}]]', 4)
  const par = fake.asks().at(-1)!.messages as Msg[]
  expect(par.at(-1)!.role).toBe('user')
  expect(results(par).filter((b) => b.type === 'tool_result')).toHaveLength(2)
  await expect(win.locator('.note-change.added')).toHaveCount(1)
  await expect(win.locator('.note-change.deleted')).toHaveCount(1)
}

/** A no-op update is a quiet row; bad ids and bad input are error results. Returns the bad-ids request. */
async function noOpsAndErrors(win: Page, fake: FakeAnthropic): Promise<MessagesBody> {
  await send(win, 'Same again [[tools: update_note {"id":3,"text":"Look up syscalls"}]]')
  await waitForAnswers(win, 5)
  await expect(lastAnswer(win).locator('.tool-step')).toContainText('already looked like that')
  await expect(lastAnswer(win).locator('.note-change')).toHaveCount(0)
  const before = fake.asks().length
  await send(win, 'Bad ids [[tools: update_note {"id":999,"text":"x"} & update_note {"id":"abc"}]]')
  await waitForAnswers(win, 6)
  const badRes = results(fake.asks().at(-1)!.messages as Msg[])
  expect(badRes[0]!.is_error).toBe(true)
  expect(badRes[0]!.content).toContain('no note with id 999')
  expect(badRes[1]!.is_error).toBe(true)
  expect(badRes[1]!.content).toContain('INVALID_JSON')
  await expect(lastAnswer(win).locator('.tool-step.error')).toHaveCount(2)
  return fake.asks()[before]!
}

/** Undo the delete, then the update; both notes are back as the reader wrote them. */
async function undoChanges(win: Page): Promise<void> {
  await win.locator('.note-change.deleted .note-change-undo').click()
  await expect(win.locator('.note-change.deleted .note-change-undone')).toHaveCount(1)
  await win.locator('.note-change.updated .note-change-undo').click()
  await expect(win.locator('.note-change.updated .note-change-undone')).toHaveCount(1)
  await win.click('#notes-toggle')
  await expect(win.locator('.note', { hasText: 'long-winded' })).toHaveCount(1)
  await expect(win.locator('.note', { hasText: 'Reread this page' })).toHaveCount(1)
  await expect(win.locator('.note', { hasText: 'Look up syscalls' })).toHaveCount(1)
  await expect(win.locator('.note', { hasText: 'long-winded' }).locator('.by-claude')).toHaveCount(0)
}

/** The reader edits Claude's to-do: undoing the add must refuse (never lose their edit). */
async function undoRefusesOverReaderEdit(win: Page): Promise<void> {
  await win.locator('.note', { hasText: 'Look up syscalls' }).locator('button[aria-label="Edit"]').click()
  await win.keyboard.type(' (mine now)')
  await win.keyboard.press('Enter')
  await expect(win.locator('.note', { hasText: 'mine now' }).locator('.by-claude')).toHaveCount(0)
  await win.click('#ai-toggle')
  await win.locator('.note-change.added .note-change-undo').click()
  await expect(win.locator('#memory-status')).toContainText("Couldn't undo")
  await expect(win.locator('.note-change.added .note-change-undo')).toHaveCount(1)
}

/** After a restart: cards, undone states and rows come back; the replay extends the same prefix. */
async function afterRestart(win: Page, fake: FakeAnthropic, badFirst: MessagesBody): Promise<void> {
  await win.keyboard.press('Control+j')
  await expect(win.locator('.note-change')).toHaveCount(3)
  await expect(win.locator('.note-change-undone')).toHaveCount(2)
  await expect(win.locator('.tool-step')).toHaveCount(4)
  await send(win, 'After restart')
  await waitForAnswers(win, 7)
  const after = fake.asks().at(-1)!
  expect(JSON.stringify(after.messages.slice(0, badFirst.messages.length))).toBe(JSON.stringify(badFirst.messages))
  const answerPart = after.messages.slice(badFirst.messages.length, -1)
  expect(JSON.stringify(answerPart)).not.toContain('thinking')
  expect(answerPart.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant'])
  expect(JSON.stringify(after.messages.at(-1))).toContain('Reread this page') // undone delete: sent again
}

test('Claude edits notes with tools: steps inline, replay, undo, restart', async ({ launch, fake }) => {
  const { win, errors, close } = await launch()
  await twoNotes(win)
  await test.step('find, then update', () => findThenUpdate(win, fake))
  await test.step('steps sit inline', () => stepsInline(win))
  await test.step('finished answers replay without thinking', () => replayWithoutThinking(win, fake))
  await test.step('parallel calls', () => parallelCalls(win, fake))
  const badFirst = await test.step('no-op updates and errors', () => noOpsAndErrors(win, fake))
  await test.step('undo', () => undoChanges(win))
  await test.step('undo refuses over the reader’s edit', () => undoRefusesOverReaderEdit(win))
  expect(errors).toEqual([])
  await close()

  await test.step('after a restart', async () => afterRestart((await launch()).win, fake, badFirst))
})
