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
import type { AiEvent, AskRequest, SetKeyResult } from '../shared/api'

const MODEL = 'claude-opus-5-5'

const SYSTEM_PROMPT = `You are ReadBuddy, a reading companion built into a PDF reader. The reader selects a passage in the book they're reading and asks about it.

How to answer:
- Ground the answer in the book pages provided. Use the surrounding text to resolve references ("it", "this", earlier definitions, notation).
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

const running = new Map<string, { abort(): void }>()

export function cancel(requestId: string): void {
  running.get(requestId)?.abort()
}

/** Turn a thread into API messages. The book pages and the passage go first, so
 *  every follow-up in a thread starts with the same text and hits the prompt cache. */
function toApiMessages(req: AskRequest): Anthropic.Beta.BetaMessageParam[] {
  const attr = (s: string): string => s.replace(/["<>]/g, '')
  const pages = req.context.map((p) => `<page number="${p.page}">\n${p.text}\n</page>`).join('\n')
  const bookTag = `<book title="${attr(req.book.title)}"${req.book.chapter ? ` chapter="${attr(req.book.chapter)}"` : ''}>`
  const bookContext = `${bookTag}\n${pages}\n</book>`
  const passage = `The passage I selected (page ${req.anchor.page}):\n<passage>\n${req.anchor.text}\n</passage>`

  const out: Anthropic.Beta.BetaMessageParam[] = []
  req.messages.forEach((m, i) => {
    if (m.role === 'assistant') {
      if (m.text.trim()) out.push({ role: 'assistant', content: m.text })
      return
    }
    if (i === 0) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: bookContext },
          { type: 'text', text: `${passage}\n\n${m.text}` }
        ]
      })
    } else {
      out.push({ role: 'user', content: m.text })
    }
  })
  return out
}

export async function ask(req: AskRequest, send: (event: AiEvent) => void): Promise<void> {
  const client = await makeClient()
  if (!client) {
    send({ type: 'error', requestId: req.requestId, message: 'Add your Anthropic API key first.', needsKey: true })
    return
  }

  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: toApiMessages(req),
    // Claude decides how much to think; medium effort suits quick reading questions.
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium' },
    // Cache the conversation prefix: follow-ups reread the book pages at ~10% of the price.
    cache_control: { type: 'ephemeral' },
    // If a safety filter declines the request, the API retries it on a fallback model.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default'
  })
  running.set(req.requestId, stream)

  stream.on('text', (delta) => send({ type: 'delta', requestId: req.requestId, text: delta }))

  try {
    const final = await stream.finalMessage()
    send({ type: 'done', requestId: req.requestId, refused: final.stop_reason === 'refusal', servedBy: final.model })
  } catch (err) {
    const { message, needsKey } = describeError(err)
    send({ type: 'error', requestId: req.requestId, message, needsKey })
  } finally {
    running.delete(req.requestId)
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
  if (err instanceof Anthropic.APIError) return { message: `API error ${err.status ?? ''}: ${err.message}` }
  return { message: String(err) }
}
