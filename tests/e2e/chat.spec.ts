import { expect, test } from './fixtures'
import { GOOD_KEY, REVOKED_KEY } from './fakeAnthropic'
import { KERNEL, askAbout, lastText, selectText, send, waitForAnswers } from './helpers'

test('no key yet: connect in the panel, and the waiting question goes out', async ({ launch, fake }) => {
  const { win, errors } = await launch({ apiKey: null })
  await win.click('#ai-toggle')
  await expect(win.locator('#ai-setup')).toBeVisible()
  await expect(win.locator('#ai-start')).toBeHidden()

  await win.click('#setup-connect')
  await expect(win.locator('#setup-status')).toHaveText('Paste the key first.')
  await win.fill('#setup-key', 'sk-ant-wrong')
  await win.press('#setup-key', 'Enter')
  await expect(win.locator('#setup-status')).toHaveClass(/error/)
  await expect(win.locator('#setup-status')).toContainText("didn't accept")

  // Asking first: the question waits for the key.
  await send(win, 'What is this page about?')
  await expect(win.locator('#setup-status')).toContainText('Paste your key first')
  await expect(win.locator('#chat-input')).toHaveValue('What is this page about?')
  expect(fake.asks()).toHaveLength(0)

  await win.fill('#setup-key', GOOD_KEY)
  await win.click('#setup-connect')
  await waitForAnswers(win, 1)
  expect(lastText(fake.asks()[0]!)).toContain('What is this page about?')
  const sent = fake.requests.find((r) => r.url.startsWith('/v1/messages'))!
  expect(sent.headers['authorization']).toBe(`Bearer ${GOOD_KEY}`) // the saved key, not the environment's

  // Settings: the key dialog knows a key is saved, and can remove it.
  await win.click('#settings-menu')
  await expect(win.locator('#key-state')).toHaveText('Set ✓')
  await win.click('#key-open')
  await expect(win.locator('#key-status')).toContainText('A key is saved')
  await win.click('#key-remove')
  await expect(win.locator('#key-status')).toHaveText('Key removed.')
  await expect(win.locator('#key-remove')).toBeHidden()
  await win.fill('#key-input', 'sk-ant-wrong')
  await win.press('#key-input', 'Enter')
  await expect(win.locator('#key-status')).toHaveClass(/error/)
  await win.click('#key-cancel')
  await expect(win.locator('#key-dialog')).toBeHidden()

  // With a conversation on screen the setup is out of sight: asking opens the dialog.
  await send(win, 'And the next page?')
  await expect(win.locator('#key-dialog')).toBeVisible()
  await win.fill('#key-input', GOOD_KEY)
  await win.click('#key-save')
  await expect(win.locator('#key-dialog')).toBeHidden()
  await waitForAnswers(win, 2)
  expect(lastText(fake.asks()[1]!)).toContain('And the next page?')
  expect(errors).toEqual([])
})

test('a key Anthropic stops accepting: the dialog opens, and the answer is retried with the new key', async ({ launch, fake }) => {
  const { win } = await launch({ apiKey: REVOKED_KEY })
  await win.click('#ai-toggle')
  await send(win, 'Explain the first paragraph')
  await expect(win.locator('#key-dialog')).toBeVisible()
  await expect(win.locator('#key-status')).toContainText("didn't accept")
  await expect(win.locator('.turn.msg.assistant .msg-error')).toBeVisible()
  await win.fill('#key-input', GOOD_KEY)
  await win.click('#key-save')
  await waitForAnswers(win, 1)
  await expect(win.locator('.turn.msg.assistant .msg-error')).toHaveCount(0)
  await expect(win.locator('.turn.user')).toHaveCount(1) // retried, not asked twice
  expect(fake.asks()).toHaveLength(2)

  // Esc in the dialog forgets the waiting retry.
  await win.click('#settings-menu')
  await win.click('#key-open')
  await win.keyboard.press('Escape')
  await expect(win.locator('#key-dialog')).toBeHidden()
})

