# ReadBuddy: guide for AI agents

A PDF reader with an AI reading companion. Electron + TypeScript + PDF.js, built with
electron-vite. The owner is learning systems programming and AI with this project, so
code comments explain *why*, in plain language. Keep that style.

This file is the map. Each area has its own `CLAUDE.md` with the details. Read it
when you work there (Claude Code loads it automatically when you open files in
that folder).

## The three processes

```
main (Node)        src/main/       backend: window, menu, files, API key, Claude calls, SQLite
   ▲ IPC
preload            src/preload/    the bridge: exposes window.readbuddy, nothing else
   ▲
renderer (Chromium) src/renderer/  the UI: PDF.js viewer, reading ruler, AI chat, notes
shared             src/shared/api.ts   types + IPC channel names used by both sides
```

| Area | What lives there | Details |
|---|---|---|
| `src/main/` | Claude calls, conversation storage, memory/compaction, SQLite, menus | `src/main/CLAUDE.md` |
| `src/renderer/` | the UI shell, PDF.js wiring, toolbar, popovers, keyboard | `src/renderer/CLAUDE.md` |
| `src/renderer/src/ruler/` | reading ruler: PDF text, then lines, then units (line/sentence/paragraph), then the frosted paper | `src/renderer/src/ruler/CLAUDE.md` |
| `src/renderer/src/ai/` | chat panel, anchors, highlights, page text for Claude, Markdown | `src/renderer/src/ai/CLAUDE.md` |
| `src/renderer/src/notes/` | the reader's own notes and to-dos (Notes tab) | `src/renderer/src/notes/CLAUDE.md` |
| `src/shared/api.ts` | every type that crosses IPC, the `ReadBuddyApi` interface, the `IPC` channel names | read it first for any cross-process change |
| `src/preload/index.ts` | implements `ReadBuddyApi` with `ipcRenderer` | tiny, one entry per API method |

## Rules that hold everywhere

- **The API key never reaches the renderer.** It's stored encrypted (`safeStorage`) and
  only `src/main/ai.ts` reads it. The UI can set or clear it, never read it.
- **The renderer has no Node access** (`contextIsolation`, `sandbox`, no `nodeIntegration`).
  Anything needing files, network or the DB goes through IPC.
- **Every question and note is anchored.** It's about a selection (`kind: 'selection'`)
  or pages (`kind: 'view'`) (see `Anchor` in `src/shared/api.ts`). Storage, memory,
  highlights and chips all key off anchors.
- **Two kinds of "notes", never mixed:** *memory notes* (`notes` table, `memory.ts`) are
  what Claude writes when compacting; *reader notes* (`reader_notes`, `readerNotes.ts`,
  the Notes tab) are the reader's own, editable. In the UI they're "memory" and "notes".
