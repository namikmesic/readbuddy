# ReadBuddy

A PDF/e-book reader with an integrated AI assistant (eventually). Right now: a PDF viewer with continuous scrolling, selectable text, zoom and page navigation.

**Stack:** [Electron](https://www.electronjs.org) + TypeScript + [PDF.js](https://mozilla.github.io/pdf.js/) (Mozilla's PDF engine, the one inside Firefox), built with [electron-vite](https://electron-vite.org).

## How it's put together

Electron runs two kinds of processes, like a backend and a frontend:

```
┌──────────── main process (Node.js) ────────────┐
│ src/main/index.ts                              │
│ window, menu, file dialog, reading files       │
│ later: Claude API key + calls, SQLite          │
└───────────────▲────────────────────────────────┘
                │ IPC (messages)
┌───────────────┴─ preload (the bridge) ─────────┐
│ src/preload/index.ts                           │
│ exposes a tiny API as window.readbuddy         │
└───────────────▲────────────────────────────────┘
                │
┌───────────────┴─ renderer (Chromium) ──────────┐
│ src/renderer/                                  │
│ toolbar + PDF.js viewer: canvas per page,      │
│ invisible selectable text layer on top         │
└────────────────────────────────────────────────┘

src/shared/api.ts   types used by both sides (defined once)
```

The UI has no Node.js or file system access. It can only call what the preload exposes.

## Run

Requires Node.js 22+.

```bash
npm install
npm run dev                    # live-reloading dev mode
npm start -- ~/books/some.pdf  # build, then open a file straight away
```

`npm install` also downloads the Electron binary (~100 MB), so the first install takes a minute.

- **Open:** button, ⌘O / Ctrl+O, or "Open With" on macOS
- **Zoom:** ⌘+ / ⌘− (Ctrl on Windows/Linux), ⌘0 for fit width
- **Select & copy text:** just drag; ⌘C copies
- **Toolbar:** open │ page │ zoom │ display options (book icon: single page, two pages, or book-style spreads; system / light / dark appearance, also under View → Appearance), reading ruler, Ask AI (sparkle icon)

## Reading ruler

A sheet of frosted glass over everything below what you're reading, except it knows where the lines, sentences and paragraphs are. Turn it on with **R** or the ruler icon in the toolbar; the small **▾** next to it opens the settings.

| Key | Does |
|---|---|
| `R` | Ruler on / off |
| `↓` `↑` or `J` `K` | Move the paper down / up (crosses pages) |
| `1` `2` `3` | Move by line / sentence / paragraph |
| `Shift`+`↓` `↑` or `]` `[` | Jump a whole paragraph |
| `Option`+click (`Alt`+click) | Move the paper to that spot (a plain click never moves it, so selecting text is undisturbed) |

- The paper is pure frosted glass: no tint, just **Blur** (adjustable), so the page keeps its own colors.
- **Scrolling:** "Paper stays put" keeps the paper edge at one height on screen while the book slides up underneath (both run on one animation clock, so the edge doesn't wobble); "Paper moves" moves the paper down the screen instead. A long paragraph that doesn't fit above the edge keeps its first line in view.
- The paper always spans whole lines: it starts under the last line of the current sentence, even if the next sentence starts on that line. A sentence that wouldn't move the paper (it ends on the same line) is skipped.
- If the paper is off-screen, a **Back to reading position** button appears.
- Settings, plus page, zoom, layout and reading position per book, are remembered.

Sentences come from `Intl.Segmenter` (the browser's built-in sentence splitter), with fixes for abbreviations like "e.g." and tiny fragments; code listings go line by line.

How it finds lines: PDFs don't contain lines, only text fragments at coordinates. `src/renderer/src/ruler/lines.ts` rebuilds them from geometry: it groups fragments by height, detects column gutters, orders lines column by column, and marks paragraph starts by indentation, spacing or a short previous line.

## Ask AI

Select text in the book and a small bar appears: **Explain**, **Simpler**, **Analogy**, or **Ask…** your own question. Or press **A** to ask about the selection, or about the text just above the ruler's paper. Answers stream into a side panel (sparkle icon, ⌘J / Ctrl+J), one thread per passage, like comments in a shared document. The panel has two sizes: a **compact list** of all threads (default, so many fit), and a wider **chat view** of one thread (sized to the window, messages scroll, the input stays pinned at the bottom); **←** goes back to the list. Drag the panel's left edge to resize it (the list and the chat remember their own widths; double-click the edge to reset). Asked-about passages are highlighted in the book: click a highlight to open its thread, click a thread's quote to jump back to the passage. Threads are saved per book.

**Setup:** the first time you ask (or via ReadBuddy → AI Settings…), ReadBuddy asks for an Anthropic API key (create one at console.anthropic.com; billing must be set up, a Claude.ai subscription doesn't include API access). It's checked with Anthropic, then stored encrypted with the system keychain (Electron `safeStorage`). Alternatively, set `ANTHROPIC_API_KEY` before starting the app.

**How it works:** the UI never sees the key. It sends the passage and question to the backend (`src/main/ai.ts`), which calls Claude Opus 5.5 with streaming and sends the answer back token by token. Each question includes the book title, the chapter (from the PDF's table of contents), and the text of the page before, the page of, and the page after the passage, so references like "it" or earlier definitions make sense. That context is prompt-cached, so follow-ups in a thread are cheaper and faster. A typical question costs about 3 cents.

Threads are stored as JSON, one file per book, in the app's data folder (`~/Library/Application Support/readbuddy/books/` on a Mac).

## Other scripts

```bash
npm run typecheck   # TypeScript checks for both processes
npm run build       # production build into out/
```
