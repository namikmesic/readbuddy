// Connecting an API key, from the renderer's side. The key goes straight to the
// backend (ai.setKey checks it with Anthropic, then stores it encrypted); the page
// only ever learns *whether* a key is set.
//
// Two ways in: the empty chat panel shows the setup inline when there's no key (paste
// it right there), and the key dialog is for changing it later and for errors. A
// question asked without a key waits (`need`) and goes out once a key works.

import { $ } from '../dom'

export class KeySetup {
  /** Is an API key set? null until the backend has answered. Decides setup vs starters. */
  hasKey: boolean | null = null
  /** What to do once a key works (send the waiting question, retry). */
  private afterKey: (() => void) | null = null
  private readonly dialog = $<HTMLDialogElement>('key-dialog')
  private readonly setup = $<HTMLElement>('ai-setup')
  private readonly start = $<HTMLElement>('ai-start')
  private readonly setupKey = $<HTMLInputElement>('setup-key')
  private readonly setupStatus = $<HTMLElement>('setup-status')

  /** `connected`: a key was just saved from the inline setup and nothing was waiting. */
  constructor(
    private readonly connected: () => void,
    private readonly announce: (message: string) => void
  ) {
    this.setUpInline()
    this.setUpDialog()
  }

  /** Ask the backend whether a key is set (it never sends the key itself). */
  async refresh(): Promise<void> {
    this.hasKey = await window.readbuddy.ai.hasKey()
    this.showEmptyState()
  }

  /** Which empty state shows: setup without a key, starters with one, nothing until we know. */
  showEmptyState(): void {
    this.setup.hidden = this.hasKey !== false
    this.start.hidden = this.hasKey !== true
  }

  /** There's no key: show the setup (call before redrawing the panel). */
  missing(): void {
    this.hasKey = false
    this.showEmptyState()
  }

  /** A key is needed for `then`. If the inline setup is on screen, point at it;
   *  otherwise open the dialog (`message`: why, e.g. the key was revoked). */
  need(then: () => void, message?: string): void {
    this.afterKey = then
    // The setup sits inside the empty panel, which a conversation hides.
    if (!message && !$('ai-empty').hidden && !this.setup.hidden) {
      this.setupStatus.className = 'setup-status'
      this.setupStatus.textContent = 'Paste your key first. Your question is kept and goes out once you’re connected.'
      this.setupKey.focus()
    } else {
      this.openDialog(message)
    }
  }

  openDialog(message?: string): void {
    const status = $('key-status')
    status.textContent = message ?? ''
    status.classList.toggle('error', Boolean(message))
    $<HTMLInputElement>('key-input').value = ''
    void window.readbuddy.ai.hasKey().then((has) => {
      $('key-remove').hidden = !has
      if (!message) status.textContent = has ? 'A key is saved. Paste a new one to replace it.' : ''
    })
    if (!this.dialog.open) this.dialog.showModal()
  }

  /** A key works: run what was waiting for it. False if nothing was. */
  private runWaiting(): boolean {
    this.hasKey = true
    this.showEmptyState()
    const next = this.afterKey
    this.afterKey = null
    next?.()
    return next !== null
  }

  private setUpInline(): void {
    const connect = $<HTMLButtonElement>('setup-connect')
    const status = this.setupStatus
    const say = (cls: string, text: string): void => {
      status.className = `setup-status ${cls}`.trim()
      status.textContent = text
    }
    const run = async (): Promise<void> => {
      const key = this.setupKey.value.trim()
      if (!key) {
        say('error', 'Paste the key first.')
        this.setupKey.focus()
        return
      }
      connect.disabled = true
      say('', 'Checking the key with Anthropic…')
      const result = await window.readbuddy.ai.setKey(key)
      connect.disabled = false
      if (!result.ok) return say('error', result.error)
      this.setupKey.value = ''
      say('ok', 'Works. Saved.')
      this.announce('Connected. You can ask now.')
      if (!this.runWaiting()) this.connected()
    }
    connect.addEventListener('click', () => void run())
    this.setupKey.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      void run()
    })
  }

  private setUpDialog(): void {
    const input = $<HTMLInputElement>('key-input')
    const status = $('key-status')
    const save = $<HTMLButtonElement>('key-save')
    save.addEventListener('click', async () => {
      save.disabled = true
      status.classList.remove('error')
      status.textContent = 'Checking the key with Anthropic…'
      const result = await window.readbuddy.ai.setKey(input.value)
      save.disabled = false
      if (!result.ok) {
        status.textContent = result.error
        status.classList.add('error')
        return
      }
      input.value = ''
      this.dialog.close()
      this.runWaiting()
    })
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      save.click()
    })
    // Closing without a key (Cancel, Esc) drops what was waiting.
    $('key-cancel').addEventListener('click', () => {
      this.afterKey = null
      this.dialog.close()
    })
    this.dialog.addEventListener('cancel', () => (this.afterKey = null))
    $('key-remove').addEventListener('click', async () => {
      await window.readbuddy.ai.clearKey()
      status.classList.remove('error')
      status.textContent = 'Key removed.'
      $('key-remove').hidden = true
      void this.refresh() // ANTHROPIC_API_KEY may still count as a key
    })
  }
}