- **The conversation sent to Claude is append-only.** User turns are stored exactly as
  sent (`turns.content`) and replayed byte for byte, so prompt caching keeps working.
  Never rewrite earlier turns; put new context (page text, recalled notes) in the new
  user turn. Only compaction changes the prefix, on purpose. Answers that used tools are
  stored as their exact API messages (`turns.blocks`) and replayed as they are, with
  thinking dropped once the answer is finished. The tool list and system prompt never
  change between requests (they're part of the prefix).
- **Claude changes reader notes only through its tools, only when asked**, and every
  change is shown in the chat with Undo (`src/main/noteTools.ts`).
- **Side threads stay out of the main conversation.** A thread's request is the main
  conversation + a generated header + the thread (`turns.thread_id`); the main
  conversation never includes thread turns. A thread only digs into its root question's
  place: another passage starts in the main conversation. See `src/main/CLAUDE.md`.
- **The renderer opens books only through the backend:** the Open dialog, or a path from the
  backend's own recent list (`recent.open` refuses anything else).
- **Positions on a page are fractions (0–1) of the page size** (`PageRect`), so they
  survive zoom and layout changes.
- **Our overlays (ruler, highlights) live in the scroll container, never inside PDF.js
  page elements:** PDF.js rebuilds those whenever it re-renders.

## Adding a cross-process feature (checklist)

1. Types and channel name in `src/shared/api.ts` (`ReadBuddyApi` and `IPC`).
2. Bridge method in `src/preload/index.ts`.
3. Handler in `src/main/index.ts` (`ipcMain.handle`, or `.on` for fire-and-forget).
   Streams go back as events on one channel (see `AiEvent`, `IPC.aiEvent`).
4. Use it from the renderer via `window.readbuddy`.

## Commands

```bash
npm install            # also downloads the Electron binary
npm run dev            # live reload
npm start -- some.pdf  # build, then open a file
npm run typecheck      # three tsconfigs: node side, web side, tests
npm run build          # production build into out/
npm test               # unit tests (Vitest, tests/unit/)
npm run test:e2e       # end-to-end tests (Playwright + Electron, tests/e2e/); builds first
xvfb-run -a npm run coverage   # both suites with coverage → coverage/coverage-final.json
npx fallow             # code health (reads that coverage for CRAP scores)
```

**Verify a change** with `npm run typecheck`, `npm test` and `npm run test:e2e` (under
`xvfb-run -a` on Linux without a display), then `npx fallow`.

- **Unit tests** cover the pure modules (no DOM, no Electron): text → lines → units,
  ruler positions and scrolling, chat places/turns/steps, highlights' rects, zoom, and the
  backend's session, memory, reader notes and note tools (on a temporary SQLite database;
  `tests/unit/electronStub.ts` stands in for Electron). Keep logic you want to test out of
  modules that import `markdown.ts` (DOMPurify needs a real DOM).
- **End-to-end tests** drive the built app with Playwright's `_electron` driver against a
  fake Anthropic server (`tests/e2e/fakeAnthropic.ts`): `ANTHROPIC_BASE_URL` points the app
  at it, each test gets its own `--user-data-dir`. Long tests are named steps (`test.step`).
  A question containing `[[tools: …]]` scripts the fake's tool calls (see the fake).
- **fallow** (`.fallowrc.json`) also enforces the process boundaries (renderer, main,
  preload only share `src/shared`) and house rules (`fallow-rules.json`: no Node in the
  renderer, no HTML injection, the API key stays in `ai.ts`). Fix findings for real:
  no suppressions or raised thresholds.

Dev-only knobs: `READBUDDY_COMPACT_AT` (tokens before auto-compaction, default 100000),
`READBUDDY_KEEP_CHARS` (how much recent conversation compaction keeps live).

## Conventions

- TypeScript strict, ES modules, no framework in the UI (plain DOM, `$()` helpers).
- Prefer platform built-ins over dependencies (`node:sqlite`, `Intl.Segmenter`,
  `safeStorage`). Current runtime deps: `pdfjs-dist`, `@anthropic-ai/sdk`, `marked`, `dompurify`.
- Claude model: `claude-opus-5-5` (chat and memory notes), set in `src/main/ai.ts`.
- Comments: explain the reason and the trap, not the obvious. Short sections with
  `// --- Name ---` headers in longer files.
- User-facing docs live in `README.md`. Keep it in sync when behaviour changes.

## Planned (not built yet)

- A `recall` tool Claude can call: topic search over memory notes and the book
  (SQLite FTS5 keyword search first, then local embeddings). Position-based injection of
  the current pages stays; retrieval *finds* places, and the page text is still what Claude reads.
  The tool loop, storage and replay already exist (note tools): it's one more entry in
  `noteTools.ts`-style definitions plus a `runTool` case. Adding a tool changes the tool
  list, so every book's cache restarts once.
- Book indexing for retrieval: reuse `ruler/lines.ts` (reading order, paragraphs), drop
  repeating headers/footers and TOC/index pages, chunk by paragraph with the section path.
