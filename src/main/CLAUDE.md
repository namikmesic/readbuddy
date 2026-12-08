# src/main: the backend (Electron main process)

Plain Node.js. Owns the window, the menu, files, the API key, every Claude call and
the SQLite database. The UI reaches it only through IPC (handlers in `index.ts`).

## Modules

| File | Responsibility | Key exports |
|---|---|---|
| `index.ts` | window lifecycle, menus, IPC handlers, opening books | (none: entry point) |
| `settings.ts` | app-wide settings JSON (theme, recent books), theme applied before the window exists | `getTheme`, `setTheme`, `applyTheme`, `addRecent`, `isRecent`, `listRecent` |
| `ai.ts` | API key (safeStorage), asking Claude (streaming), compaction trigger, error messages | `ask`, `cancel`, `compact`, `hasKey`, `setKey`, `clearKey` |
| `session.ts` | the conversation: storing turns, replaying them as API messages (main or a side thread) | `insertTurn`, `finishAnswer`, `loadTurns`, `apiMessages`, `pagesInWindow`, `threadRoot`, `pageRange`, `deleteTurns`, `streamingIds`, `saveToolRound`, `noteChanges`, `setNoteChanges` |
| `memory.ts` | compaction into per-anchor notes, the recall hook | `recallFor`, `memoryBlock`, `selectForAuto/Manual`, `compactExchanges`, `sessionSummary`, `anchorKey` |
| `readerNotes.ts` | the reader's own notes/to-dos: CRUD (soft delete), authorship, which ones go with a question, search, Undo helpers, Markdown export | `list`, `get`, `add`, `update`, `remove`, `restore`, `find`, `revert`, `undelete`, `includeFor`, `notesBlock`, `toMarkdown` |
| `noteTools.ts` | Claude's note tools: definitions (`NOTE_TOOLS`), input validation, running one (`runTool`, with a summary for the reader), Undo of a change (`undoChange`) | `NOTE_TOOLS`, `runTool`, `runningLabel`, `undoChange` |
| `db.ts` | opens `readbuddy.db`, runs migrations, transactions | `getDb`, `inTransaction` |

Layering: `index.ts` → `ai.ts` → `noteTools.ts` → `session.ts` / `memory.ts` / `readerNotes.ts` → `db.ts`. `session` and
`memory` never call Claude; `memory.compactExchanges` receives a client from `ai.ts`.

## Asking a question (`ai.ask`)

1. `session.pagesInWindow`: pages whose text is already in the live conversation; only
   new pages are sent.
2. `memory.recallFor(anchor)`: notes for the same passage, then same pages, then
   neighbouring pages, at most 5, skipping notes already recalled in the live window
   (matched by `id@updated_at`).
3. `readerNotes.includeFor(anchor)`: the reader's own notes on the same passage (rects
   overlap), same pages, then neighbouring pages, at most 6, skipping any whose current
   version (`id@updated_at`) is in the live conversation. Recorded in `turns.reader_notes`.
