# src/main: the backend (Electron main process)

Plain Node.js. Owns the window, the menu, files, the API key, every Claude call and
the SQLite database. The UI reaches it only through IPC (handlers in `index.ts`).

## Modules

| File | Responsibility | Key exports |
|---|---|---|
| `index.ts` | window lifecycle, menus, IPC handlers, opening books | (none: entry point) |
| `settings.ts` | app-wide settings JSON (theme), applied before the window exists | `getTheme`, `setTheme`, `applyTheme` |
| `ai.ts` | API key (safeStorage), asking Claude (streaming), compaction trigger, error messages | `ask`, `cancel`, `compact`, `hasKey`, `setKey`, `clearKey` |
| `session.ts` | the conversation: storing turns, replaying them as API messages | `insertTurn`, `finishAnswer`, `loadTurns`, `apiMessages`, `pagesInWindow`, `deleteTurns`, `streamingIds` |
| `memory.ts` | compaction into per-anchor notes, the recall hook | `recallFor`, `memoryBlock`, `selectForAuto/Manual`, `compactExchanges`, `sessionSummary`, `anchorKey` |
| `db.ts` | opens `readbuddy.db`, runs migrations | `getDb` |

Layering: `index.ts` → `ai.ts` → `session.ts` / `memory.ts` → `db.ts`. `session` and
`memory` never call Claude; `memory.compactExchanges` receives a client from `ai.ts`.

## Asking a question (`ai.ask`)

1. `session.pagesInWindow`: pages whose text is already in the live conversation; only
   new pages are sent.
2. `memory.recallFor(anchor)`: notes for the same passage, then same pages, then
   neighbouring pages, at most 5, skipping notes already recalled in the live window
   (matched by `id@updated_at`).
3. `composeQuestion`: memory block, then new `<page>` texts, then where the reader is
   (passage or "I'm looking at…"), then the question. Stored as `turns.content`.
4. Insert the user turn and an empty assistant turn, add it to `streamingIds`, start `stream()`, and
   return `AskStarted` right away. The answer streams back as `AiEvent`s.
5. `stream()`: system prompt + book title, `session.apiMessages` (running summary first,
   then live turns), adaptive thinking, medium effort, top-level `cache_control`,
   server-side refusal fallback. `finish()` writes the answer once. A request is
   registered in `running` before the first await, so Stop always works.
6. If the prompt (input + cache read + cache write tokens) passed `COMPACT_AT_TOKENS`,
   start `compact(…, 'auto')`.

## Memory / compaction (`memory.ts`)

- Exchanges = a question + its answers, from turns with `in_window = 1`.
- Auto keeps the last 2 exchanges plus as many as fit in `KEEP_CHARS`; manual keeps the last one.
- Answered exchanges are grouped by `anchorKey` (`passage:<page>:<fnv hash>` or
  `pages:<sorted pages>`). One Claude call (structured output: `{notes:[{key,note}], summary}`)
  merges each group into that key's single note and updates the running summary.
- **No snowball:** the summarizer sees `turn.text` (questions as typed) and answers, never
  `content` (which contains injected pages and recalled notes).
- Unanswered (failed) exchanges in the compacted range are just retired, without notes.
- All writes (notes upsert, `in_window = 0`, summary) happen in one transaction; if any
  group's note is missing, nothing changes.
- `ai.compact` holds a per-book lock (`compacting`), taken before any await.

## Database (`db.ts`)

`node:sqlite` (built into Electron's Node), WAL mode. Schema changes are **append-only
migrations** in `MIGRATIONS`, tracked with `PRAGMA user_version`. Never edit an old
migration; add a new one.

| Table | Rows |
|---|---|
| `turns` | one per message: `role`, `text` (as typed / answer), `action`, `error`, `anchor` JSON, `content` (exactly what Claude was sent), `pages_sent` JSON, `in_window`, `recalled` JSON |
| `notes` | one per (book, anchor key): `kind`, `pages`, `passage`, `rects`, `note`, `source_turns`, `updated_at` (doubles as the version) |
| `session_state` | per book: the running `summary` |

Books are identified by the PDF's fingerprint (`bookId`), not by path.

## Window and books (`index.ts`)

- `mainWindow` is nulled on `closed` (macOS keeps the app alive with no window).
- Books (command line, macOS Open With, which can arrive before `ready`) are queued in
  `pendingBooks` and sent once the page reports `rendererReady`. `windowReady` resets on reload.
- Menu items that the UI handles go out as `IPC.command` strings (`'ai-settings'`, `'ai-compact'`).

## Gotchas

- `@anthropic-ai/sdk` beta namespace (`client.beta.messages`) is used for the fallback beta.
- `describeError` maps SDK error classes to plain-language messages; add new cases there.
- Anything that streams must end in exactly one `done` or `error` event per `requestId`.
