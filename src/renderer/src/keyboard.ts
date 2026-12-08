// Keyboard shortcuts, as tables: which key does what. commands.ts supplies the actions.
//
// Rules (see src/renderer/CLAUDE.md, "Input rules"):
//   - Cmd/Ctrl shortcuts always work (with a book open).
//   - Other keys are ignored while typing in a field or with Alt held.
//   - Character keys (letters, digits, brackets) only when single-key shortcuts are
//     on in Settings (WCAG 2.1.4). Arrow keys always work: they aren't characters.
//   - Ruler keys only while the ruler is on.
//   - Esc closes the topmost thing (it doesn't block the key's default).

export type Action =
  | 'toggleChat'
  | 'zoomIn'
  | 'zoomOut'
  | 'fitWidth'
  | 'ask'
  | 'note'
  | 'toggleRuler'
  | 'nextParagraph'
  | 'prevParagraph'
  | 'next'
  | 'prev'
  | 'stepLine'
  | 'stepSentence'
  | 'stepParagraph'

/** Cmd/Ctrl + key. */
const COMMAND_KEYS: Record<string, Action> = { j: 'toggleChat', J: 'toggleChat', '=': 'zoomIn', '+': 'zoomIn', '-': 'zoomOut', '0': 'fitWidth' }
/** Plain keys, whatever the ruler is doing. */
const KEYS: Record<string, Action> = { a: 'ask', A: 'ask', n: 'note', N: 'note', r: 'toggleRuler', R: 'toggleRuler' }
/** Plain keys while the ruler is on. Shift+arrows are spelled out. */
const RULER_KEYS: Record<string, Action> = {
  'Shift+ArrowDown': 'nextParagraph',
  ']': 'nextParagraph',
  '}': 'nextParagraph',
  'Shift+ArrowUp': 'prevParagraph',
  '[': 'prevParagraph',
  '{': 'prevParagraph',
  ArrowDown: 'next',
  j: 'next',
  ArrowUp: 'prev',
  k: 'prev',
  '1': 'stepLine',
  '2': 'stepSentence',
  '3': 'stepParagraph'
}

interface KeyboardHost {
  /** Shortcuts only work with a book open. */
  active(): boolean
  singleKeys(): boolean
  rulerOn(): boolean
  /** Esc: close the topmost popover, bar or thread, if any. */
  escape(): void
  run(action: Action): void
}

const isTyping = (e: KeyboardEvent): boolean => e.target instanceof Element && e.target.matches('input, select, textarea')

/** Which action a key press means, if any. */
function actionFor(e: KeyboardEvent, host: KeyboardHost): Action | undefined {
  if (e.metaKey || e.ctrlKey) return COMMAND_KEYS[e.key]
  if (!host.singleKeys() && e.key.length === 1) return undefined
  if (KEYS[e.key]) return KEYS[e.key]
  if (!host.rulerOn()) return undefined
  return RULER_KEYS[e.shiftKey && e.key.startsWith('Arrow') ? `Shift+${e.key}` : e.key]
}

export function listenForKeys(host: KeyboardHost): void {
  document.addEventListener('keydown', (e) => {
    if (!host.active()) return
    // Don't steal keys while typing in the page box or using a control.
    const command = e.metaKey || e.ctrlKey
    if (!command && (isTyping(e) || e.altKey)) return
    if (!command && e.key === 'Escape') return host.escape()
    const action = actionFor(e, host)
    if (!action) return
    host.run(action)
    e.preventDefault()
  })
}
