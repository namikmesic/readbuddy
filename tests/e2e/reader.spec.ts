import { writeFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { BOOK, FIXTURES, expect, test } from './fixtures'
import { selectText } from './helpers'

interface Saved {
  page: number
  scale: string
  spread: number
  ruler?: { page: number; index: number; x: number }
}

/** The per-book state the reader saves (page, zoom, layout, ruler position). */
const saved = (win: Page): Promise<Saved | null> =>
  win.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('readbuddy.book.'))
    return key ? JSON.parse(localStorage.getItem(key)!) : null
  })
const rulerIndex = async (win: Page): Promise<number | undefined> => (await saved(win))?.ruler?.index
const rulerPage = async (win: Page): Promise<number | undefined> => (await saved(win))?.ruler?.page

/** R turns the ruler on; j/k and arrows step lines; Shift+arrows and [ ] jump paragraphs. */
async function stepLinesAndParagraphs(win: Page): Promise<void> {
  await win.click('#title')
  await win.keyboard.press('r')
  await expect(win.locator('#ruler-toggle')).toHaveAttribute('aria-pressed', 'true')
  await expect(win.locator('.ruler-veil.paper')).not.toHaveCount(0)
  await win.keyboard.press('1') // line by line
  await expect.poll(() => rulerIndex(win)).toBeDefined()
  const start = (await rulerIndex(win))!

  await win.keyboard.press('j')
  await win.keyboard.press('ArrowDown')
  await expect.poll(() => rulerIndex(win)).toBe(start + 2)
  await win.keyboard.press('k')
  await expect.poll(() => rulerIndex(win)).toBe(start + 1)
  await win.keyboard.press('ArrowUp')
  await expect.poll(() => rulerIndex(win)).toBe(start)
  // Paragraph jumps (the first paragraph is the one-line running header).
  await win.keyboard.press('Shift+ArrowDown')
  await expect.poll(() => rulerIndex(win)).toBeGreaterThan(start)
  const para1 = (await rulerIndex(win))!
  await win.keyboard.press(']')
  await expect.poll(() => rulerIndex(win)).toBeGreaterThan(para1)
  await win.keyboard.press('[')
  await expect.poll(() => rulerIndex(win)).toBe(para1)
  await win.keyboard.press('Shift+ArrowUp')
  await expect.poll(() => rulerIndex(win)).toBe(start)
}

/** Sentence and paragraph steps by key, then the settings panel and its reset. */
async function stepModesAndSettings(win: Page): Promise<void> {
  await win.keyboard.press('2')
  await win.keyboard.press('j')
  await win.keyboard.press('3')
  await win.keyboard.press('j')
  await win.click('#ruler-menu')
  await expect(win.locator('#ruler-panel')).toBeVisible()
  await expect(win.locator('#ruler-step button[data-value="paragraph"]')).toHaveAttribute('aria-pressed', 'true')
  await win.click('#ruler-step button[data-value="line"]')
  await win.click('#ruler-follow button[data-value="edges"]')
  await expect(win.locator('#ruler-anchor-row')).toBeHidden()
  await win.click('#ruler-follow button[data-value="fixed"]')
  await expect(win.locator('#ruler-anchor-row')).toBeVisible()
  await win.locator('#ruler-blur').fill('12')
  await win.locator('#ruler-anchor').fill('40')
  await win.click('#ruler-reset')
  await expect(win.locator('#ruler-blur')).toHaveValue('5')
  await expect(win.locator('#ruler-step button[data-value="sentence"]')).toHaveAttribute('aria-pressed', 'true')
  await win.keyboard.press('Escape')
  await expect(win.locator('#ruler-panel')).toBeHidden()
}

