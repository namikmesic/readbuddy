// ReadBuddy's database: one SQLite file in the app's data folder
// (~/Library/Application Support/readbuddy/readbuddy.db on a Mac).
//
// node:sqlite is built into the Node that ships inside Electron, so there's no
// native add-on to compile. Schema changes are numbered migrations, tracked with
// SQLite's user_version, so newer versions upgrade old files. Never edit an old
// migration; append a new one.

import { app } from 'electron'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const MIGRATIONS: string[] = [
  // 1: the conversation, one row per message.
  `CREATE TABLE turns (
     id          INTEGER PRIMARY KEY,
     book_id     TEXT    NOT NULL,
     role        TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
     created_at  INTEGER NOT NULL,
     text        TEXT    NOT NULL DEFAULT '',  -- question as typed / answer
     action      TEXT,                         -- quick action behind a question
     error       TEXT,                         -- why an answer failed
     anchor      TEXT,                         -- JSON: where the question was asked
     content     TEXT,                         -- user turns: exactly what Claude was sent
     pages_sent  TEXT,                         -- JSON: page numbers whose text this turn sent
     in_window   INTEGER NOT NULL DEFAULT 1    -- still in the live context (compaction clears it)
   );
   CREATE INDEX turns_by_book ON turns (book_id, id);`,

  // 2: memory. When the conversation is compacted, older turns become one evolving
  // note per anchor (a passage, or a set of pages viewed), plus a running summary.
  `CREATE TABLE notes (
     id            INTEGER PRIMARY KEY,
     book_id       TEXT    NOT NULL,
     key           TEXT    NOT NULL,          -- which anchor: 'passage:65:<hash>' or 'pages:64-65'
     kind          TEXT    NOT NULL,          -- 'passage' | 'pages'
     pages         TEXT    NOT NULL,          -- JSON: page numbers the note is about
     passage       TEXT,                      -- the passage text (passage notes)
     rects         TEXT,                      -- JSON: where the passage is on the page
     note          TEXT    NOT NULL,          -- the note itself
     source_turns  TEXT    NOT NULL,          -- JSON: ids of the turns it was written from
     updated_at    INTEGER NOT NULL,
     UNIQUE (book_id, key)
   );
   CREATE TABLE session_state (
     book_id     TEXT PRIMARY KEY,
     summary     TEXT NOT NULL,               -- running summary of everything compacted
     updated_at  INTEGER NOT NULL
   );
   ALTER TABLE turns ADD COLUMN recalled TEXT; -- JSON: notes injected into this question`,

  // 3: side threads. A follow-up on one earlier question, kept out of the main
  // conversation. thread_id = the id of that main question; NULL = main conversation.
  `ALTER TABLE turns ADD COLUMN thread_id INTEGER;
   CREATE INDEX turns_by_thread ON turns (book_id, thread_id, id);`,

  // 4: the reader's own notes and to-dos, anchored like questions. Editable, so
  // updated_at doubles as a version (what Claude was shown is tracked per turn in
  // turns.reader_notes as {id, version}). Deleting is soft, so it can be undone.
  `CREATE TABLE reader_notes (
     id          INTEGER PRIMARY KEY,
     book_id     TEXT    NOT NULL,
     anchor      TEXT    NOT NULL,             -- JSON: where the note is
     chapter     TEXT,                         -- chapter title, for grouping and export
     text        TEXT    NOT NULL,
     todo        INTEGER NOT NULL DEFAULT 0,   -- 1: a to-do
     done_at     INTEGER,                      -- when the to-do was ticked off
     created_at  INTEGER NOT NULL,
     updated_at  INTEGER NOT NULL,             -- text or to-do flag changed
     deleted_at  INTEGER
   );
   CREATE INDEX reader_notes_by_book ON reader_notes (book_id, id);
   ALTER TABLE turns ADD COLUMN reader_notes TEXT; -- JSON: [{id, version}] of reader notes included`,

  // 5: Claude can change the reader's notes with tools. An answer that used tools is
  // several API messages (Claude's tool calls, our results, its reply): `blocks` keeps
  // them exactly as sent, so they replay byte for byte. `note_changes` is what the
  // tools did (for the change cards and Undo). by_claude marks notes whose words
  // were last written by Claude.
  `ALTER TABLE turns ADD COLUMN blocks TEXT;        -- JSON: assistant turns that used tools: the API messages
   ALTER TABLE turns ADD COLUMN note_changes TEXT;  -- JSON: NoteChange[] made by this answer
   ALTER TABLE reader_notes ADD COLUMN by_claude INTEGER NOT NULL DEFAULT 0;`,

  // 6: every tool call an answer made (searches, no-ops and errors too, not just
  // changes), with where in the answer's text it happened, so the chat can show them.
  `ALTER TABLE turns ADD COLUMN tool_steps TEXT;   -- JSON: ToolStep[]`
]

let db: DatabaseSync | null = null

/** Run `writes` as one transaction: all of them happen, or none. */
export function inTransaction(db: DatabaseSync, writes: () => void): void {
  db.exec('BEGIN')
  try {
    writes()
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function getDb(): DatabaseSync {
  if (db) return db
  const opened = new DatabaseSync(join(app.getPath('userData'), 'readbuddy.db'))
  opened.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  const { user_version: version } = opened.prepare('PRAGMA user_version').get() as { user_version: number }
  for (let v = version; v < MIGRATIONS.length; v++) {
    inTransaction(opened, () => {
      opened.exec(MIGRATIONS[v])
      opened.exec(`PRAGMA user_version = ${v + 1}`)
    })
  }
  db = opened
  return db
}
