// The ruler's toolbar button and settings popover: on/off, step (line, sentence,
// paragraph), blur, how it follows, where the edge sits. Settings are saved and
// applied to the ruler on every change.

import { $, onPick, showPicked } from './dom'
import { DEFAULT_RULER, type ReadingRuler, type RulerSettings } from './ruler/ruler'
import { loadRulerSettings, saveRulerSettings } from './storage'

export class RulerControls {
  settings: RulerSettings = loadRulerSettings()
  private readonly toggleButton = $<HTMLButtonElement>('ruler-toggle')
  private readonly blur = $<HTMLInputElement>('ruler-blur')
  private readonly edge = $<HTMLInputElement>('ruler-anchor')

  constructor(
    private readonly ruler: ReadingRuler,
    /** Is a book open? (Turning the ruler on places it in the view.) */
    private readonly hasBook: () => boolean
  ) {
    ruler.applySettings(this.settings)
    this.sync()
    this.toggleButton.addEventListener('click', () => this.toggle())
    onPick('ruler-step', (v) => this.update({ step: v as RulerSettings['step'] }))
    onPick('ruler-follow', (v) => this.update({ follow: v as RulerSettings['follow'] }))
    // Reset everything except on/off.
    $('ruler-reset').addEventListener('click', () => this.update({ ...DEFAULT_RULER, enabled: this.settings.enabled }))
    this.blur.addEventListener('input', () => this.update({ blur: Number(this.blur.value) }))
    this.edge.addEventListener('input', () => this.update({ edgeAt: Number(this.edge.value) }))
  }

  get on(): boolean {
    return this.settings.enabled
  }

  toggle(): void {
    this.update({ enabled: !this.settings.enabled })
  }

  update(patch: Partial<RulerSettings>): void {
    const wasEnabled = this.settings.enabled
    this.settings = { ...this.settings, ...patch }
    saveRulerSettings(this.settings)
    this.ruler.applySettings(this.settings)
    this.sync()
    if (this.settings.enabled && !wasEnabled && this.hasBook()) this.ruler.placeAtView()
  }

  private sync(): void {
    const s = this.settings
    this.toggleButton.setAttribute('aria-pressed', String(s.enabled))
    // Extra space after the last page, so the final lines can still reach the paper edge.
    document.body.classList.toggle('ruler-on', s.enabled)
    showPicked('ruler-step', s.step)
    showPicked('ruler-follow', s.follow)
    this.blur.value = String(s.blur)
    this.edge.value = String(s.edgeAt)
    $('ruler-anchor-row').hidden = s.follow !== 'fixed'
  }
}