/** Many steps cross pages; a plain click never moves the ruler, Alt+click does; far away, a button brings it back. */
async function moveAround(win: Page): Promise<void> {
  await win.click('#title')
  await win.keyboard.press('1')
  for (let i = 0; i < 40; i++) await win.keyboard.press('j')
  await expect.poll(() => rulerPage(win)).toBeGreaterThan(1)

  const before = await saved(win)
  const span = win.locator('.page[data-page-number="1"] .textLayer span').nth(6)
  await span.scrollIntoViewIfNeeded()
  const b = (await span.boundingBox())!
  await win.mouse.click(b.x + 5, b.y + b.height / 2)
  expect((await saved(win))?.ruler).toEqual(before?.ruler)
  await win.keyboard.down('Alt')
  await win.mouse.click(b.x + 5, b.y + b.height / 2)
  await win.keyboard.up('Alt')
  await expect.poll(() => rulerPage(win)).toBe(1)

  await win.evaluate(() => (document.getElementById('viewerContainer')!.scrollTop = 1e6))
  await expect(win.locator('#back-to-ruler')).toBeVisible()
  await expect(win.locator('#back-to-ruler')).toContainText('↑')
  await win.click('#back-to-ruler')
  await expect(win.locator('#back-to-ruler')).toBeHidden()
}

/** A asks about the text above the paper. */
async function askAboutRuler(win: Page): Promise<void> {
  await win.click('#title')
  await win.keyboard.press('a')
  await expect(win.locator('#chat-input')).toBeFocused()
  await expect(win.locator('#context-pill')).toContainText('¶ p. 1')
  await win.keyboard.press('Escape')
}

test('reading ruler: keys, step modes, settings, Alt+click, asking about it, restore', async ({ launch }) => {
  const { win, errors, close } = await launch()
  await test.step('line and paragraph steps', () => stepLinesAndParagraphs(win))
  await test.step('step modes and the settings panel', () => stepModesAndSettings(win))
  await test.step('across pages, Alt+click, back to the ruler', () => moveAround(win))
  await test.step('ask about the ruler', () => askAboutRuler(win))
  const where = await saved(win)
  expect(errors).toEqual([])
  await close()

  await test.step('the ruler comes back at the same place after a restart', async () => {
    const { win } = await launch()
    await expect(win.locator('#ruler-toggle')).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(async () => (await saved(win))?.ruler).toEqual(where?.ruler)
    await win.click('#ruler-toggle')
    await expect(win.locator('#ruler-toggle')).toHaveAttribute('aria-pressed', 'false')
  })
})

test('zoom, page layout and page navigation, restored per book', async ({ launch }) => {
  let { win, close } = await launch()
  await expect(win.locator('#zoom')).toHaveValue('page-width')
  await win.click('#title')
  await win.keyboard.press('Control+=')
  await expect(win.locator('#zoom')).toHaveValue('custom')
  await win.keyboard.press('Control+-')
  await win.keyboard.press('Control+0')
  await expect(win.locator('#zoom')).toHaveValue('page-width')
  await win.click('#zoom-in')
  await expect(win.locator('#zoom')).toHaveValue('custom')
  await expect(win.locator('#zoom-custom')).toHaveText(/^\d+%$/)
  await win.click('#zoom-out')
  await win.selectOption('#zoom', 'page-fit')
  await expect(win.locator('#zoom')).toHaveValue('page-fit')
  await win.selectOption('#zoom', '1.5')
  await expect(win.locator('#zoom')).toHaveValue('1.5')

  // Layout: two pages, then book; the popover closes on a click outside.
  await win.click('#display-menu')
  await win.click('#layout-choice button[data-value="1"]')
  await expect(win.locator('#layout-choice button[data-value="1"]')).toHaveAttribute('aria-pressed', 'true')
  await win.click('#layout-choice button[data-value="2"]')
  await win.mouse.click(5, 300)
  await expect(win.locator('#display-panel')).toBeHidden()

  // Page box: valid numbers jump, invalid ones are put back.
  await win.fill('#page-number', '4')
  await win.press('#page-number', 'Enter')
  await expect.poll(async () => (await saved(win))?.page).toBe(4)
  await win.fill('#page-number', '99')
  await win.press('#page-number', 'Enter')
  await expect(win.locator('#page-number')).toHaveValue('4')
  await expect.poll(async () => (await saved(win))?.spread).toBe(2)
  await close()

  ;({ win } = await launch())
  await expect(win.locator('#layout-choice button[data-value="2"]')).toHaveAttribute('aria-pressed', 'true')
  await expect(win.locator('#zoom')).toHaveValue('1.5')
  await expect(win.locator('#page-number')).toHaveValue('4')
})

