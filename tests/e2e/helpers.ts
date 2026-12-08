// Small actions the specs share: selecting text like a reader does, asking, waiting for
// an answer to finish.
import type { ElectronApplication, Page } from '@playwright/test'
import { expect } from './fixtures'
import type { MessagesBody } from './fakeAnthropic'

/** A first-page line of the test book. */
export const KERNEL = 'The operating system kernel'

/** Drag across one text-layer span that contains `text` (a real mouse selection). */
export async function selectText(win: Page, text: string, page?: number): Promise<void> {
  const scope = page ? `.page[data-page-number="${page}"] .textLayer span` : '.textLayer span'
  const span = win.locator(scope, { hasText: text }).first()
  await span.scrollIntoViewIfNeeded()
  const b = (await span.boundingBox())!
  await win.mouse.move(b.x + 2, b.y + b.height / 2)
  await win.mouse.down()
  await win.mouse.move(b.x + b.width - 2, b.y + b.height / 2, { steps: 6 })
  await win.mouse.up()
  await expect(win.locator('#ask-popover')).toBeVisible()
}

/** Wait until no answer is streaming (and at least `count` answers exist). */
export async function waitForAnswers(win: Page, count = 1): Promise<void> {
  await expect(win.locator('.turn.msg.assistant')).toHaveCount(count, { timeout: 15_000 })
  await expect(win.locator('.turn.msg.assistant.streaming')).toHaveCount(0, { timeout: 15_000 })
}

/** Type a question in the composer and send it. */
export async function send(win: Page, question: string): Promise<void> {
  await win.fill('#chat-input', question)
  await win.press('#chat-input', 'Enter')
}

/** Select `text`, press Ask, send `question`, and wait for the answer. */
export async function askAbout(win: Page, text: string, question: string, answers = 1): Promise<void> {
  await selectText(win, text)
  await win.click('#ask-popover button[data-action="ask"]')
  await send(win, question)
  await waitForAnswers(win, answers)
}

/** The plain text of a request's last message (what the reader's question carried). */
export function lastText(body: MessagesBody): string {
  const m = body.messages[body.messages.length - 1]!
  return typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join('')
}

/** A menu command, as the app menu sends it (e.g. 'ai-compact'). */
export async function menuCommand(app: ElectronApplication, command: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0]!.webContents.send('app:command', c), command)
}

/** The plain text of every message in a request. */
export const messageTexts = (body: MessagesBody): string[] =>
  body.messages.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join('')))
