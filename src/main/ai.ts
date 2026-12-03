// The AI side of ReadBuddy, in the main process (the "backend").
//
// Why here and not in the UI: the API key must never reach the UI's JavaScript.
// The key is stored encrypted with Electron's safeStorage (the macOS Keychain on
// a Mac); the UI only ever sends "here's a passage and a question" over IPC and
// receives the answer back, token by token.

import Anthropic from '@anthropic-ai/sdk'
import { app, safeStorage } from 'electron'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AiEvent, AskRequest, AskStarted, ReaderNote, SetKeyResult } from '../shared/api'
import * as memory from './memory'
import * as readerNotes from './readerNotes'
import * as session from './session'

const MODEL = 'claude-opus-5-5'

const SYSTEM_PROMPT = `You are ReadBuddy, a reading companion built into a PDF reader. This is one ongoing conversation about a book, spanning the whole time the reader spends with it.

Each of the reader's messages starts with where they are: either a passage they selected, or the pages they're looking at. Text of the pages comes with the message the first time a page is needed; later messages refer back to it.

The reader also writes their own notes and to-dos in the book. Notes near where they ask come with the message in <reader_notes>. They're the reader's words, not yours: use them to see what they found important, what confused them, and what they wanted to come back to. Refer to them when it helps ("in your note on page 12 you wondered…"), but don't just repeat them back.

How to answer:
- Ground the answer in the book pages provided. Use the surrounding text to resolve references ("it", "this", earlier definitions, notation).
- Questions usually refer to where the reader is right now. Connect to earlier parts of the conversation when that helps.
- If the pages don't cover something, use general knowledge, and say when you go beyond the book.
- Be concise: get to the point, usually in under 200 words. The reader can ask follow-ups.
- Prefer plain language and concrete examples. Use an analogy when it genuinely clarifies.
- Format lightly with Markdown: short paragraphs, occasional bullet lists, \`inline code\` for identifiers, code blocks only for code.`

const keyFile = (): string => join(app.getPath('userData'), 'anthropic-key.bin')

async function loadKey(): Promise<string | null> {
  if (!existsSync(keyFile()) || !safeStorage.isEncryptionAvailable()) return null
  try {
    return safeStorage.decryptString(await readFile(keyFile()))
  } catch {
    return null // unreadable (e.g. copied from another machine): treat as no key
  }
}

/** A client using the saved key, or ANTHROPIC_API_KEY from the environment. */
async function makeClient(): Promise<Anthropic | null> {
  const key = await loadKey()
  if (key) return new Anthropic({ apiKey: key })
  if (process.env['ANTHROPIC_API_KEY']) return new Anthropic()
  return null
}

export async function hasKey(): Promise<boolean> {
  return (await loadKey()) !== null || Boolean(process.env['ANTHROPIC_API_KEY'])
}

export async function setKey(key: string): Promise<SetKeyResult> {
  key = key.trim()
  if (!key) return { ok: false, error: 'Paste a key first.' }
  // Check the key before saving it. Looking up the model is free.
  try {
    await new Anthropic({ apiKey: key, maxRetries: 1 }).models.retrieve(MODEL)
  } catch (err) {
    return { ok: false, error: describeError(err).message }
  }
  if (!safeStorage.isEncryptionAvailable()) {
    return { ok: false, error: 'The key works, but this system has no secure storage for it. Set ANTHROPIC_API_KEY instead.' }
  }
  await writeFile(keyFile(), safeStorage.encryptString(key))
  return { ok: true }
}

export async function clearKey(): Promise<void> {
  await rm(keyFile(), { force: true })
}

// --- Asking ----------------------------------------------------------------------

/** The model that will write memory notes when the conversation gets compacted (step 2). */
export const NOTES_MODEL = MODEL

const running = new Map<string, { abort(): void }>()

export function cancel(requestId: string): void {
  running.get(requestId)?.abort()
}

const pageRange = session.pageRange

/** What Claude is sent for a question: recalled memory notes, the reader's own
 *  notes nearby, any page text it hasn't seen yet, where the reader is (a passage,
 *  or the pages on screen), and the question itself. */
