// The AI side of ReadBuddy, in the main process (the "backend").
//
// Why here and not in the UI: the API key must never reach the UI's JavaScript.
// The key is stored encrypted with Electron's safeStorage (the macOS Keychain on
// a Mac); the UI only ever sends "here's a passage and a question" over IPC and
// receives the answer back, token by token.

import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages'
import { app, safeStorage } from 'electron'
import { existsSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AiEvent, AskRequest, AskStarted, NoteChange, ReaderNote, SetKeyResult, ToolStep } from '../shared/api'
import * as memory from './memory'
import * as noteTools from './noteTools'
import * as readerNotes from './readerNotes'
import * as session from './session'

const MODEL = 'claude-opus-5-5'

const SYSTEM_PROMPT = `You are ReadBuddy, a reading companion built into a PDF reader. This is one ongoing conversation about a book, spanning the whole time the reader spends with it.

Each of the reader's messages starts with where they are: either a passage they selected, or the pages they're looking at. Text of the pages comes with the message the first time a page is needed; later messages refer back to it.

The reader also writes their own notes and to-dos in the book. Notes near where they ask come with the message in <reader_notes>. They're the reader's words, not yours: use them to see what they found important, what confused them, and what they wanted to come back to. Refer to them when it helps ("in your note on page 12 you wondered…"), but don't just repeat them back.

You can change the reader's notes with tools (find_notes, add_note, update_note, delete_note), but only when the reader asks you to. Never on your own initiative, and never touch notes they didn't ask about. If it isn't clear which note they mean, look with find_notes, and ask if it's still ambiguous rather than guess. After changing notes, say in a sentence what you did; the reader sees each change in the chat and can undo it.

How to answer:
- Ground the answer in the book pages provided. Use the surrounding text to resolve references ("it", "this", earlier definitions, notation).
- Questions usually refer to where the reader is right now. Connect to earlier parts of the conversation when that helps.
- If the pages don't cover something, use general knowledge, and say when you go beyond the book.
- Be concise: get to the point, usually in under 200 words. The reader can ask follow-ups.
- Prefer plain language and concrete examples. Use an analogy when it genuinely clarifies.
- Format lightly with Markdown: short paragraphs, occasional bullet lists, \`inline code\` for identifiers, code blocks only for code.`

const keyFile = (): string => join(app.getPath('userData'), 'anthropic-key.bin')

// The async safeStorage API (Electron 45+) asks the OS keychain off the main thread.
// The sync one blocks the whole main process while the keychain answers (on Linux
// that can mean waiting for an "unlock your keyring" dialog) and is deprecated.
// Keys saved with the old sync encryptString still decrypt with decryptStringAsync.
async function loadKey(): Promise<string | null> {
  if (!existsSync(keyFile()) || !(await safeStorage.isAsyncEncryptionAvailable())) return null
  let key: string
  try {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(await readFile(keyFile()))
    key = result
    // The OS rotated its key or a stronger one is available: save it again under
    // the current key. Not fatal if that fails, the old file still decrypts.
    if (shouldReEncrypt) await saveKey(key).catch(() => undefined)
  } catch {
    return null // unreadable (e.g. copied from another machine): treat as no key
  }
  return key
}

/** Write to a temp file, then rename: a crash mid-write never leaves half a key file. */
async function saveKey(key: string): Promise<void> {
  const tmp = keyFile() + '.tmp'
  await writeFile(tmp, await safeStorage.encryptStringAsync(key))
  await rename(tmp, keyFile())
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
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    return { ok: false, error: 'The key works, but this system has no secure storage for it. Set ANTHROPIC_API_KEY instead.' }
  }
  await saveKey(key)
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
  // A thread follow-up asked while reading further on.
  const viewing = (req.threadId !== undefined ? (req.viewing ?? []) : []).filter((p) => Number.isInteger(p) && p >= 1).slice(0, 4)
  if (viewing.length) parts.push(`I'm now looking at ${pageRange(viewing)}.`)
  parts.push(req.question)
  return parts.join('\n\n')
}

/** Store the question, then stream the answer from the whole live conversation
 *  (in a thread: the main conversation, then the thread). */
