// ReadBuddy's database: one SQLite file in the app's data folder
// (~/Library/Application Support/readbuddy/readbuddy.db on a Mac).
//
// node:sqlite is built into the Node that ships inside Electron, so there's no
// native add-on to compile. Schema changes are numbered migrations, tracked with
// SQLite's user_version, so future versions (e.g. memory notes) upgrade old files.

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
   CREATE INDEX turns_by_book ON turns (book_id, id);`
]

let db: DatabaseSync | null = null

export function getDb(): DatabaseSync {
  if (db) return db
  db = new DatabaseSync(join(app.getPath('userData'), 'readbuddy.db'))
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[v])
      db.exec(`PRAGMA user_version = ${v + 1}`)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return db
}
