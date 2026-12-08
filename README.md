# ReadBuddy

A PDF reader with a built-in AI reading companion: select a passage (or just read) and ask Claude about it, in one continuous conversation per book that remembers earlier questions. Plus an ADHD-friendly reading ruler that frosts everything below the line you're reading.

**Stack:** [Electron](https://www.electronjs.org) + TypeScript + [PDF.js](https://mozilla.github.io/pdf.js/) (Mozilla's PDF engine, the one inside Firefox), built with [electron-vite](https://electron-vite.org).

## How it's put together

Electron runs two kinds of processes, like a backend and a frontend:

```
┌──────────── main process (Node.js) ────────────┐
│ src/main/                                      │
│ window, menu, files, API key (encrypted),      │
│ Claude calls, conversation + memory in SQLite  │
└───────────────▲────────────────────────────────┘
                │ IPC (messages)
┌───────────────┴─ preload (the bridge) ─────────┐
│ src/preload/index.ts                           │
│ exposes a tiny API as window.readbuddy         │
└───────────────▲────────────────────────────────┘
                │
┌───────────────┴─ renderer (Chromium) ──────────┐
│ src/renderer/                                  │
│ PDF.js viewer (canvas per page + selectable    │
│ text layer), reading ruler, AI chat panel      │
└────────────────────────────────────────────────┘

src/shared/api.ts   types used by both sides (defined once)
```

The UI has no Node.js or file system access. It can only call what the preload exposes.

**For AI agents and contributors:** `CLAUDE.md` is the map of the codebase, and each area (`src/main/`, `src/renderer/`, `src/renderer/src/ruler/`, `src/renderer/src/ai/`) has its own `CLAUDE.md` with its design, invariants and gotchas.

## Run

Requires Node.js 22+.

```bash
npm install
npm run dev                    # live-reloading dev mode
npm start -- ~/books/some.pdf  # build, then open a file straight away
```

`npm install` also downloads the Electron binary (~100 MB), so the first install takes a minute.

- **Open:** button, ⌘O / Ctrl+O, or "Open With" on macOS. The start screen also lists your recent books (one click to reopen) and what the app can do (Ask, Ruler, Notes, with their keys)
- **Zoom:** ⌘+ / ⌘− (Ctrl on Windows/Linux), ⌘0 for fit width
- **Select & copy text:** just drag; ⌘C copies
- **Toolbar:** open │ page │ zoom │ page layout (book icon: single page, two pages, or book-style spreads), reading ruler, Notes (notepad icon), **Ask** (the labelled blue button) │ **Settings** (sliders icon, far right, always there even with no book open): system / light / dark appearance (also under View → Appearance), the Anthropic API key, and single-key shortcuts on/off

## Reading ruler

A sheet of frosted glass over everything below what you're reading, except it knows where the lines, sentences and paragraphs are. Turn it on with **R** or the ruler icon in the toolbar; the small **▾** next to it opens the settings.

| Key | Does |
|---|---|
| `R` | Ruler on / off |
| `A` / `N` | Ask about / write a note on your selection, or the text above the ruler |
| `↓` `↑` or `J` `K` | Move the ruler down / up (crosses pages) |
| `1` `2` `3` | Move by line / sentence / paragraph |
| `Shift`+`↓` `↑` or `]` `[` | Jump a whole paragraph |
| `Option`+click (`Alt`+click) | Move the ruler to that spot (a plain click never moves it, so selecting text is undisturbed) |

- The ruler is pure frosted glass: no tint, just **Blur** (adjustable), so the page keeps its own colors.
- **Scrolling:** "Ruler stays put" keeps the ruler's edge at one height on screen while the book slides up underneath (both run on one animation clock, so the edge doesn't wobble); "Ruler moves" moves the ruler down the screen instead. A long paragraph that doesn't fit above the edge keeps its first line in view.
- The ruler always covers whole lines: it starts under the last line of the current sentence, even if the next sentence starts on that line. A sentence that wouldn't move the ruler (it ends on the same line) is skipped.
- If the ruler is off-screen, a **Back to the ruler** button appears.
- **Single-key shortcuts** (R, A, N, J/K, 1–3, [ ]) can be turned off under Settings, e.g. if you use voice control. Arrow keys and ⌘ shortcuts keep working.
- Settings, plus page, zoom, layout and reading position per book, are remembered.