function composeQuestion(
  req: AskRequest,
  newPages: { page: number; text: string }[],
  recalled: memory.Recalled[],
  notes: ReaderNote[]
): string {
  const parts: string[] = []
  if (recalled.length) parts.push(memory.memoryBlock(recalled))
  if (notes.length) parts.push(readerNotes.notesBlock(notes))
  if (newPages.length) {
    parts.push(newPages.map((p) => `<page number="${p.page}">\n${p.text}\n</page>`).join('\n'))
  }
  const chapter = req.book.chapter ? ` (${req.book.chapter.replace(/[<>]/g, '')})` : ''
  if (req.anchor.kind === 'selection' && req.anchor.text) {
    parts.push(`I selected this passage on ${pageRange(req.anchor.pages)}${chapter}:\n<passage>\n${req.anchor.text}\n</passage>`)
  } else {
    parts.push(`I'm looking at ${pageRange(req.anchor.pages)}${chapter}.`)
  }
  parts.push(req.question)
  return parts.join('\n\n')
}

/** Store the question, then stream the answer from the whole live conversation
 *  (in a thread: the main conversation, then the thread). */
export async function ask(req: AskRequest, send: (event: AiEvent) => void): Promise<AskStarted> {
  const threadId = req.threadId
  if (threadId !== undefined && !session.threadRoot(req.bookId, threadId)) {
    throw new Error('That question is gone, so there is no thread to reply in.')
  }
  const alreadySent = session.pagesInWindow(req.bookId, threadId)
  const newPages = req.pages.filter((p) => p.text.trim() && !alreadySent.has(p.page))
  // The recall hook: anything in memory about this passage or these pages?
  const recalled = memory.recallFor(req.bookId, req.anchor, threadId)
  // And the reader's own notes about this passage or these pages.
  const notes = readerNotes.includeFor(req.bookId, req.anchor, threadId)
  const userTurnId = session.insertTurn(req.bookId, {
    role: 'user',
    text: req.question,
    action: req.action,
    anchor: req.anchor,
    content: composeQuestion(req, newPages, recalled, notes),
    pagesSent: newPages.map((p) => p.page),
    recalled,
    threadId,
    readerNotes: notes.map((n) => ({ id: n.id, version: n.updatedAt }))
  })
  const assistantTurnId = session.insertTurn(req.bookId, { role: 'assistant', threadId })
  session.streamingIds.add(assistantTurnId)
  void stream(req, assistantTurnId, send)
  return {
    userTurnId,
    assistantTurnId,
    recalled: recalled.map((r) => ({ pages: r.pages, ...(r.passage ? { passage: r.passage } : {}) })),
    readerNotes: notes.map((n) => n.id)
  }
}

async function stream(req: AskRequest, answerId: number, send: (event: AiEvent) => void): Promise<void> {
  let text = ''
  let finished = false
  const finish = (error?: string): void => {
    if (finished) return
    finished = true
    session.finishAnswer(answerId, text, error)
    session.streamingIds.delete(answerId)
    running.delete(req.requestId)
  }
  // Registered before the first await, so Stop works from the very start.
  const handle = {
    stopped: false,
    stream: null as { abort(): void } | null,
    abort(): void {
      this.stopped = true
      this.stream?.abort()
    }
  }
  running.set(req.requestId, handle)

  try {
    const client = await makeClient()
    if (handle.stopped) throw new Anthropic.APIUserAbortError()
    if (!client) {
      finish('Add your Anthropic API key first.')
      send({ type: 'error', requestId: req.requestId, message: 'Add your Anthropic API key first.', needsKey: true })
      return
    }

    const title = req.book.title.replace(/[<>]/g, '')
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 16000,
      // The book's title is part of the (unchanging) system prompt, so it stays cached.
      system: `${SYSTEM_PROMPT}\n\nThe book: ${title}`,
      messages: session.apiMessages(req.bookId, answerId, req.threadId),
      // Claude decides how much to think; medium effort suits reading questions.
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      // Cache the conversation so far: each request rereads it at ~10% of the price.
      cache_control: { type: 'ephemeral' },
      // If a safety filter declines the request, the API retries it on a fallback model.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default'
    })
    handle.stream = stream

    stream.on('text', (delta) => {
      text += delta
      send({ type: 'delta', requestId: req.requestId, text: delta })
    })

    const final = await stream.finalMessage()
    const refused = final.stop_reason === 'refusal'
    const error =
      refused && !text
        ? 'Claude declined to answer this one.'
        : final.stop_reason === 'max_tokens'
          ? text
            ? 'The answer was cut off (too long).'
            : 'Claude ran out of room while thinking. Try a narrower question.'
          : undefined
    finish(error)
    send({ type: 'done', requestId: req.requestId, refused, servedBy: final.model, ...(error ? { error } : {}) })
    // How big was the whole prompt? (Uncached + cached-read + cache-written tokens.)
    const u = final.usage
    const promptTokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    if (promptTokens > memory.COMPACT_AT_TOKENS) void compact(req.bookId, req.book.title, 'auto', send, req.threadId)
  } catch (err) {
    const { message, needsKey } = describeError(err)
    finish(message)
    send({ type: 'error', requestId: req.requestId, message, needsKey })
  }
}

