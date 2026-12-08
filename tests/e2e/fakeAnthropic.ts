// A fake Anthropic API for end-to-end tests: streams answers over SSE (the same event
// format as the real API) and records every request, so tests can check exactly what
// the app sent. Runs inside the test process on a random port.
//
// Scripted behaviour, triggered by text in the question:
//   [[tools: add_note {"…"} & find_notes {"…"} ; delete_note {"…"}]]
//       Claude calls these tools: one round per ' ; ', parallel calls joined by ' & '.
//   please fail
//       the first such request gets a 400 (to test error handling and retry).
// A chat request sent with REVOKED_KEY gets a 401, like a key that was deleted in the Console.
// Anything else gets the next canned answer. Structured-output requests (compaction)
// get one note per <group key="…"> in the prompt, plus a running summary.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export const GOOD_KEY = 'sk-ant-good'
export const REVOKED_KEY = 'sk-ant-revoked'

const ANSWERS = [
  "**Why `200 * 300 * 400 * 500` is negative**\n\n- The true product is 12,000,000,000.\n- A 32-bit `int` *wraps around*, like an odometer.\n  - nested: the leftmost bit has **negative** weight\n\n**Why `(3.14 + 1e20) - 1e20` is 0.0**\n\n| Type | Precise? | Range |\n|---|---|---|\n| int | yes | small |\n| double | no | huge |\n\n> Integers are precise but limited; floats are wide but approximate.\n\n```c\nint x = 200 * 300 * 400 * 500;\n```\n\nSee [the IEEE 754 standard](https://en.wikipedia.org/wiki/IEEE_754). <script>window.__pwned=1</script><img src=x onerror=\"window.__pwned=2\">",
  'The kernel sits **between** your program and the hardware.\n\n- **Files** stand in for I/O devices\n- **Virtual memory** stands in for RAM and disk\n- **Processes** stand in for a running program\n\nSo a program never talks to the disk directly: it asks the kernel, using `read()` and `write()`.',
  'Caches are another layer of the same idea: a *small, fast* copy of data the CPU will probably need soon.'
]

// --- Request shapes (only what the fake reads) ---

interface Block {
  type: string
  text?: string
  content?: unknown
  is_error?: boolean
}
interface Message {
  role: 'user' | 'assistant'
  content: string | Block[]
}
export interface MessagesBody {
  messages: Message[]
  system?: unknown
  tools?: { name: string }[]
  output_config?: { format?: unknown }
  [key: string]: unknown
}
interface Recorded {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: MessagesBody | null
}

const textOf = (m: Message): string =>
  typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join('')

const isQuestion = (m: Message): boolean =>
  m.role === 'user' && (typeof m.content === 'string' || m.content.some((b) => b.type === 'text'))

// --- SSE ---

type Event = [type: string, data: object]

function sse(res: ServerResponse, events: Event[], everyMs: number): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const queue = events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  // Dripped out, so the UI's streaming states (caret, running tool rows) are visible.
  const timer = setInterval(() => {
    const next = queue.shift()
    if (next !== undefined) return void res.write(next)
    clearInterval(timer)
    res.end()
  }, everyMs)
}