export async function ask(req: AskRequest, send: (event: AiEvent) => void): Promise<AskStarted> {
  const threadId = req.threadId
  if (threadId !== undefined) {
    const root = session.threadRoot(req.bookId, threadId)
    if (!root) throw new Error('That question is gone, so there is no thread to reply in.')
    // A thread digs into its own question's place, nothing else (the UI sends other
    // places to the main conversation). Enforced here too, so storage can rely on it.
    if (root.anchor) req = { ...req, anchor: JSON.parse(root.anchor) as AskRequest['anchor'] }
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

/** Tool rounds (Claude calling note tools, us answering) allowed in one answer. */
const MAX_TOOL_ROUNDS = 8

type Block = Anthropic.Beta.BetaContentBlock
type Message = Anthropic.Beta.BetaMessageParam

/** An assistant message's content, ready to send back to the API.
 *  - After a server-side fallback (a safety filter handed the answer to another
 *    model mid-way), thinking and tool calls from before the last `fallback` block
 *    must be left out, and the fallback block stays where it was.
 *  - `thinking`: keep thinking blocks (only during this answer's own tool rounds).
 *  - `toolUse`: keep tool calls (only ones we ran and answered: a tool_use with no
 *    tool_result after it is an error). */
function echo(content: Block[], opts: { thinking: boolean; toolUse: boolean }): Block[] {
  const lastFallback = content.map((b) => b.type).lastIndexOf('fallback')
  return content.filter((b, i) => {
    if (b.type === 'text') return b.text.length > 0 // the API rejects empty text blocks
    if (b.type === 'fallback') return true
    if (i < lastFallback) return false
    if (b.type === 'thinking' || b.type === 'redacted_thinking') return opts.thinking
    if (b.type === 'tool_use') return opts.toolUse
    return false // block types we don't use (server tools and the like)
  })
}

/** The tool calls to run from a reply: those that survive echo(), i.e. after any fallback. */
const toolCalls = (content: Block[]): Anthropic.Beta.BetaToolUseBlock[] =>
  echo(content, { thinking: false, toolUse: true }).filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')

/** Why a finished reply counts as a failed answer, if it does. */
function endError(final: Anthropic.Beta.BetaMessage, text: string): string | undefined {
  if (final.stop_reason === 'refusal') return text ? undefined : 'Claude declined to answer this one.'
  if (final.stop_reason !== 'max_tokens') return undefined
  return text ? 'The answer was cut off (too long).' : 'Claude ran out of room while thinking. Try a narrower question.'
}

/** One answer being written: its text, its tool rounds, and how it's stored. Every
 *  stream event and tool round updates it; `finish` writes it to the database once. */
class Answer {
  /** Everything the reader sees: the text of all rounds. */
  text = ''
  /** Text of the round being streamed (not yet in `stored`). */
  private roundText = ''
  private finished = false
  /** This answer's finished rounds, as stored and replayed later: thinking removed. */
  private readonly stored: Message[] = []
  /** The same rounds with thinking, for this answer's own follow-up requests. Claude
   *  must get its thinking back while a tool round is going on. */
  readonly live: Message[] = []
  private readonly changes: NoteChange[] = []
  /** Every tool call so far, for the chat (finished ones; stored with the answer). */
  private readonly steps: ToolStep[] = []
  /** Calls Claude is writing right now (by tool_use id). Shown as "running", never stored. */
  private readonly pending = new Map<string, ToolStep>()
  /** Note versions Claude has seen in tool results (id -> version). */
  private readonly seen = new Map<number, number>()

  constructor(
    private readonly req: AskRequest,
    private readonly id: number,
    private readonly send: (event: AiEvent) => void
  ) {}

  /** A new request (round) starts. */
  startRound(): void {
    this.roundText = ''
  }

  /** A tool call starts: show it right away. With eager input streaming its name
   *  arrives first, long before the input is complete. */
  toolStarted(id: string, name: string): void {
    this.pending.set(id, { tool: name, at: this.text.length, status: 'running', summary: noteTools.runningLabel(name) })
    this.sendSteps(false)
  }

  addText(delta: string): void {
    // A new round's text starts a new paragraph after the previous round's.
    if (!this.roundText && this.text) delta = `\n\n${delta}`
    this.roundText += delta
    this.text += delta
    this.send({ type: 'delta', requestId: this.req.requestId, text: delta })
  }

  /** The round's reply is complete: the "running" rows go. Returns where each call
   *  started in the text; calls that won't run just vanish from the chat. */
  settleRunning(willRun: boolean): Map<string, number> {
    const startedAt = new Map([...this.pending].map(([id, step]) => [id, step.at]))
    const hadRunning = this.pending.size > 0
    this.pending.clear()
    if (hadRunning && !willRun) this.sendSteps(false)
    return startedAt
  }

  /** Run a round's tool calls. All results go back in one user message, in the same order. */
  runTools(ctx: noteTools.ToolContext, final: Anthropic.Beta.BetaMessage, calls: Anthropic.Beta.BetaToolUseBlock[], startedAt: Map<string, number>): void {
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = []
    const before = this.changes.length
    for (const call of calls) {
      const outcome = noteTools.runTool(ctx, call.name, call.input)
      results.push({ type: 'tool_result', tool_use_id: call.id, content: outcome.content, ...(outcome.isError ? { is_error: true } : {}) })
      for (const n of outcome.seen) this.seen.set(n.id, n.updatedAt)
      if (outcome.change) this.changes.push(outcome.change)
      this.steps.push({
        tool: call.name,
        at: startedAt.get(call.id) ?? this.text.length,
        status: outcome.isError ? 'error' : 'ok',
        summary: outcome.summary,
        ...(outcome.detail ? { detail: outcome.detail } : {}),
        ...(outcome.change ? { change: this.changes.length - 1 } : {})
      })
    }
    this.live.push({ role: 'assistant', content: echo(final.content, { thinking: true, toolUse: true }) }, { role: 'user', content: results })
    this.stored.push({ role: 'assistant', content: echo(final.content, { thinking: false, toolUse: true }) }, { role: 'user', content: results })
    this.roundText = ''
    // Saved after every round: the notes already changed, so the record of it must not wait.
    this.save()
    this.sendSteps(this.changes.length > before)
  }

  /** Claude answered without asking for another tool: the answer is complete. */
  complete(final: Anthropic.Beta.BetaMessage): void {
    // If it used tools, its last message joins the stored rounds.
    if (this.stored.length) {
      const content = echo(final.content, { thinking: false, toolUse: false })
      if (content.length) this.stored.push({ role: 'assistant', content })
    }
    this.roundText = ''
    this.done(final, endError(final, this.text))
  }

  /** End with a `done` event (finished, or stopped by us with `error`). */
  done(final: Anthropic.Beta.BetaMessage, error?: string): void {
    this.finish(error)
    const refused = final.stop_reason === 'refusal'
    this.send({ type: 'done', requestId: this.req.requestId, refused, servedBy: final.model, ...(error ? { error } : {}) })
  }

  /** End with an `error` event. */
  fail(message: string, needsKey?: boolean): void {
    this.finish(message)
    this.send({ type: 'error', requestId: this.req.requestId, message, needsKey })
  }

  private finish(error?: string): void {
    if (this.finished) return
    this.finished = true
    if (this.stored.length) {
      // Stopped or failed during the last round: keep its text, as a plain answer would.
      if (this.roundText.trim()) this.stored.push({ role: 'assistant', content: [{ type: 'text', text: this.roundText }] })
      this.save()
    }
    session.finishAnswer(this.id, this.text, error)
    session.streamingIds.delete(this.id)
    running.delete(this.req.requestId)
  }

  private save(): void {
    session.saveToolRound(this.id, this.stored, this.steps, this.changes, [...this.seen].map(([id, version]) => ({ id, version })))
  }

  /** Tell the chat about the steps (always the whole list: simple, and it can't drift). */
  private sendSteps(notesChanged: boolean): void {
    const { requestId, bookId } = this.req
    this.send({ type: 'steps', requestId, bookId, turnId: this.id, steps: [...this.steps, ...this.pending.values()], changes: this.changes, notesChanged })
  }
}

/** The request for one round. Everything but `messages` is the same for every
 *  request of a book, because it's part of the cached prefix. */
function request(req: AskRequest, messages: Message[]): BetaMessageStreamParams {
  const title = req.book.title.replace(/[<>]/g, '')
  return {
    model: MODEL,
    max_tokens: 16000,
    // The book's title is part of the (unchanging) system prompt, so it stays cached.
    system: `${SYSTEM_PROMPT}\n\nThe book: ${title}`,
    messages,
    // Always the same list (it's part of the cached prefix). tool_choice is left
    // at "auto": Claude decides; forcing a tool isn't allowed on this model anyway.
    tools: noteTools.NOTE_TOOLS,
    // Claude decides how much to think; medium effort suits reading questions.
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium' },
    // Cache the conversation so far: each request rereads it at ~10% of the price.
    cache_control: { type: 'ephemeral' },
    // If a safety filter declines the request, the API retries it on a fallback model.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default'
  }
}

/** Start a compaction if the whole prompt (uncached + cache read + cache write) got big. */
function compactIfBig(req: AskRequest, usage: Anthropic.Beta.BetaUsage, send: (event: AiEvent) => void): void {
  const promptTokens = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
  if (promptTokens > memory.COMPACT_AT_TOKENS) void compact(req.bookId, req.book.title, 'auto', send, req.threadId)
}

/** Stream one answer. Usually that's one request. If Claude uses a note tool, it's
 *  a loop: Claude asks for a tool, we run it and send the result, Claude continues,
 *  until it answers without asking for another tool. */
async function stream(req: AskRequest, answerId: number, send: (event: AiEvent) => void): Promise<void> {
  const answer = new Answer(req, answerId, send)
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
  const stopIfAsked = (): void => {
    if (handle.stopped) throw new Anthropic.APIUserAbortError()
  }

  try {
    const client = await makeClient()
    stopIfAsked()
    if (!client) return answer.fail('Add your Anthropic API key first.', true)
    // The conversation before this answer, built once: every round of this answer
    // must send exactly the same prefix (its thinking blocks are bound to it), even
    // if a compaction finishes meanwhile.
    const history = session.apiMessages(req.bookId, answerId, req.threadId)
    const ctx: noteTools.ToolContext = { bookId: req.bookId, anchor: req.anchor, ...(req.book.chapter ? { chapter: req.book.chapter } : {}) }

    for (let round = 0; ; round++) {
      stopIfAsked()
      const stream = client.beta.messages.stream(request(req, [...history, ...answer.live]))
      handle.stream = stream
      answer.startRound()
      stream.on('streamEvent', (event) => {
        if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') answer.toolStarted(event.content_block.id, event.content_block.name)
      })
      stream.on('text', (delta) => answer.addText(delta))

      const final = await stream.finalMessage()
      // Only a clean "tool_use" stop runs tools: after max_tokens or a refusal, a tool
      // call can be cut off half-written, and must not run.
      const calls = final.stop_reason === 'tool_use' ? toolCalls(final.content) : []
      const startedAt = answer.settleRunning(calls.length > 0)
      if (!calls.length) {
        answer.complete(final)
        return compactIfBig(req, final.usage, send)
      }
      if (round >= MAX_TOOL_ROUNDS) return answer.done(final, 'Stopped: that took Claude too many steps with your notes.')
      answer.runTools(ctx, final, calls, startedAt)
    }
  } catch (err) {
    const { message, needsKey } = describeError(err)
    answer.fail(message, needsKey)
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

/** Plain-language messages for the SDK's error classes, most specific first. */
const ERROR_MESSAGES: [new (...args: never[]) => Error, string][] = [
  [Anthropic.APIUserAbortError, 'Stopped.'],
  [Anthropic.AuthenticationError, "Anthropic didn't accept this API key. Check it in AI settings."],
  [Anthropic.PermissionDeniedError, "This API key isn't allowed to use Claude Opus 5.5."],
  [Anthropic.NotFoundError, 'The Claude model was not found for this API key.'],
  [Anthropic.RateLimitError, 'Rate limited. Wait a moment, then try again.'],
  [Anthropic.OverloadedError, "Anthropic's servers are busy right now. Try again in a minute."],
  [Anthropic.InternalServerError, "Anthropic's servers are busy right now. Try again in a minute."],
  [Anthropic.APIConnectionError, "Couldn't reach Anthropic. Check your internet connection."]
]

/** What went wrong, in plain language. `needsKey`: the fix is a (new) API key. */
function describeError(err: unknown): { message: string; needsKey?: boolean } {
  const known = ERROR_MESSAGES.find(([type]) => err instanceof type)
  if (known) return { message: known[1], ...(err instanceof Anthropic.AuthenticationError ? { needsKey: true } : {}) }
  if (err instanceof Anthropic.APIError) {
    // Show the API's own explanation, not the raw JSON body.
    const body = err.error as { error?: { message?: string } } | undefined
    return { message: `API error ${err.status ?? ''}: ${body?.error?.message ?? err.message}` }
  }
  return { message: err instanceof Error ? err.message : String(err) }
}
