// How one turn of the conversation looks: a question (chips for memory, the reader's
// notes and the place; the quoted passage; the question) or an answer (Markdown,
// with each tool step where it happened, change cards with Undo, "Thinking", errors).
//
// Model output is untrusted: answers only go through renderMarkdown; note text and
// tool details are plain textContent.

import type { NoteChange, ToolStep, Turn } from '../../../shared/api'
import { icon } from '../icons'
import { renderMarkdown } from './markdown'
import { pageLabel } from './places'
import { answerParts, changeLabel, changeLines, noteGone } from './steps'

/** What clicks in a turn do. */
export interface TurnActions {
  /** Show one of the reader's notes. */
  showNote(id: number): void
  /** Go to the place a question was asked about. */
  showPlace(turn: Turn): void
  /** The reader pressed Undo on change `index` of an answer. */
  undo(turn: Turn, index: number, card: HTMLElement): void
  /** Ask the failed question again. */
  retry(): void
}

/** An answer's state as drawn: still being written; offers "Try again" after an error. */
interface AnswerState {
  streaming: boolean
  canRetry: boolean
}

const CHANGE_ICONS: Record<NoteChange['action'], string> = { added: 'note', updated: 'edit', deleted: 'trash' }
const STEP_ICONS: Record<string, string> = { find_notes: 'search', delete_note: 'trash' }

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (className) e.className = className
  if (text !== undefined) e.textContent = text
  return e
}

// --- Drawing ------------------------------------------------------------------------

export class TurnView {
  /** Rendered answer parts, so a redraw doesn't re-parse every Markdown answer. */
  private rendered = new Map<string, { text: string; html: DocumentFragment }>()
  /** Tool step rows the reader expanded ("turnId:index"), kept open across redraws. */
  private openSteps = new Set<string>()

  constructor(private readonly actions: TurnActions) {}

  /** Another book: forget the cached Markdown. */
  clear(): void {
    this.rendered.clear()
  }

  /** A question. `hidePlace`: in a thread, a follow-up about the thread's own place doesn't repeat it. */
  question(turn: Turn, hidePlace: boolean): HTMLElement {
    const root = this.turnEl(turn, 'turn user')
    const meta = el('div', 'turn-meta')
    if (turn.recalled?.length) meta.append(this.memoryChip(turn.recalled))
    if (turn.readerNotes?.length) meta.append(this.notesChip(turn.readerNotes))
    if (turn.anchor && !hidePlace) meta.append(this.placeChip(turn))
    if (meta.childElementCount) root.append(meta)
    // The passage the question is about, quoted (a few lines; click to see all of it).
    if (turn.anchor?.kind === 'selection' && turn.anchor.text && !hidePlace) {
      const quote = el('blockquote', 'turn-quote', turn.anchor.text)
      quote.title = 'Click to show the whole passage'
      quote.addEventListener('click', () => quote.classList.toggle('open'))
      root.append(quote)
    }
    // (Questions from the old Explain/Simpler/Analogy buttons show their prompt text.)
    root.append(el('div', 'bubble', turn.text))
    return root
  }

  answer(turn: Turn, state: AnswerState): HTMLElement {
    const root = this.turnEl(turn, 'turn msg assistant')
    this.fillAnswer(root, turn, state)
    return root
  }

  /** (Re)draw an answer's contents: every frame while it streams. */
  fillAnswer(root: HTMLElement, turn: Turn, state: AnswerState): void {
    const steps = turn.toolSteps ?? []
    root.replaceChildren()
    for (const part of answerParts(turn.text, steps)) {
      if (part.kind === 'text') root.append(this.markdown(turn, part.start, part.end))
      else root.append(this.stepGroup(part.steps.map((i) => this.stepRow(turn, steps[i], i))))
    }
    // Answers from before steps were recorded: their change cards at the end.
    if (!steps.length && turn.noteChanges?.length) root.append(this.stepGroup(turn.noteChanges.map((c, i) => this.changeCard(turn, c, i))))
    // "Thinking" while nothing is coming in: before the first word, and after a tool
    // ran (Claude reads the result and decides what's next).
    const last = steps[steps.length - 1]
    const afterTool = last !== undefined && last.status !== 'running' && last.at >= turn.text.length
    if (state.streaming && ((!turn.text && !steps.length) || afterTool)) root.append(el('span', 'thinking', 'Thinking'))
    root.classList.toggle('streaming', state.streaming)
    if (turn.error) root.append(this.errorLine(turn.error, state.canRetry && !state.streaming))
  }

  private turnEl(turn: Turn, className: string): HTMLElement {
    const root = el('div', className)
    root.dataset.turn = String(turn.id)
    return root
  }

