# src/renderer/src/ai: the chat panel (UI side of Ask AI)

The renderer half of the AI feature. It collects *where* a question was asked and *what
page text* might help, then hands everything to the backend (`src/main/ai.ts`), which
decides what Claude actually gets. No API key or Claude calls here.

| File | Responsibility |
|---|---|
| `chat.ts` | `AiChat`: the per-book conversation (main + side threads): its state, sending, the backend's events. Lives in the side panel's chat tab (`SidePanel`, `src/panel.ts`) and puts the parts below together |
| `chatList.ts` | `ChatList`: draws the conversation on screen (thread head with Back, memory divider, thread links, the empty panel's starters), redraws the streaming answer once per frame, and reads finished answers to screen readers (`#sr-status`) |
| `turnView.ts` | `TurnView`: one turn: a question (chips, quote) or an answer (Markdown, tool steps, change cards, errors). Caches rendered Markdown |
| `composer.ts` | `Composer`: the input, the context pill above it (`contextPill.ts`), the status line above that (memory, errors), Send/Stop, Enter/Esc |
| `keySetup.ts` | `KeySetup`: the API key: the inline setup in the empty panel, the dialog, a question waiting for a key |
| `nextPlace.ts` | `NextPlace`: what the next question is about (a chosen passage, the one kept after asking, or the pages on screen). No DOM |
| `conversation.ts` | rules over a book's turns: which turns a thread has, its root's answer, follow-up counts, Retry's exchange, new and finished turns. No DOM |
| `places.ts` | page labels, same-place checks, which pages go with a question, passage highlights, `goToPlace`. No DOM |
| `steps.ts` | splitting an answer at its tool steps; change-card labels. No DOM |
| `highlights.ts` | `HighlightLayer` (draws highlights per source, `'chat'` yellow / `'notes'` green; hit-tests clicks) and `anchorFromSelection` (`selectionRects` is pure) |
| `bookText.ts` | `BookText`: page text in reading order (via `ruler/lines.ts`), chapter name from the PDF outline |
| `markdown.ts` | `renderMarkdown`: marked + DOMPurify, raw HTML shown as text, links open externally |

## Anchors

- `anchorFromSelection(selection)`: `kind: 'selection'`, the text, pages, and one
  `PageRect` (fractions of the page) per line.
- `ReadingRuler.currentAnchor()`: same shape, from the unit under the ruler (A key).
- With nothing chosen, `AiChat.currentAnchor()` is `kind: 'view'` with the book's `visiblePages()` (max 3).
- The pill above the input always shows the anchor the next question will use.
- After a main-conversation question about a passage, that passage stays kept
  (`NextPlace.kept`, pill: "Still on ¶ p. 12"), so a quick follow-up keeps it. `NextPlace.current()`
  drops it once none of its pages is on screen; `askAbout` and the × also clear it.

## Side threads

- `this.turns` holds every turn of the book; `this.thread` is the open thread's root id
  (null = main). `turnsOf(turns, thread)` is the conversation on screen; use it (not
  `this.turns`) for anything per-conversation (retry, "last turn" checks).
- Main view: under each answered question, a thread link ("Reply in thread" / "N follow-ups", `ChatList`).
- Thread view: `#thread-bar` (Back, title), the root question and answer (`.thread-root`), a
  divider, then the follow-ups. Follow-ups whose anchor equals the root's don't repeat
  the chip and quote.
- **A thread only digs into its root's place.** In a thread, `currentAnchor()` is always the
  root's anchor (the pill says "Follow-up on …"). `askAbout()` with another place (popover
  Ask, A, a note's ✨) leaves the thread for the main conversation, keeping the typed text;
  the same place (`samePlace`) stays in the thread. `send()` forces the root's anchor too,
  and so does the backend. Plain selection never changes where a question goes.
- `send(question, anchor, threadId)` captures the thread at send time, so switching views
  while it's sent doesn't misfile the question.
- `showTurn(id)` (highlight clicks) switches to the conversation the turn is in.
- Esc (empty input, or not typing) and the back arrow go back to main, scrolled to the root.
- One answer streams at a time across main and threads.

## Sending (`AiChat.send` → `ask`)

- `sending` is claimed before the first await (blocks double submits); `streaming` is
  set once the backend returns `AskStarted`. One question at a time.
- Pages offered: for a selection, its page(s) + the page before; for a view, the visible
  pages. In a thread, also the visible pages beyond the thread's place (`pagesBeyond`,
  sent as `viewing`; the pill shows "+ p. 197 on screen"): the question stays about the
  thread's place, but the reader often reads on while following up. The backend drops
  pages already in the live conversation.
