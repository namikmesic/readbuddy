// The Notes tab: the reader's own notes and to-dos, anchored to places in the book.
//
// A note is like a question without an answer: it has an anchor (a selected
// passage, or a page), so it gets a highlight in the book (green; questions are
// yellow) and a chip that jumps back to its place. Ticking "To-do" gives it a
// checkbox; the To-dos filter shows the open ones. Claude sees notes near where
// you ask (the backend adds them to the question, see src/main/readerNotes.ts).
//
// Notes are saved as soon as you press Save; deleting can be undone for a few seconds.
// Claude can change notes too when asked (the chat shows those changes, with Undo);
// notes whose words Claude wrote last carry a small sparkle.

import type { Anchor, ReaderNote } from '../../../shared/api'
import type { BookText } from '../ai/bookText'
import type { HighlightLayer } from '../ai/highlights'
import { icon } from '../icons'
import type { SidePanel } from '../panel'

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

const pageLabel = (pages: number[]): string => {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  return sorted.length === 1 ? `p. ${sorted[0]}` : `pp. ${sorted[0]}–${sorted[sorted.length - 1]}`
}

/** Reading order: by page, then position on the page (page notes first), then age.
 *  (Same order as the Markdown export in src/main/readerNotes.ts.) */
const readingOrder = (a: ReaderNote, b: ReaderNote): number =>
  Math.min(...a.anchor.pages) - Math.min(...b.anchor.pages) ||
  (a.anchor.rects?.[0]?.y ?? -1) - (b.anchor.rects?.[0]?.y ?? -1) ||
  a.createdAt - b.createdAt

export interface NotesHost {
  /** Scroll the book so a content-coordinate y is in view. */
  scrollToContentY(y: number): void
  goToPage(page: number): void
  /** Ask Claude about this place (switches to the chat). */
  askAbout(anchor: Anchor): void
}

/** The note being written or edited. The text lives here, so a redraw doesn't lose it. */
type Editing =
  | { kind: 'new'; anchor: Anchor; text: string; todo: boolean }
  | { kind: 'edit'; id: number; text: string; todo: boolean }

export class NotesPanel {
  private readonly list = $<HTMLElement>('notes-list')
  private readonly empty = $<HTMLElement>('notes-empty')
  private readonly status = $<HTMLElement>('notes-status')