function json(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const usage = (cacheRead = 0, cacheWrite = 0) => ({
  input_tokens: 2000,
  output_tokens: 1,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite
})

const start = (id: string, u: object): Event => [
  'message_start',
  { message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: u } }
]
const stop = (reason: string): Event[] => [
  ['message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 50 } }],
  ['message_stop', {}]
]
const textBlock = (index: number, text: string, chunk = Infinity): Event[] => {
  const parts = chunk === Infinity ? [text] : (text.match(new RegExp(`.{1,${chunk}}`, 'gs')) ?? [])
  return [
    ['content_block_start', { index, content_block: { type: 'text', text: '' } }],
    ...parts.map((t): Event => ['content_block_delta', { index, delta: { type: 'text_delta', text: t } }]),
    ['content_block_stop', { index }]
  ]
}

/** Did the request carry this API key? (SDK 1.x sends it as a Bearer token, older ones as x-api-key.) */
const sentKey = (req: IncomingMessage, key: string): boolean =>
  req.headers['x-api-key'] === key || req.headers['authorization'] === `Bearer ${key}`

export class FakeAnthropic {
  readonly requests: Recorded[] = []
  private server: Server | null = null
  private answered = 0
  private failed = false
  private compactions = 0

  /** Starts listening; returns the base URL to give the app (ANTHROPIC_BASE_URL). */
  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      let raw = ''
      req.on('data', (c: Buffer) => (raw += c))
      req.on('end', () => this.handle(req, res, raw))
    })
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()))
  }

  /** Bodies of the chat requests (POST /v1/messages without structured output), oldest first. */
  asks(): MessagesBody[] {
    return this.requests
      .filter((r) => r.method === 'POST' && r.url.startsWith('/v1/messages') && !r.body?.output_config?.format)
      .map((r) => r.body!)
  }

  /** Bodies of the compaction (summarizer) requests. */
  summaries(): MessagesBody[] {
    return this.requests.filter((r) => r.body?.output_config?.format).map((r) => r.body!)
  }

  private handle(req: IncomingMessage, res: ServerResponse, raw: string): void {
    const body = raw ? (JSON.parse(raw) as MessagesBody) : null
    // Requests an http.Server receives always have a method and URL (only client-side messages don't).
    const [method, url] = [req.method!, req.url!]
    this.requests.push({ method, url, headers: req.headers, body })
    if (method === 'GET' && url.startsWith('/v1/models/')) return this.model(req, res)
    if (method !== 'POST' || !url.startsWith('/v1/messages') || !body) return void res.writeHead(404).end()
    return body.output_config?.format ? this.summarize(res, body) : this.chat(req, res, body)
  }

  /** The key check in Settings: only GOOD_KEY is accepted (sent as a Bearer token by SDK 1.x). */
  private model(req: IncomingMessage, res: ServerResponse): void {
    if (!sentKey(req, GOOD_KEY)) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
    json(res, 200, { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-01-01T00:00:00Z' })
  }

  private summarize(res: ServerResponse, body: MessagesBody): void {
    const prompt = textOf(body.messages[0]!)
    const keys = [...prompt.matchAll(/<group key="([^"]+)"/g)].map((m) => m[1])
    const out = {
      notes: keys.map((key) => ({ key, note: `Note for ${key}: the reader asked about this; key points were explained.` })),
      summary: `Summary after ${++this.compactions} compaction(s): the reader is learning about computer systems.`
    }
    json(res, 200, {
      id: 'msg_sum', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
      content: [{ type: 'text', text: JSON.stringify(out) }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { ...usage(), input_tokens: 3000, output_tokens: 200 }
    })
  }

  private chat(req: IncomingMessage, res: ServerResponse, body: MessagesBody): void {
    if (sentKey(req, REVOKED_KEY)) {
      return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
    }
    const msgs = body.messages
    // "please fail" in a question: the first request for it fails (for testing Retry).
    if (JSON.stringify(msgs.slice(-1)).includes('please fail') && !this.failed) {
      this.failed = true
      return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'simulated failure' } })
    }
    const qi = msgs.findLastIndex((m, i) => i === 0 || isQuestion(m))
    const script = textOf(msgs[qi]!).match(/\[\[tools: (.*?)\]\]/s)
    this.answered++
    if (script) return this.toolRound(res, script[1]!.split(' ; '), msgs, qi)
    const text = ANSWERS[(this.answered - 1) % ANSWERS.length]!
    // The first answer writes the cache; later ones read it.
    const cache = this.answered === 1 ? usage(0, 1900) : usage(1900, 0)
    sse(res, [start(`msg_${this.answered}`, cache), ...textBlock(0, text, 12), ...stop('end_turn')], 40)
  }

  /** One round of a scripted tool answer: thinking, then either tool calls or the final text. */
  private toolRound(res: ServerResponse, rounds: string[], msgs: Message[], qi: number): void {
    const done = msgs.slice(qi + 1).filter((m) => m.role === 'assistant').length
    const events: Event[] = [start(`msg_${this.answered}`, usage())]
    let i = 0
    events.push(
      ['content_block_start', { index: i, content_block: { type: 'thinking', thinking: '', signature: '' } }],
      ['content_block_delta', { index: i, delta: { type: 'thinking_delta', thinking: `Round ${done + 1} thinking.` } }],
      ['content_block_delta', { index: i, delta: { type: 'signature_delta', signature: `sig_round_${done + 1}` } }],
      ['content_block_stop', { index: i++ }]
    )
    if (done < rounds.length) {
      events.push(...textBlock(i++, `Step ${done + 1}.`))
      for (const call of rounds[done]!.split(' & ')) events.push(...this.toolUse(i++, call))
      events.push(...stop('tool_use'))
    } else {
      const last = msgs[msgs.length - 1]!
      const results = Array.isArray(last.content)
        ? last.content.filter((b) => b.type === 'tool_result').map((b) => (b.is_error ? 'ERR ' : '') + String(b.content))
        : []
      events.push(...textBlock(i++, `All done. Results: ${results.join(' | ').slice(0, 300)}`), ...stop('end_turn'))
    }
    sse(res, events, 25)
  }

  private toolUse(index: number, call: string): Event[] {
    const [, name, input] = call.trim().match(/^(\w+) (.*)$/s)!
    const pieces = input!.match(/.{1,7}/gs) ?? []
    return [
      ['content_block_start', { index, content_block: { type: 'tool_use', id: `toolu_${this.answered}_${index}`, name, input: {} } }],
      ...pieces.map((p): Event => ['content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: p } }]),
      ['content_block_stop', { index }]
    ]
  }
}