- Captures `bookId` at the start and bails out if the book changed meanwhile.
- Errors show on the status line (`Composer.showStatus`) and restore the typed question.

## Events from the backend

`window.readbuddy.ai.onEvent`: `delta` / `done` / `error` for the current `requestId`
(others are ignored), and `memory` (compaction progress) for the current book. After a
memory `done`, only the `inWindow` flags are refreshed in place. Don't replace
`this.turns` while an answer may be streaming.

## Rendering

- `AiChat.render()` redraws: the list (`ChatList.draw`), the empty state, the highlights and
  Send/Stop. Answers' Markdown is cached per turn (`TurnView`, `rendered`) and cloned, so
  redraws don't re-parse. While streaming, `ChatList.queueStreamFrame` redraws only the
  streaming answer, once per frame.
- Compacted turns (`inWindow: false`) stay visible above a divider (not faded: that broke contrast).
- User turns show chips: memory (notes recalled) and anchor (jumps to the place), then the
  selected passage as a quote (3 lines, click to expand), then the question.
  The selection popover only has **Ask**, which focuses the input. The only canned
  questions are the starters in the empty panel (`#ai-start`), sent as typed text with
  the current anchor. (`turns.action` remains in the DB for questions from older versions.)
- **Empty panel:** `hasKey` (from `ai.hasKey()`, refreshed when the tab opens and after the key
  changes) picks `#ai-setup` (no key: paste the key inline, `KeySetup`) or `#ai-start`
  (starters). Asking without a key while the setup shows doesn't open the dialog: the question
  stays in the input, `afterKey` sends it once Connect works. The dialog is the fallback
  (existing conversation, `needsKey` errors, Settings).
- **Screen readers:** `#chat-messages` is `role="log"` with `aria-live="off"` (it's redrawn per
  frame while streaming). `ChatList.announce()` writes to `#sr-status`; `announceAnswer` reads
  the finished answer once (first 1200 characters).
- Highlights: one per distinct passage (deduplicated by rects), set with `setMarks('chat', …)`;
  clicking one calls `showTurn`.
- Questions that carried the reader's own notes show a `notes-chip` ("your notes · 2",
  `Turn.readerNotes`); clicking it shows the note (`NotesPanel.show`).
- Model output is untrusted: always go through `renderMarkdown`, never `innerHTML`.
- **Tool steps** (`Turn.toolSteps`, live via the `steps` event, which replaces the list):
  `fillAnswer` splits the text at each step's `at` and puts the steps between the parts
  (consecutive steps share a `.tool-steps` group; Markdown is cached per part,
  `rendered` keyed `turnId:start`). A step with `change` is a `.note-change` card: what
  happened, the place chip (shows the note), old text struck through / new text (plain
  `textContent`), Undo (`ai.undoNoteChange`, then `NotesPanel.refresh` so the Notes tab
  reloads). Other steps (searches, no-op updates, errors) are one quiet `.tool-step` line,
  a `<details>` when there's `detail`; `openSteps` keeps expanded ones open across the
  per-frame redraws. `running` steps pulse and are dropped when the answer ends.
  "Thinking" also shows after a finished step at the end (Claude reading the result).
- Answers from before steps were stored show their change cards at the end.