test('starters, Stop while streaming, and the passage pill', async ({ launch, fake }) => {
  const { win, errors } = await launch()
  await win.click('#ai-toggle')
  await expect(win.locator('#ai-start')).toBeVisible()
  await expect(win.locator('#context-pill')).toContainText('Viewing p. 1')
  await win.click('#ai-start [data-starter]:text("Quiz me on this")')
  await waitForAnswers(win, 1)
  expect(lastText(fake.asks()[0]!)).toContain('Quiz me on this')
  await expect(win.locator('#ai-empty')).toBeHidden()
  // Screen readers hear the finished answer once (the list's own live updates are off).
  await expect(win.locator('#sr-status')).toContainText('Claude:')

  // Enter while an answer streams doesn't send another; Stop ends it.
  await send(win, 'A long one please')
  await expect(win.locator('#chat-send')).toHaveText('Stop')
  await win.fill('#chat-input', 'not yet')
  await win.press('#chat-input', 'Enter')
  await expect(win.locator('#chat-input')).toHaveValue('not yet')
  await win.click('#chat-send')
  await expect(win.locator('.turn.msg.assistant.streaming')).toHaveCount(0)
  await expect(win.locator('#chat-send')).toHaveText('Send')
  expect(fake.asks()).toHaveLength(2)

  // After an answer about a passage, the next question stays on it, until cleared.
  await askAbout(win, KERNEL, 'What does it manage?', 3)
  await expect(win.locator('#context-pill')).toContainText('Still on ¶ p. 1')
  await win.click('#context-pill .pill-clear')
  await expect(win.locator('#context-pill')).toContainText('Viewing p. 1')

  // A selection without asking: the pill shows it; the composer's Esc just leaves the input.
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await expect(win.locator('#context-pill .pill-quote')).toContainText(KERNEL)
  await win.focus('#chat-input')
  await win.keyboard.press('Escape')
  await expect(win.locator('#chat-input')).not.toBeFocused()

  // Back to the chat tab from Notes: it shows the latest messages, not the top.
  const list = win.locator('#chat-messages')
  await list.evaluate((el) => (el.scrollTop = 0))
  await win.click('#panel-tabs [data-tab="notes"]')
  await win.click('#panel-tabs [data-tab="chat"]')
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true) // there was somewhere to scroll
  expect(errors).toEqual([])
})

test('long conversations move into memory on their own, and come back as recalled notes', async ({ launch, fake }) => {
  // Every answer here "costs" ~3900 prompt tokens; keep only the newest exchange live.
  const { win } = await launch({ env: { READBUDDY_COMPACT_AT: '3000', READBUDDY_KEEP_CHARS: '50' } })
  await askAbout(win, KERNEL, 'Q1 what is the kernel?', 1)
  await win.click('#context-pill .pill-clear')
  await send(win, 'Q2 and the rest of the page?')
  await waitForAnswers(win, 2)
  expect(fake.summaries()).toHaveLength(0) // the last two exchanges always stay live
  await send(win, 'Q3 and how does it fit together?')
  await waitForAnswers(win, 3)
  await expect.poll(() => fake.summaries().length).toBeGreaterThan(0)
  await expect(win.locator('#memory-status')).toContainText(/Saved \d+ notes? to memory/)
  await expect(win.locator('.memory-divider')).toHaveCount(1)
  await expect(win.locator('.turn.compacted').first()).toBeVisible()

  // Back on the same passage: its memory note goes along with the question.
  await askAbout(win, KERNEL, 'Q4 remind me about the kernel', 4)
  const q4 = lastText(fake.asks()[fake.asks().length - 1]!)
  expect(q4).toContain('Note for passage:1:')
  await expect(win.locator('.turn.user .memory-chip').last()).toHaveText('memory · p. 1')
})