  private bookId = ''
  private title = ''
  private text: BookText | null = null
  private notes: ReaderNote[] = []
  private filter: 'all' | 'todo' = 'all'
  private editing: Editing | null = null
  private saving = false
  private active: number | null = null
  private statusTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly highlights: HighlightLayer,
    private readonly host: NotesHost,
    private readonly side: SidePanel
  ) {
    $('notes-filter').addEventListener('click', (e) => {
      const value = (e.target as HTMLElement).closest('button')?.dataset.value
      if (value === 'all' || value === 'todo') {
        this.filter = value
        this.render()
      }
    })
    $('notes-export').addEventListener('click', () => void this.exportNow())
  }

  async setBook(text: BookText, bookId: string, title: string): Promise<void> {
    this.bookId = bookId
    this.title = title
    this.text = text
    this.editing = null
    this.active = null
    this.notes = []
    this.render()
    const notes = await window.readbuddy.notes.list(bookId)
    if (this.bookId !== bookId) return // another book was opened meanwhile
    this.notes = notes
    this.render()
  }

  /** Reload the notes (Claude changed some). A note being edited keeps its draft,
   *  unless the note itself is gone. */
  async refresh(bookId: string): Promise<void> {
    if (bookId !== this.bookId) return
    const notes = await window.readbuddy.notes.list(bookId)
    if (this.bookId !== bookId) return
    this.notes = notes
    const e = this.editing
    if (e?.kind === 'edit' && !notes.some((n) => n.id === e.id)) this.editing = null
    this.render()
  }

  // --- Opening ---------------------------------------------------------------------------

  /** Start a note about this place: opens the Notes tab with the editor focused. */
  startNew(anchor: Anchor): void {
    if (!this.bookId) return
    // Already writing a new note: keep the text, move it to the new place.
    const text = this.editing?.kind === 'new' ? this.editing.text : ''
    const todo = this.editing?.kind === 'new' ? this.editing.todo : false
    this.editing = { kind: 'new', anchor, text, todo }
    this.side.show('notes')
    this.render()
    this.list.scrollTop = 0
    this.focusEditor()
  }

  /** Show a note in the Notes tab (e.g. after clicking its highlight). */
  show(id: number): void {
    const note = this.notes.find((n) => n.id === id)
    if (!note) return
    if (this.filter === 'todo' && !note.todo) this.filter = 'all'
    this.active = id
    this.side.show('notes')
    this.render()
    const el = this.list.querySelector<HTMLElement>(`[data-note="${id}"]`)
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el?.classList.add('flash')
    setTimeout(() => el?.classList.remove('flash'), 1200)
  }

  /** Is the note editor open? (Esc in the book shouldn't do other things then.) */
  get isEditing(): boolean {
    return this.editing !== null
  }

  // --- Changing notes ------------------------------------------------------------------

  private async save(): Promise<void> {
    const e = this.editing
    if (!e || this.saving || !e.text.trim()) return
    // Claimed before the first await, so Enter twice can't save it twice.
    this.saving = true
    const bookId = this.bookId
    try {
      let saved: ReaderNote | null
      if (e.kind === 'new') {
        const chapter = await this.text?.chapter(Math.min(...e.anchor.pages))
        saved = await window.readbuddy.notes.add(bookId, { anchor: e.anchor, text: e.text, todo: e.todo, ...(chapter ? { chapter } : {}) })
      } else {
        saved = await window.readbuddy.notes.update(bookId, e.id, { text: e.text, todo: e.todo })
      }
      if (this.bookId !== bookId) return
      if (saved) this.notes = [...this.notes.filter((n) => n.id !== saved!.id), saved]
      this.editing = null
      if (saved) this.show(saved.id)
      else this.render()
    } catch (err) {
      this.showStatus(`Couldn't save the note: ${err instanceof Error ? err.message : String(err)}`, true)
    } finally {
      this.saving = false
    }
  }

  private async setDone(note: ReaderNote, done: boolean): Promise<void> {
    const saved = await window.readbuddy.notes.update(this.bookId, note.id, { done })
    if (saved) this.notes = this.notes.map((n) => (n.id === saved.id ? saved : n))
    this.render()
  }

  private async remove(note: ReaderNote): Promise<void> {
    const bookId = this.bookId
    await window.readbuddy.notes.remove(bookId, note.id)
    this.notes = this.notes.filter((n) => n.id !== note.id)
    if (this.editing?.kind === 'edit' && this.editing.id === note.id) this.editing = null
    this.render()
    const undo = document.createElement('button')
    undo.className = 'link-button'
    undo.textContent = 'Undo'
    undo.addEventListener('click', async () => {
      await window.readbuddy.notes.restore(bookId, note.id)
      if (this.bookId !== bookId) return
      this.notes = [...this.notes, note]
      this.status.hidden = true
      this.show(note.id)
    })
    this.showStatus('Note deleted.', false, undo)
  }

  async exportNow(): Promise<void> {
    if (!this.bookId) return
    if (!this.notes.length) return this.showStatus('No notes to export yet.', false)
    try {
      const path = await window.readbuddy.notes.exportMarkdown(this.bookId, this.title)
      if (path) this.showStatus(`Exported to ${path}`, false)
    } catch (err) {
      this.showStatus(`Couldn't export: ${err instanceof Error ? err.message : String(err)}`, true)
    }
  }

  private showStatus(message: string, error: boolean, action?: HTMLElement): void {
    clearTimeout(this.statusTimer)
    this.status.hidden = false
    this.status.classList.toggle('error', error)
    this.status.replaceChildren(message, ...(action ? [' ', action] : []))
    this.statusTimer = setTimeout(() => (this.status.hidden = true), 6000)
  }

  // --- Rendering -----------------------------------------------------------------------

  private render(): void {
    // Keep focus in the editor across redraws (e.g. ticking another note's checkbox).
    const editorFocused = document.activeElement?.classList.contains('note-input') ?? false

    for (const b of $('notes-filter').querySelectorAll<HTMLElement>('button')) {
      b.setAttribute('aria-pressed', String(b.dataset.value === this.filter))
    }
    const open = this.notes.filter((n) => n.todo && !n.done).length
    const badge = $('notes-count')
    badge.textContent = open ? String(open) : ''
    badge.hidden = !open
    badge.title = `${open} open to-do${open === 1 ? '' : 's'}`

    const sorted = [...this.notes].sort(readingOrder)
    const shown =
      this.filter === 'todo'
        ? [...sorted.filter((n) => n.todo && !n.done), ...sorted.filter((n) => n.todo && n.done)]
        : sorted

    const items: HTMLElement[] = []
    if (this.editing?.kind === 'new') items.push(this.renderEditor(this.editing))
    let chapter: string | undefined | null = null
    for (const n of shown) {
      // Chapter headings (reading order only; the to-do list is just a list).
      if (this.filter === 'all' && n.chapter !== chapter) {
        chapter = n.chapter
        if (chapter) {
          const h = document.createElement('div')
          h.className = 'notes-chapter'
          h.textContent = chapter
          items.push(h)
        }
      }
      items.push(this.editing?.kind === 'edit' && this.editing.id === n.id ? this.renderEditor(this.editing, n) : this.renderNote(n))
    }
    this.list.replaceChildren(...items)

    this.empty.hidden = items.length > 0
    $('notes-empty-todo').hidden = this.filter !== 'todo'
    $('notes-empty-all').hidden = this.filter === 'todo'

    // Highlights: every passage note, plus the passage of a note being written.
    const marks = this.notes.filter((n) => n.anchor.rects?.length).map((n) => ({ id: n.id, rects: n.anchor.rects! }))
    const draft = this.editing?.kind === 'new' ? this.editing.anchor.rects : undefined
    if (draft?.length) marks.push({ id: -1, rects: draft })
    this.highlights.setMarks('notes', marks, draft?.length ? -1 : this.active)

    if (editorFocused) this.focusEditor()
  }

  private renderNote(note: ReaderNote): HTMLElement {
    const el = document.createElement('div')
    el.className = 'note'
    el.dataset.note = String(note.id)
    el.classList.toggle('todo', note.todo)
    el.classList.toggle('done', note.done)
    el.classList.toggle('active', note.id === this.active)

    const head = document.createElement('div')
    head.className = 'note-head'
    if (note.todo) {
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.checked = note.done
      box.title = note.done ? 'Mark as not done' : 'Mark as done'
      box.addEventListener('change', () => void this.setDone(note, box.checked))
      head.append(box)
    }
    head.append(this.placeChip(note.anchor, () => this.jumpTo(note)))
    if (note.byClaude) {
      const by = document.createElement('span')
      by.className = 'by-claude'
      by.append(icon('sparkles'))
      by.title = 'Written by Claude, at your request. Editing the text makes it yours.'
      head.append(by)
    }
    const spacer = document.createElement('span')
    spacer.className = 'spacer'
    head.append(
      spacer,
      this.iconButton('sparkles', 'Ask Claude about this place', () => this.host.askAbout(note.anchor)),
      this.iconButton('edit', 'Edit', () => {
        this.editing = { kind: 'edit', id: note.id, text: note.text, todo: note.todo }
        this.render()
        this.focusEditor()
      }),
      this.iconButton('trash', 'Delete', () => void this.remove(note))
    )
    el.append(head)
    const quote = this.quote(note.anchor)
    if (quote) el.append(quote)
    const text = document.createElement('div')
    text.className = 'note-text'
    text.textContent = note.text // plain text: the reader's words, shown as typed
    el.append(text)
    return el
  }

  private renderEditor(e: Editing, note?: ReaderNote): HTMLElement {
    const anchor = e.kind === 'new' ? e.anchor : note!.anchor
    const el = document.createElement('div')
    el.className = 'note editing'

    const head = document.createElement('div')
    head.className = 'note-head'
    const label = document.createElement('span')
    label.className = 'note-editor-label'
    label.textContent = e.kind === 'new' ? 'New note' : 'Edit note'
    head.append(label, this.placeChip(anchor, null))
    el.append(head)
    const quote = this.quote(anchor)
    if (quote) el.append(quote)

    const input = document.createElement('textarea')
    input.className = 'note-input'
    input.rows = 3
    input.placeholder = 'Your note…'
    input.value = e.text
    input.addEventListener('input', () => {
      e.text = input.value
      save.disabled = !input.value.trim()
    })
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault()
        void this.save()
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        this.cancelEdit()
      }
    })
    el.append(input)

    const row = document.createElement('div')
    row.className = 'note-editor-row'
    const toggle = document.createElement('label')
    toggle.className = 'todo-toggle'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = e.todo
    box.addEventListener('change', () => (e.todo = box.checked))
    toggle.append(box, ' To-do')
    toggle.title = 'Something to come back to: gets a checkbox and shows under To-dos'
    const hint = document.createElement('span')
    hint.className = 'composer-hint'
    hint.textContent = 'Enter to save · Shift+Enter new line · Esc cancel'
    const cancel = document.createElement('button')
    cancel.textContent = 'Cancel'
    cancel.addEventListener('click', () => this.cancelEdit())
    const save = document.createElement('button')
    save.className = 'primary'
    save.textContent = 'Save'
    save.disabled = !e.text.trim()
    save.addEventListener('click', () => void this.save())
    row.append(toggle, hint, cancel, save)
    el.append(row)
    return el
  }

  private cancelEdit(): void {
    this.editing = null
    this.render()
  }

  private focusEditor(): void {
    const input = this.list.querySelector<HTMLTextAreaElement>('.note-input')
    if (!input) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }

  /** "¶ p. 12" for a passage, "p. 12" for a page note; clicking jumps there. */
  private placeChip(anchor: Anchor, onClick: (() => void) | null): HTMLElement {
    const chip = document.createElement(onClick ? 'button' : 'span')
    chip.className = 'anchor-chip'
    chip.textContent = anchor.kind === 'selection' ? `¶ ${pageLabel(anchor.pages)}` : pageLabel(anchor.pages)
    if (onClick) {
      chip.title = 'Show in the book'
      chip.addEventListener('click', onClick)
    }
    return chip
  }

  private quote(anchor: Anchor): HTMLElement | null {
    if (anchor.kind !== 'selection' || !anchor.text) return null
    const quote = document.createElement('blockquote')
    quote.className = 'turn-quote note-quote'
    quote.textContent = anchor.text
    quote.title = 'Click to show the whole passage'
    quote.addEventListener('click', () => quote.classList.toggle('open'))
    return quote
  }

  private iconButton(name: string, label: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button')
    b.className = 'tool note-action'
    b.title = label
    b.setAttribute('aria-label', label)
    b.append(icon(name))
    b.addEventListener('click', onClick)
    return b
  }

  private jumpTo(note: ReaderNote): void {
    this.active = note.id
    this.render()
    const y = note.anchor.rects?.length ? this.highlights.topOf(note.anchor.rects) : null
    if (y !== null) this.host.scrollToContentY(y)
    else this.host.goToPage(Math.min(...note.anchor.pages))
  }
}
