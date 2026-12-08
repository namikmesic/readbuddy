// The toolbar's menus: the popovers (page layout + theme, ruler settings, settings),
// one open at a time, anchored under their button. A click outside closes them;
// Esc does too (see keyboard.ts).

import type { Theme } from '../../shared/api'
import type { BookView } from './bookView'
import { $, onPick, showPicked } from './dom'
import { loadSingleKeys, saveSingleKeys } from './storage'

interface Popover {
  panel: HTMLElement
  button: HTMLButtonElement
}

export class Popovers {
  private readonly all: Popover[]

  constructor(ids: [panel: string, button: string][]) {
    this.all = ids.map(([panel, button]) => ({ panel: $(panel), button: $<HTMLButtonElement>(button) }))
    for (const p of this.all) p.button.addEventListener('click', () => this.toggle(p))
    document.addEventListener('pointerdown', (e) => {
      const t = e.target as Node
      if (this.all.some((p) => p.panel.contains(t) || p.button.contains(t))) return
      this.closeAll()
    })
  }

  get anyOpen(): boolean {
    return this.all.some((p) => !p.panel.hidden)
  }

  closeAll(): void {
    for (const p of this.all) {
      p.panel.hidden = true
      p.button.setAttribute('aria-expanded', 'false')
    }
  }

  private toggle(which: Popover): void {
    const wasOpen = !which.panel.hidden
    this.closeAll()
    if (wasOpen) return
    which.panel.hidden = false
    which.button.setAttribute('aria-expanded', 'true')
    const b = which.button.getBoundingClientRect()
    const w = which.panel.offsetWidth
    which.panel.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, b.right - w))}px`
    which.panel.style.top = `${b.bottom + 6}px`
  }
}

/** The theme the backend passed in the URL, applied before anything paints. */
export function applyInitialTheme(): void {
  const theme = new URLSearchParams(location.search).get('theme')
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme
}

/** The display popover: page layout (single / two pages / book) and the theme. */
export class DisplayChoices {
  private theme: Theme = 'system'

  constructor(private readonly book: Pick<BookView, 'layout' | 'setLayout'>) {
    onPick('layout-choice', (v) => book.setLayout(Number(v)))
    onPick('theme-choice', (v) => void window.readbuddy.theme.set(v as Theme))
    window.readbuddy.theme.onChange((t) => this.showTheme(t))
    void window.readbuddy.theme.get().then((t) => this.showTheme(t))
  }

  /** Mark the current layout and theme as chosen. */
  sync(): void {
    showPicked('layout-choice', String(this.book.layout))
    showPicked('theme-choice', this.theme)
  }

  private showTheme(t: Theme): void {
    this.theme = t
    // 'system' = no attribute: the page follows the OS through color-scheme.
    if (t === 'system') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = t
    this.sync()
  }
}

/** The settings popover: API key state, and single-key shortcuts on/off. */
export class SettingsPanel {
  /** Single-key shortcuts (R, A, N, j/k…) on? Off for people whose speech input or
   *  typing triggers them by accident (WCAG 2.1.4). */
  singleKeys = loadSingleKeys()

  constructor(openKeyDialog: () => void, closeMenus: () => void) {
    const panel = $('settings-panel')
    // Opened (the popover's own click handler ran first): show the key's state.
    $('settings-menu').addEventListener('click', () => {
      if (!panel.hidden) void this.showKeyState()
    })
    const box = $<HTMLInputElement>('single-keys')
    box.checked = this.singleKeys
    box.addEventListener('change', () => {
      this.singleKeys = box.checked
      saveSingleKeys(this.singleKeys)
    })
    $('key-open').addEventListener('click', () => {
      closeMenus()
      openKeyDialog()
    })
  }

  /** The key itself never comes to the UI (see src/main/ai.ts): we only ask whether one is set. */
  private async showKeyState(): Promise<void> {
    const has = await window.readbuddy.ai.hasKey()
    const state = $('key-state')
    state.textContent = has ? 'Set ✓' : 'Not set'
    state.classList.toggle('ok', has)
    $('key-open').textContent = has ? 'Change…' : 'Set key…'
  }
}
