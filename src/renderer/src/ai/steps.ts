// Tool steps in an answer, without the DOM: where they sit in the text, and what a
// change to a note says. (turnView.ts draws them.)

import type { NoteChange, ToolStep } from '../../../shared/api'

/** A stretch of answer text, or tool steps in a row (indexes into the turn's steps). */
type AnswerPart = { kind: 'text'; start: number; end: number } | { kind: 'steps'; steps: number[] }

/**
 * Split an answer at its tool steps (`at` = the text's length when the step
 * happened). Steps with no text between them share one part, so a search and the
 * edit after it read as one action.
 */
export function answerParts(text: string, steps: ToolStep[]): AnswerPart[] {
  const parts: AnswerPart[] = []
  let pos = 0
  const textUpTo = (end: number): void => {
    if (text.slice(pos, end).trim()) parts.push({ kind: 'text', start: pos, end })
    pos = end
  }
  steps.forEach((step, i) => {
    textUpTo(Math.min(Math.max(step.at, pos), text.length))
    const last = parts[parts.length - 1]
    if (last?.kind === 'steps') last.steps.push(i)
    else parts.push({ kind: 'steps', steps: [i] })
  })
  textUpTo(text.length)
  return parts
}

/** What a change did, in words. */
export function changeLabel(c: NoteChange): string {
  if (c.action === 'added') return c.after?.todo ? 'Added a to-do' : 'Added a note'
  if (c.action === 'deleted') return 'Deleted a note'
  const onlyTicked = c.before && c.after && c.before.text === c.after.text && c.before.todo === c.after.todo
  if (!onlyTicked) return 'Changed a note'
  return c.after!.done ? 'Ticked off a to-do' : 'Reopened a to-do'
}

/** The note's words, with their CSS class: old (struck through), new, or unchanged. */
export function changeLines(c: NoteChange): [text: string, cls: string][] {
  if (c.action === 'deleted') return c.before ? [[c.before.text, 'note-change-old']] : []
  if (c.action === 'added') return c.after ? [[c.after.text, 'note-change-new']] : []
  if (!c.before || !c.after) return []
  if (c.before.text === c.after.text) return [[c.after.text, 'note-change-same']]
  return [
    [c.before.text, 'note-change-old'],
    [c.after.text, 'note-change-new']
  ]
}

/** The note doesn't exist now (deleted and not undone, or added and undone). */
export const noteGone = (c: NoteChange): boolean => (c.action === 'deleted' ? !c.undone : c.action === 'added' && Boolean(c.undone))
