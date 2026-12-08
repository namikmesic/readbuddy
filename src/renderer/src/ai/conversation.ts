// The rules of a book's conversation, over its list of turns. No DOM, so it's unit-tested.
//
// One list holds every turn of the book: the main conversation (no threadId) and
// every side thread (threadId = the id of the main-conversation question it hangs off).

import type { AiEvent, Anchor, AskStarted, Turn } from '../../../shared/api'

/** The turns of one conversation: the main one (`thread` null), or a thread. */
export function turnsOf(turns: Turn[], thread: number | null): Turn[] {
  return turns.filter((t) => (thread === null ? t.threadId === undefined : t.threadId === thread))
}

/** A thread's question, if it still exists (null: the main conversation has none). */
export function rootOf(turns: Turn[], thread: number | null): Turn | undefined {
  return thread === null ? undefined : turns.find((t) => t.id === thread)
}

/** The answer to a thread's question: the next main-conversation turn after it. */
export function rootAnswer(turns: Turn[], root: Turn): Turn | undefined {
  const next = turns.slice(turns.indexOf(root) + 1).find((t) => t.threadId === undefined)
  return next?.role === 'assistant' ? next : undefined
}

/** How many follow-up questions a main-conversation question's thread has. */
export function followUps(turns: Turn[], questionId: number): number {
  return turns.filter((t) => t.threadId === questionId && t.role === 'user').length
}

/** The question and answer that Retry asks again: the conversation's last exchange,
 *  when it is one (and the question has a place to ask about). */
export function lastExchange(conversation: Turn[]): [Turn & { anchor: Anchor }, Turn] | null {
  const [question, answer] = conversation.slice(-2)
  if (answer?.role !== 'assistant' || question?.role !== 'user' || !question.anchor) return null
  return [question as Turn & { anchor: Anchor }, answer]
}

/** The question and the (empty, about to stream) answer, as the backend stored them. */
export function newTurns(started: AskStarted, question: string, anchor: Anchor, threadId: number | null): [Turn, Turn] {
  const now = Date.now()
  const inThread = threadId !== null ? { threadId } : {}
  return [
    {
      id: started.userTurnId,
      role: 'user',
      text: question,
      anchor,
      createdAt: now,
      inWindow: true,
      ...(started.recalled.length ? { recalled: started.recalled } : {}),
      ...(started.readerNotes.length ? { readerNotes: started.readerNotes } : {}),
      ...inThread
    },
    { id: started.assistantTurnId, role: 'assistant', text: '', createdAt: now, inWindow: true, ...inThread }
  ]
}

/** An answer ended (done, stopped or failed): a call Claude was still writing never
 *  ran, and an error (or a refusal with nothing written) shows on it. */
export function finishTurn(turn: Turn, e: Extract<AiEvent, { type: 'done' | 'error' }>): void {
  if (turn.toolSteps?.some((s) => s.status === 'running')) turn.toolSteps = turn.toolSteps.filter((s) => s.status !== 'running')
  const error = e.type === 'error' ? e.message : (e.error ?? (e.refused && !turn.text ? 'Claude declined to answer this one.' : undefined))
  if (error) turn.error = error
}

/** Copy which turns are in the live window (vs. in memory) from a fresh load, in place,
 *  so an answer streaming right now keeps its object (and its text). */
export function updateInWindow(turns: Turn[], fresh: Turn[]): void {
  const inWindow = new Map(fresh.map((t) => [t.id, t.inWindow]))
  for (const t of turns) t.inWindow = inWindow.get(t.id) ?? t.inWindow
}
