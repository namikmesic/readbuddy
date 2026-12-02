// AI threads are saved as one small JSON file per book in the app's data folder
// (on a Mac: ~/Library/Application Support/readbuddy/books/). Easy to inspect,
// easy to back up. A real database comes later, when we need search.

import { app } from 'electron'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BookThreads } from '../shared/api'

const fileFor = (bookId: string): string => {
  const safe = bookId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120)
  return join(app.getPath('userData'), 'books', `${safe}.json`)
}

export async function loadThreads(bookId: string): Promise<BookThreads | null> {
  try {
    return JSON.parse(await readFile(fileFor(bookId), 'utf8')) as BookThreads
  } catch {
    return null
  }
}

export async function saveThreads(bookId: string, data: BookThreads): Promise<void> {
  const file = fileFor(bookId)
  await mkdir(join(app.getPath('userData'), 'books'), { recursive: true })
  // Write to a temp file, then rename: a crash mid-write can't corrupt the saved threads.
  await writeFile(`${file}.tmp`, JSON.stringify(data, null, 2))
  await rename(`${file}.tmp`, file)
}