4. `composeQuestion`: memory block, `<reader_notes>`, new `<page>` texts, where the reader
   is (passage or "I'm looking at…"; in a thread, plus "I'm now looking at…" for
   `req.viewing`, the pages on screen beyond the thread's place), then the question.
   Stored as `turns.content`.
5. Insert the user turn and an empty assistant turn, add it to `streamingIds`, start `stream()`, and
   return `AskStarted` right away. The answer streams back as `AiEvent`s.
6. `stream()`: system prompt + book title, `session.apiMessages` (running summary first,
   then live turns), adaptive thinking, medium effort, top-level `cache_control`,
   server-side refusal fallback. One `Answer` object follows the answer being written
   (text, tool rounds, steps, changes) and writes it to the database once (`finish`).
   A request is registered in `running` before the first await, so Stop always works.
7. If the prompt (input + cache read + cache write tokens) passed `COMPACT_AT_TOKENS`,
   start `compact(…, 'auto', thread)`.

## Tool use (`stream()` + `noteTools.ts`)

Every request carries `NOTE_TOOLS` (find/add/update/delete note; `strict`,
`eager_input_streaming`, `tool_choice` left at auto: forcing a tool is a 400 on this
model). `stream()` is a loop: while the reply stops with `tool_use`, run the calls, send
all results in **one** user message, request again. At most `MAX_TOOL_ROUNDS`.

- **History is built once per answer** (`apiMessages` before the loop), so every round
  sends the same prefix even if a compaction lands meanwhile.
- **Two copies of the rounds** (in `Answer`): `live` keeps thinking blocks (Claude needs them back
  mid-loop; they're bound to the exact prefix), `stored` drops them. `stored` is saved
  to `turns.blocks` after every round and replayed by `apiMessages` from then on. Dropping
  *all* thinking from finished answers is allowed by the history check and identical on
  every replay. Cost: the last answer is re-cached once on the next question.
- **`echo()`** prepares content to send back: no empty text blocks; after a server-side
  fallback, nothing but text from before the last `fallback` block (the block stays in
  place); tool calls only if we ran them. Only calls that survive `echo()` run.
- **Don't run tools** unless `stop_reason === 'tool_use'` (after `max_tokens`/`refusal` a
  call can be half-written). Input is validated in `runTool` (strict schemas, plus eager
  streaming means the server doesn't buffer-validate); bad input comes back as an
  `is_error` result with `INVALID_JSON`, so Claude can retry.
- **Stopped mid-answer:** the rounds so far are kept; the partial text of the unfinished
  round is appended. A stored answer may end with tool results; the next question then
  joins that user message (allowed: results first, then the text).
- **What Claude saw:** note versions in tool results are recorded in the assistant turn's
  `reader_notes`, so `includeFor` doesn't send them again while the answer is live.
- **Steps** (`ToolStep`): every call, for the chat. A `running` step is shown as soon as
  the `tool_use` block starts streaming (`streamEvent`), at `at` = the answer's text length
  then; after the round it's replaced by the finished step (`summary`/`detail` from
  `runTool`, `change` = index into the changes). Calls that don't run just disappear.
  The UI gets the whole list each time (`{type:'steps'}`, with `notesChanged`); only
  finished steps are stored (`turns.tool_steps`).
- **Changes** (`NoteChange`: added/updated/deleted, before/after) go to `turns.note_changes`. `undoChange` reverts one, refusing if the note
  was changed since (never overwrite the reader's edit); undoing a delete bumps the
  version so Claude is shown the note again.
- **Authorship:** `reader_notes.by_claude` is set when Claude adds a note or changes its
  text, cleared when the reader edits the text. To-do flags and ticks don't count.

## Reader notes (`readerNotes.ts`)

The reader's own notes and to-dos. Editable, unlike the conversation, so:
- `updated_at` is the version. It changes when the text or the to-do flag changes, **not**
  when a to-do is ticked off (that's `done_at`), so ticking doesn't resend the note.
- An edited note reaches Claude as a new version in a later question; earlier turns
  are never rewritten. Deleted notes (`deleted_at`, soft, for Undo) just stop being included.
- The anchor from the UI is cleaned (`cleanAnchor`) before it's stored.
- Export: `toMarkdown` (open to-dos first, then by chapter in reading order); the save
  dialog and file write live in `index.ts`.
- The summarizer never sees them (they're in `content`, which it doesn't read).

## Side threads

Follow-ups on one main-conversation question, kept out of the main conversation.
`turns.thread_id` = that question's id (NULL = main). Threads only hang off main
questions, never off thread turns (`threadRoot` checks). A thread question is always
about the root's place: `ask` replaces its anchor with the root's (the UI sends other
places to the main conversation). Turns stored before this rule may have other anchors;
nothing depends on them matching.

- **What Claude gets** (`apiMessages(book, before, threadId)`): the live main conversation,
  then a `<side_thread>` header, then the thread's live turns. Using the *current* main
  conversation (not a copy frozen at the root) means the prefix the last main question
  cached is reused.
- **The header is generated, not stored**, from DB state: "your answer is above" while the
  root is live; once the root is compacted, the root's answer is quoted instead, plus a
  line saying earlier thread messages are in memory. It only changes at compaction, so
  replays stay byte-identical between compactions.
- **Pages and recall** count the main conversation plus *this* thread
  (`(thread_id IS NULL OR thread_id = ?)`); other threads don't count.
- **The main conversation never includes thread turns** (`thread_id IS NULL` everywhere it's built).

## Memory / compaction (`memory.ts`)

- Exchanges = a question + its answers, from turns with `in_window = 1`.
- Auto keeps the last 2 exchanges plus as many as fit in `KEEP_CHARS`; manual keeps the last one.
- Answered exchanges are grouped by `anchorKey` (`passage:<page>:<fnv hash>` or
  `pages:<sorted pages>`). One Claude call (structured output: `{notes:[{key,note}], summary}`)
  merges each group into that key's single note and updates the running summary.
- **No snowball:** the summarizer sees `turn.text` (questions as typed) and answers, never
  `content` (which contains injected pages and recalled notes).
- Unanswered (failed) exchanges in the compacted range are just retired, without notes.
- **Threads live and die with their root:** thread exchanges are compacted when their root
  question isn't among the main exchanges kept live, except the thread being asked in
  (`Keep.thread`) and anything still streaming (`Keep.streaming`). They're grouped by
  anchor like everything else, so they merge into the root passage's note, marked
  `kind="follow-up"` for the summarizer.
- Exchanges are built per conversation: an answer belongs to the latest question *with the
  same `thread_id`* (threads interleave with the main conversation by id).
- All writes (notes upsert, `in_window = 0`, summary) happen in one transaction
  (`db.inTransaction`); if any group's note is missing, nothing changes.
- `ai.compact` holds a per-book lock (`compacting`), taken before any await.

## Database (`db.ts`)

`node:sqlite` (built into Electron's Node), WAL mode. Schema changes are **append-only
migrations** in `MIGRATIONS`, tracked with `PRAGMA user_version`. Never edit an old
migration; add a new one.

| Table | Rows |
|---|---|
| `turns` | one per message: `role`, `text` (as typed / answer, all rounds' text), `action`, `error`, `anchor` JSON, `content` (exactly what Claude was sent), `pages_sent` JSON, `in_window`, `recalled` JSON, `thread_id` (side thread's root question; NULL = main), `reader_notes` JSON (`[{id, version}]` included, or seen in tool results), `blocks` JSON (answers that used tools: the API messages, no thinking), `note_changes` JSON, `tool_steps` JSON |
| `notes` | one per (book, anchor key): `kind`, `pages`, `passage`, `rects`, `note`, `source_turns`, `updated_at` (doubles as the version) |
| `session_state` | per book: the running `summary` |
| `reader_notes` | the reader's notes: `anchor` JSON, `chapter`, `text`, `todo`, `done_at`, `created_at`, `updated_at` (version, only goes up), `deleted_at` (soft delete), `by_claude` |

Books are identified by the PDF's fingerprint (`bookId`), not by path.

## Window and books (`index.ts`)

- `mainWindow` is nulled on `closed` (macOS keeps the app alive with no window).
- Books (command line, macOS Open With, which can arrive before `ready`) are queued in
  `pendingBooks` and sent once the page reports `rendererReady`. `windowReady` resets on reload.
- Recent books (start screen): `openBook` adds the path (`addRecent`, max 6). `IPC.recentOpen` only
  opens a path that's already on that list (`isRecent`), so the page can't open arbitrary files.
- The menu is built from small parts (`appMenu`, `fileMenu`, `viewMenu`, `aiItems`: on macOS
  the AI items sit in the app menu, elsewhere in File).
- Menu items that the UI handles go out as `IPC.command` strings (`'ai-settings'`, `'ai-compact'`, `'notes-export'`).

## Gotchas

- `@anthropic-ai/sdk` beta namespace (`client.beta.messages`) is used for the fallback beta.
- The API key uses the **async** `safeStorage` calls (`isAsyncEncryptionAvailable`,
  `encryptStringAsync`, `decryptStringAsync`); the sync ones are deprecated and block the
  main process while the OS keychain answers. If `decryptStringAsync` says
  `shouldReEncrypt`, `loadKey` saves the key again. Writes go to a temp file, then rename.
- `describeError` maps SDK error classes to plain-language messages; add new cases there.
- Anything that streams must end in exactly one `done` or `error` event per `requestId`.
