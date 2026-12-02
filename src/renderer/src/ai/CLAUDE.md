# src/renderer/src/ai: the chat panel (UI side of Ask AI)

The renderer half of the AI feature. It collects *where* a question was asked and *what
page text* might help, then hands everything to the backend (`src/main/ai.ts`), which
decides what Claude actually gets. No API key or Claude calls here.

| File | Responsibility |
|---|---|
| `chat.ts` | `AiChat`: the single per-book conversation UI, composer, streaming, memory status, key dialog, panel resize |
| `highlights.ts` | `HighlightLayer` (draws passage highlights, hit-tests clicks) and `anchorFromSelection` |
| `bookText.ts` | `BookText`: page text in reading order (via `ruler/lines.ts`), chapter name from the PDF outline |
| `markdown.ts` | `renderMarkdown`: marked + DOMPurify, raw HTML shown as text, links open externally |

## Anchors

- `anchorFromSelection(selection)`: `kind: 'selection'`, the text, pages, and one
  `PageRect` (fractions of the page) per line.
- `ReadingRuler.currentAnchor()`: same shape, from the unit under the ruler (A key).
- With nothing chosen, `AiChat.currentAnchor()` is `kind: 'view'` with `host.visiblePages()` (max 3).
- The pill above the input always shows the anchor the next question will use.

## Sending (`AiChat.send` → `ask`)

- `sending` is claimed before the first await (blocks double submits); `streaming` is
  set once the backend returns `AskStarted`. One question at a time.
- Pages offered: for a selection, its page(s) + the page before; for a view, the visible
  pages. The backend drops pages already in the live conversation.
- Captures `bookId` at the start and bails out if the book changed meanwhile.
- Errors show on the status line (`showStatus`) and restore the typed question.

## Events from the backend

`window.readbuddy.ai.onEvent`: `delta` / `done` / `error` for the current `requestId`
(others are ignored), and `memory` (compaction progress) for the current book. After a
memory `done`, only the `inWindow` flags are refreshed in place. Don't replace
`this.turns` while an answer may be streaming.

## Rendering

- `render()` redraws the list; answers' Markdown is cached per turn (`rendered`) and
  cloned, so redraws don't re-parse. While streaming, `queueStreamRender` redraws only
  the streaming answer, once per frame.
- Compacted turns (`inWindow: false`) stay visible, faded, above a divider.
- User turns show chips: memory (notes recalled) and anchor (jumps to the place), then the
  selected passage as a quote (3 lines, click to expand), then the question.
  There are no canned questions: the selection popover only has **Ask**, which focuses the input.
  (`turns.action` remains in the DB for questions from older versions.)
- Highlights: one per distinct passage (deduplicated by rects); clicking one calls `showTurn`.
- Model output is untrusted: always go through `renderMarkdown`, never `innerHTML`.
