# src/renderer/src/notes: the reader's own notes and to-dos

The Notes tab of the side panel. UI only: storage, what Claude sees and the Markdown
export are in `src/main/readerNotes.ts` (see `src/main/CLAUDE.md`).

| File | Responsibility |
|---|---|
| `notes.ts` | `NotesPanel`: list (reading order, chapter headings), All / To-dos filter, editor, Undo after delete, export button, green highlights |

## Model

- A note is like a question without an answer: an `Anchor` (a passage, or pages) plus
  text. "To-do" is a flag on a note (gets a checkbox), not a separate kind of thing.
- Creating: `startNew(anchor)` (popover **Note**, the **N** key in `main.ts`: selection, else the
  ruler's text, else the current page). The draft's passage shows as the active green highlight.
- `editing` holds the editor state *including the typed text*, so redraws (ticking another
  note, switching filter) never lose a draft. `render()` restores focus to the editor.
- `save()` claims `saving` before the first await (Enter twice can't add twice) and asks
  `BookText.chapter()` for the chapter name, stored with the note.
- Delete is a soft delete on the backend; the status line offers Undo (`restore`).
- Claude can change notes (when asked, via tools). The chat calls `refresh(bookId)` when
  that happens or a change is undone; a draft survives unless its note was deleted.
- `byClaude` notes show a small sparkle (`.by-claude`): Claude wrote the words last.

## Rules

- Notes are the reader's words: shown as plain text (`textContent`), never as HTML.
- Highlights go through `highlights.setMarks('notes', …)` (id -1 = the draft).
- Sort order (`readingOrder`) matches the export's: page, then position, page notes first.