// --- Compaction ------------------------------------------------------------------

const compacting = new Set<string>()

/** Move older turns into memory notes (automatically when the conversation gets
 *  big, or from the menu). The UI is told when it starts and how it went.
 *  `thread`: the thread being asked in, which stays live. */
export async function compact(
  bookId: string,
  title: string,
  mode: 'auto' | 'manual',
  send: (event: AiEvent) => void,
  thread?: number
): Promise<void> {
  if (compacting.has(bookId)) return
  // Claimed before any await, so two compactions of one book can't overlap.
  compacting.add(bookId)
  try {
    const keep = { thread, streaming: session.streamingIds }
    const exchanges = mode === 'auto' ? memory.selectForAuto(bookId, keep) : memory.selectForManual(bookId, keep)
    if (!exchanges.length) {
      if (mode === 'manual') send({ type: 'memory', bookId, state: 'done', notes: 0 })
      return
    }
    const client = await makeClient()
    if (!client) {
      send({ type: 'memory', bookId, state: 'error', message: 'Add your Anthropic API key first.' })
      return
    }
    send({ type: 'memory', bookId, state: 'compacting' })
    const notes = await memory.compactExchanges(client, NOTES_MODEL, bookId, title, exchanges)
    send({ type: 'memory', bookId, state: 'done', notes })
  } catch (err) {
    const message = err instanceof Anthropic.APIError || err instanceof Error ? describeError(err).message : String(err)
    send({ type: 'memory', bookId, state: 'error', message })
  } finally {
    compacting.delete(bookId)
  }
}

/** Plain-language error messages, from the most specific error class to the least. */
function describeError(err: unknown): { message: string; needsKey?: boolean } {
  if (err instanceof Anthropic.APIUserAbortError) return { message: 'Stopped.' }
  if (err instanceof Anthropic.AuthenticationError) {
    return { message: "Anthropic didn't accept this API key. Check it in AI settings.", needsKey: true }
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return { message: "This API key isn't allowed to use Claude Opus 5.5." }
  }
  if (err instanceof Anthropic.NotFoundError) return { message: 'The Claude model was not found for this API key.' }
  if (err instanceof Anthropic.RateLimitError) return { message: 'Rate limited. Wait a moment, then try again.' }
  if (err instanceof Anthropic.OverloadedError || err instanceof Anthropic.InternalServerError) {
    return { message: "Anthropic's servers are busy right now. Try again in a minute." }
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return { message: "Couldn't reach Anthropic. Check your internet connection." }
  }
  if (err instanceof Anthropic.APIError) {
    // Show the API's own explanation, not the raw JSON body.
    const body = err.error as { error?: { message?: string } } | undefined
    return { message: `API error ${err.status ?? ''}: ${body?.error?.message ?? err.message}` }
  }
  if (err instanceof Error) return { message: err.message }
  return { message: String(err) }
}