test('settings: theme, API key state, single-key shortcuts off', async ({ launch }) => {
  const { win } = await launch()
  await win.click('#settings-menu')
  await expect(win.locator('#key-state')).toHaveText('Set ✓') // the environment's key
  await expect(win.locator('#key-open')).toHaveText('Change…')
  await win.click('#theme-choice button[data-value="dark"]')
  await expect(win.locator('html')).toHaveAttribute('data-theme', 'dark')
  await win.click('#theme-choice button[data-value="light"]')
  await expect(win.locator('html')).toHaveAttribute('data-theme', 'light')
  await win.click('#theme-choice button[data-value="system"]')
  await expect(win.locator('html')).not.toHaveAttribute('data-theme', /./)

  // Opening another popover closes this one.
  await win.click('#display-menu')
  await expect(win.locator('#settings-panel')).toBeHidden()
  await win.click('#settings-menu')
  await win.locator('#single-keys').uncheck()
  await win.click('#settings-menu')
  await win.click('#title')
  await win.keyboard.press('r')
  await expect(win.locator('#ruler-toggle')).toHaveAttribute('aria-pressed', 'false')
  await win.click('#settings-menu')
  await win.locator('#single-keys').check()
  await win.keyboard.press('Escape')
  await win.click('#title')
  await win.keyboard.press('r')
  await expect(win.locator('#ruler-toggle')).toHaveAttribute('aria-pressed', 'true')

  // The key dialog from Settings.
  await win.click('#settings-menu')
  await win.click('#key-open')
  await expect(win.locator('#key-dialog')).toBeVisible()
  await expect(win.locator('#settings-panel')).toBeHidden()
})

test('start screen: recent books, Open, and a file that is not a PDF', async ({ launch }, info) => {
  let { win, app, close } = await launch({ book: null })
  await expect(win.locator('#empty')).toBeVisible()
  await expect(win.locator('#recent')).toBeHidden()
  // The Open buttons ask the backend for its dialog (stubbed: cancelled).
  await app.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
  })
  await win.click('#open-empty')
  await close()

  // Once a book was opened, it's on the start screen's list and opens from there.
  ;({ win, close } = await launch())
  await close()
  ;({ win, app, close } = await launch({ book: null }))
  await expect(win.locator('#recent .recent-name')).toHaveText(['csapp-like.pdf'])
  await win.locator('#recent .recent-book').click()
  await expect(win.locator('.textLayer span').first()).toBeVisible()
  await expect(win.locator('#empty')).toBeHidden()

  // The Open dialog, then a broken file: an error, not a crash.
  const broken = info.outputPath('broken.pdf')
  writeFileSync(broken, 'not really a pdf')
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, broken)
  await win.click('#open')
  await expect(win.locator('#error')).toContainText('Could not open broken.pdf')
  // The book keeps working.
  await selectText(win, 'operating system')
  expect(BOOK.startsWith(FIXTURES)).toBe(true)
})

test('two-column paper opens in reading order', async ({ launch }) => {
  const { win, errors } = await launch({ book: `${FIXTURES}/two-column.pdf` })
  await expect(win.locator('#title')).toContainText('A Two Column Paper')
  await win.click('#title')
  await win.keyboard.press('r')
  await win.keyboard.press('3')
  for (let i = 0; i < 6; i++) await win.keyboard.press('j')
  await expect.poll(() => rulerIndex(win)).toBeGreaterThan(5)
  expect(errors).toEqual([])
})
