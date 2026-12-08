import { readFileSync } from 'node:fs'
import type { ElectronApplication, Page } from '@playwright/test'
import type { FakeAnthropic } from './fakeAnthropic'
import { expect, test } from './fixtures'
import { KERNEL, lastText, selectText, send, waitForAnswers } from './helpers'

/** A note from the selection bar, then N with nothing selected: a note about the page, made a to-do. */
async function writeNotes(win: Page): Promise<void> {
  await selectText(win, KERNEL)
  await expect(win.locator('#ask-popover button')).toHaveText(['Ask', 'Note'])
  await win.click('#ask-popover button[data-action="note"]')
  await expect(win.locator('#notes-view')).toBeVisible()
  await expect(win.locator('.note-input')).toBeFocused()
  await expect(win.locator('.highlight.notes.active')).not.toHaveCount(0) // the draft's passage
  await win.keyboard.type('Kernel = the middleman between programs and hardware.')
  await win.keyboard.press('Enter')
  await expect(win.locator('.note:not(.editing)')).toHaveCount(1)
  await expect(win.locator('.highlight.notes')).not.toHaveCount(0)

  await win.click('#title')
  await win.keyboard.press('n')
  await expect(win.locator('.note.editing .anchor-chip')).toContainText('p.')
  await win.keyboard.type('Reread this page after chapter 2')
  await win.locator('.note.editing .todo-toggle input').check()
  await win.locator('.note.editing button.primary').click()
  await expect(win.locator('#notes-count')).toHaveText('1')
  await win.click('#notes-filter button[data-value="todo"]')
  await expect(win.locator('.note')).toHaveCount(1)
  await win.click('#notes-filter button[data-value="all"]')
  await expect(win.locator('.note')).toHaveCount(2)
}

/** Asking about the same passage sends both notes, once. */
async function notesGoWithQuestions(win: Page, fake: FakeAnthropic): Promise<void> {
  await selectText(win, KERNEL)
  await win.click('#ask-popover button[data-action="ask"]')
  await expect(win.locator('#chat-view')).toBeVisible()
  await expect(win.locator('#notes-view')).toBeHidden()
  await send(win, 'What does the kernel do?')
  await waitForAnswers(win)
  const q = lastText(fake.asks().at(-1)!)
  expect(q).toContain('<reader_notes>')
  expect(q).toContain('Kernel = the middleman')
  expect(q).toContain('Reread this page')
  expect(q).toContain('todo="open"')
  expect(q.indexOf('<reader_notes>')).toBeLessThan(q.indexOf('<passage>'))
  await expect(win.locator('.notes-chip').first()).toHaveText('your notes · 2')
  await send(win, 'And again?')
  await waitForAnswers(win, 2)
  expect(lastText(fake.asks().at(-1)!)).not.toContain('<reader_notes>')
}

/** Ticking a to-do doesn't make a new version; editing the text does. */
async function newVersions(win: Page, fake: FakeAnthropic): Promise<void> {
  await win.click('#notes-toggle')
  await win.locator('.note.todo input[type="checkbox"]').check()
  await expect(win.locator('#notes-count')).toBeHidden()
  await expect(win.locator('.note.done')).toHaveCount(1)
  await win.locator('.note', { hasText: 'Kernel = the middleman' }).locator('button[aria-label="Edit"]').click()
  await win.keyboard.type(' Like a waiter.')
  await win.keyboard.press('Enter')
  await win.click('#ai-toggle')
  await send(win, 'Third question')
  await waitForAnswers(win, 3)
  const q = lastText(fake.asks().at(-1)!)
  expect(q).toContain('Like a waiter.')
  expect(q).not.toContain('Reread this page')
}

/** Delete, then Undo; clicking the green highlight shows its note. */
async function deleteUndoAndFind(win: Page): Promise<void> {
  await win.click('#notes-toggle')
  await win.locator('.note', { hasText: 'Reread' }).locator('button[aria-label="Delete"]').click()
  await expect(win.locator('.note')).toHaveCount(1)
  await win.locator('#notes-status button').click()
  await expect(win.locator('.note')).toHaveCount(2)
  const hl = (await win.locator('.highlight.notes').first().boundingBox())!
  await win.mouse.click(hl.x + hl.width / 2, hl.y + hl.height / 2)
  await expect(win.locator('.note.active', { hasText: 'Kernel' })).toHaveCount(1)
}

/** Export as Markdown (the native save dialog is stubbed). */
async function exportMarkdown(app: ElectronApplication, win: Page, file: string): Promise<void> {
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
  }, file)
  await win.click('#notes-export')
  await expect(win.locator('#notes-status')).toContainText('notes.md')
  const md = readFileSync(file, 'utf8')
  expect(md).toContain('# Notes:')
  expect(md).toContain('- [x] Reread this page')
  expect(md).toContain(`> ${KERNEL}`)
  expect(md).toContain('Like a waiter.')
}

test('reader notes: write, to-do, sent with questions, edit, delete + undo, export, persist', async ({ launch, fake }, info) => {
  const { app, win, errors, close } = await launch()
  await test.step('write a passage note and a page to-do', () => writeNotes(win))
  await test.step('notes go with questions about their place, once', () => notesGoWithQuestions(win, fake))
  await test.step('ticking is not a new version, editing is', () => newVersions(win, fake))
  await test.step('delete + undo, highlight click', () => deleteUndoAndFind(win))
  await test.step('export as Markdown', () => exportMarkdown(app, win, info.outputPath('notes.md')))
  expect(errors).toEqual([])
  await close()

  await test.step('notes and the chat’s notes chip survive a restart', async () => {
    const { win } = await launch()
    await win.click('#notes-toggle')
    await expect(win.locator('.note')).toHaveCount(2)
    await win.click('#ai-toggle')
    await expect(win.locator('.notes-chip')).toHaveCount(2)
  })
})