Sentences come from `Intl.Segmenter` (the browser's built-in sentence splitter), with fixes for abbreviations like "e.g." and tiny fragments; code listings go line by line.

How it finds lines: PDFs don't contain lines, only text fragments at coordinates. `src/renderer/src/ruler/lines.ts` rebuilds them from geometry: it groups fragments by height, detects column gutters, orders lines column by column, and marks paragraph starts by indentation, spacing or a short previous line.

## Notes and to-dos

Your own notes, anchored to the book like questions. Select text and click **Note**, or press **N** to note your selection, the text above the ruler, or else the current page. They live in the **Notes** tab of the side panel (notepad icon in the toolbar), in reading order under their chapter, and passages you wrote about are highlighted in green with an underline (questions are yellow, no underline, so the two differ by shape too, not just colour). Click a note's **¶ p. 12** chip to jump to it, or a green highlight to find its note.

- **To-dos:** tick **To-do** while writing a note to give it a checkbox. The **To-dos** filter lists them (open ones first), and the tab shows how many are open.
- **Claude reads them:** when you ask near a note (same passage, same page, or the page next to it), the note goes along with your question, so Claude knows what you found important or wanted to come back to. Your question then shows a **your notes · 2** chip. A note is sent again only if you edited it or it has left the live conversation. Each note has a ✨ button to ask Claude about its place.
- **Edit and delete** freely (deleting can be undone for a few seconds).
- **Ask Claude to change them:** "make my note on this page shorter", "turn that into a to-do", "tick off the reread one", "delete my notes about caches". Claude has tools to find, add, change and delete your notes, and it's told to use them only when you ask. Everything Claude does shows up in its answer, where it happened: a change is a card (what it did, the old text struck through, the new text) with **Undo**; a search, a change that wasn't needed, or an error is a quiet one-line row you can click for details (e.g. which notes a search found). A step shows up as soon as Claude starts it ("Searching your notes…"). Notes whose words Claude wrote carry a small ✨; editing the text yourself makes it yours again. Undo refuses if you've changed the note since, so it never overwrites your own edit.
- **Export:** **Export…** in the Notes tab (or File → Export Notes…) saves all of a book's notes as Markdown: open to-dos first, then every note by chapter with its passage quoted. Ready for Obsidian or any notes app.

Notes are stored in the same SQLite file as the conversation (`reader_notes` table).

## Ask AI

One continuous conversation per book, docked on the right (sparkle icon, ⌘J / Ctrl+J), like a code editor's chat panel. Every question carries an **anchor**, i.e. where it was asked:

- **a selection:** select text (with the mouse or the keyboard) and click **Ask** in the small bar above it (then type your question); or press **A** to ask about your selection or the text just above the ruler;
- **the view:** with nothing selected, the pages on screen.

The line above the input always shows which one the next question will include. After an answer about a passage, the next question stays on it (**Still on ¶ p. 12**) while it's on screen, so a quick follow-up just works; scroll away, pick another passage or click × to drop it.

**Getting started:** with nothing asked yet, the panel offers three starters (**Explain this simply**, **What's the key idea here?**, **Quiz me on this**) that ask about what's on screen in one click. Answers are read out by screen readers when they finish. Your messages show it as a chip (**¶ p. 65** for a passage, **pp. 64–65** for what was on screen) that jumps back to the place; passages you asked about are highlighted, and clicking a highlight finds the question in the chat. Drag the panel's left edge to resize it (double-click to reset).

**Side threads:** under each answer there's **Reply in thread**. It opens a thread for follow-ups on that one answer, so digging deeper doesn't scatter the main conversation (once it has replies, the link shows **3 follow-ups**). Follow-ups are always about the same place as the original question (the input says **Follow-up on ¶ p. 12**). If you've read on since, the pages on your screen go along too (**+ p. 13 on screen**), so you can ask about what's in front of you without leaving the thread. Choosing another passage while in a thread (**Ask**, **A**, or ✨ on a note) takes you back to the main conversation with it, keeping what you typed, so a new topic never gets buried in a thread you forgot you were in. **←** or **Esc** goes back. Claude sees the main conversation plus the thread, so it knows the context; the main conversation never sees the thread. When older messages are compacted, a thread goes into memory together with its question, so its insights come back as notes when you return to that passage.

**Setup:** with no key yet, the Ask panel *is* the setup: create a key at console.anthropic.com (billing must be set up, a Claude.ai subscription doesn't include API access), paste it, **Connect**. A question typed before that is kept and sent once the key works. You pay Anthropic per question; follow-ups cost less because pages Claude already has aren't sent again. You can also change the key under Settings → API key or ReadBuddy → AI Settings…. It's checked with Anthropic, then stored encrypted with the system keychain (Electron `safeStorage`). Alternatively, set `ANTHROPIC_API_KEY` before starting the app.

**How it works:** the UI never sees the key; the backend (`src/main/ai.ts`) calls Claude Opus 5.5 with streaming. Each question is sent with the text of the relevant pages, but **a page's text is only sent the first time** it's needed in the conversation; later questions refer back to it. Each user turn is stored exactly as sent and replayed byte for byte, so every request starts with the previous one unchanged and **prompt caching** rereads the conversation at about a tenth of the price.

**Storage:** SQLite (`readbuddy.db` in the app's data folder, via Node's built-in `node:sqlite`): one row per message, with its anchor, the exact text Claude was sent, and which pages it introduced. Threads from earlier versions are imported automatically.

**Tools:** an answer where Claude changed your notes is a small loop: Claude asks for a tool (say `update_note`), the backend runs it against the database and sends back the result, Claude continues, until it answers without asking for another tool. Those messages (tool calls, results, reply) are stored with the answer and replayed exactly as sent, so caching keeps working. Claude's private reasoning ("thinking") is sent back only while that loop is running, then dropped from the replay, the same for every answer, which keeps each request an unchanged continuation of the last (newer Claude models check that).

**Memory (infinite-feeling context):** when a request's prompt passes ~100k tokens (or via ReadBuddy → Compact AI Conversation Now), older exchanges are compacted. They're grouped by anchor (a passage, or a set of pages viewed), and one Claude Opus 5.5 request merges each group into that anchor's note (one evolving note per anchor, never duplicates) and updates a running summary of the whole conversation. The summarizer only sees questions as typed and answers, never the page text or recalled notes injected into questions, so memory is never summarized back into memory. Failed questions in the compacted range simply leave the conversation. Before each question, a recall hook injects notes for the same passage, the same pages, then neighbouring pages (skipping ones already in the live conversation). The live conversation is then: running summary, recent exchanges. In the chat, compacted messages stay readable below a divider, and questions that recalled notes show a **memory · p. 65** chip. Notes live in the `notes` table (`src/main/memory.ts`).

## Other scripts

```bash
npm run typecheck   # TypeScript checks (main, renderer, tests)
npm run build       # production build into out/
npm test            # unit tests (Vitest): the pure logic, no Electron needed
npm run test:e2e    # end-to-end tests (Playwright drives the real app against a fake Claude API)
npm run coverage    # both suites with coverage, merged into coverage/coverage-final.json
npx fallow          # code health: dead code, duplication, complexity, boundaries
```

The end-to-end tests build the app first and need a display; on Linux without one, run them
under `xvfb-run -a` (e.g. `xvfb-run -a npm run coverage`).

Dev-only environment variables: `READBUDDY_COMPACT_AT` (prompt tokens before automatic compaction, default 100000) and `READBUDDY_KEEP_CHARS` (how much recent conversation compaction keeps live). Handy for seeing memory work without a 100k-token conversation.
