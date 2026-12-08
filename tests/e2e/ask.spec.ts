import { expect, test } from './fixtures'
import { KERNEL, askAbout, lastText, selectText, send, waitForAnswers } from './helpers'

test('ask about a selected passage: the answer streams in, rendered safely', async ({ launch, fake }) => {
  const { win, errors } = await launch()
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await expect(win.locator('#chat-input')).toBeFocused()
  await expect(win.locator('#context-pill')).toContainText('p. 1')
  await send(win, 'Why does the kernel sit in the middle?')
  await expect(win.locator('.turn.msg.assistant.streaming')).toHaveCount(1)
  await waitForAnswers(win)

  await expect(win.locator('.turn.user .bubble')).toHaveText('Why does the kernel sit in the middle?')
  await expect(win.locator('.turn.user .turn-quote')).toContainText(KERNEL)
  const answer = win.locator('.turn.msg.assistant')
  await expect(answer.locator('table')).toHaveCount(1) // Markdown is rendered…
  expect(await win.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined() // …but raw HTML is not run
  await expect(win.locator('.highlight')).not.toHaveCount(0)

  // What Claude got: the passage, its page text, and the question, with the cache marker.
  const req = fake.asks()[0]!
  const last = lastText(req)
  expect(last).toContain(KERNEL)
  expect(last).toContain('<page number="1">')
  expect(last).toContain('Why does the kernel sit in the middle?')
  expect(req['cache_control']).toBeTruthy()
  expect(errors).toEqual([])
})

test('a follow-up reuses the conversation prefix byte for byte', async ({ launch, fake }) => {
  const { win } = await launch()
  await askAbout(win, KERNEL, 'First question')
  await send(win, 'What about caches?')
  await waitForAnswers(win, 2)
  const [a, b] = fake.asks()
  // Append-only: the second request starts with exactly the first request's messages.
  expect(JSON.stringify(b!.messages.slice(0, a!.messages.length))).toBe(JSON.stringify(a!.messages))
  expect(JSON.stringify(b!.system)).toBe(JSON.stringify(a!.system))
  expect(JSON.stringify(b!.tools)).toBe(JSON.stringify(a!.tools))
})

test('a failed request shows the error and Retry sends it again', async ({ launch, fake }) => {
  const { win } = await launch()
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await send(win, 'please fail')
  await expect(win.locator('.msg-error')).toContainText(/simulated failure|request/i)
  await win.locator('.msg-error button').click()
  await waitForAnswers(win)
  await expect(win.locator('.msg-error')).toHaveCount(0)
  expect(fake.asks().length).toBe(2)
})

test('a question’s place chip goes back to where it was asked', async ({ launch }) => {
  const { win, errors } = await launch()
  const page3 = win.locator('.page[data-page-number="3"]')
  await askAbout(win, KERNEL, 'About the passage')
  // With nothing selected, a question is about the pages on screen.
  await win.evaluate(() => {
    const c = document.getElementById('viewerContainer')!
    c.scrollTop = (document.querySelector('.page[data-page-number="3"]') as HTMLElement).offsetTop
  })
  await expect(win.locator('#context-pill')).toContainText('p. 3')
  await send(win, 'About this page')
  await waitForAnswers(win, 2)

  const chips = win.locator('.turn.user .anchor-chip')
  await expect(chips).toHaveText(['¶ p. 1', /p\. 3/])
  await win.evaluate(() => (document.getElementById('viewerContainer')!.scrollTop = 1e6))
  await chips.nth(1).click()
  await expect(page3).toBeInViewport()

  // A passage chip scrolls to the passage itself, its highlight the active one.
  const passage = win.locator('.highlight.chat.active').first()
  await expect(passage).not.toBeInViewport()
  await chips.first().click()
  await expect(passage).toBeInViewport()
  expect(errors).toEqual([])
})