  /** The recall hook brought notes from memory into this question. */
  private memoryChip(recalled: NonNullable<Turn['recalled']>): HTMLElement {
    const chip = el('span', 'memory-chip', `memory · ${pageLabel(recalled.flatMap((r) => r.pages))}`)
    const lines = recalled.map((r) => `• ${pageLabel(r.pages)}${r.passage ? `: “${r.passage.slice(0, 80)}”` : ''}`)
    chip.title = `Notes recalled from earlier in the conversation:\n${lines.join('\n')}`
    return chip
  }

  /** The reader's own notes near this place went along with the question. */
  private notesChip(notes: number[]): HTMLElement {
    const one = notes.length === 1
    const chip = el('button', 'notes-chip', `your notes · ${notes.length}`)
    chip.title = `Claude was shown ${one ? 'your note' : `${notes.length} of your notes`} from around here. Click to see ${one ? 'it' : 'the first'}.`
    chip.addEventListener('click', () => this.actions.showNote(notes[0]))
    return chip
  }

  /** "¶ p. 65" for a passage, "pp. 64–65" for what was on screen. Click: go there. */
  private placeChip(turn: Turn): HTMLElement {
    const a = turn.anchor!
    const passage = a.kind === 'selection'
    const chip = el('button', 'anchor-chip', passage ? `¶ ${pageLabel(a.pages)}` : pageLabel(a.pages))
    chip.title = !passage ? 'Asked while viewing these pages' : a.text ? `“${a.text}”` : 'Show the passage'
    chip.addEventListener('click', () => this.actions.showPlace(turn))
    return chip
  }

  private stepGroup(rows: HTMLElement[]): HTMLElement {
    const group = el('div', 'tool-steps')
    group.append(...rows)
    return group
  }

  /** One tool call. A change to a note is a card with Undo; anything else (a
   *  search, a change that wasn't needed, an error) a quiet one-line row that
   *  expands to show details. */
  private stepRow(turn: Turn, step: ToolStep, index: number): HTMLElement {
    const change = step.change !== undefined ? turn.noteChanges?.[step.change] : undefined
    if (change) return this.changeCard(turn, change, step.change!)
    const line = el(step.detail ? 'summary' : 'div', 'tool-step-line')
    line.append(icon(step.status === 'error' ? 'alert' : (STEP_ICONS[step.tool] ?? 'edit')), el('span', '', step.summary))
    if (!step.detail) {
      const row = el('div', `tool-step ${step.status}`)
      row.append(line)
      return row
    }
    const row = el('details', `tool-step ${step.status}`)
    row.append(line, el('div', 'tool-step-detail', step.detail)) // plain text: note text and error messages
    // Redraws (every frame while streaming) rebuild the row: keep it open if it was.
    const key = `${turn.id}:${index}`
    row.open = this.openSteps.has(key)
    row.addEventListener('toggle', () => {
      if (row.open) this.openSteps.add(key)
      else this.openSteps.delete(key)
    })
    return row
  }

  /** A change Claude made to a note: what it did, where, the text (old struck
   *  through, new below), and Undo. */
  private changeCard(turn: Turn, c: NoteChange, index: number): HTMLElement {
    const card = el('div', `note-change ${c.action}`)
    card.classList.toggle('undone', Boolean(c.undone))
    const head = el('div', 'note-change-head')
    const place = el('button', 'anchor-chip', pageLabel(c.pages))
    place.title = 'Show the note'
    place.disabled = noteGone(c)
    place.addEventListener('click', () => this.actions.showNote(c.noteId))
    head.append(icon(CHANGE_ICONS[c.action]), el('span', 'note-change-label', changeLabel(c)), place, el('span', 'spacer'))
    if (c.undone) head.append(el('span', 'note-change-undone', 'Undone'))
    else {
      const undo = el('button', 'note-change-undo', 'Undo')
      undo.title = 'Put the note back the way it was'
      undo.addEventListener('click', () => this.actions.undo(turn, index, card))
      head.append(undo)
    }
    card.append(head, ...changeLines(c).map(([text, cls]) => el('div', cls, text)))
    return card
  }

  private errorLine(error: string, canRetry: boolean): HTMLElement {
    const line = el('div', 'msg-error', error)
    if (canRetry) {
      const retry = el('button', '', 'Try again')
      retry.addEventListener('click', () => this.actions.retry())
      line.append(' ', retry)
    }
    return line
  }

  /** Part of an answer's Markdown (between tool steps) as HTML, parsed once per
   *  version of that part. A part is wrapped, so the steps can sit between parts. */
  private markdown(turn: Turn, start: number, end: number): HTMLElement {
    const key = `${turn.id}:${start}`
    const text = turn.text.slice(start, end)
    let cached = this.rendered.get(key)
    if (cached?.text !== text) {
      cached = { text, html: renderMarkdown(text) }
      this.rendered.set(key, cached)
    }
    const part = el('div', 'answer-part')
    part.append(cached.html.cloneNode(true))
    return part
  }
}
