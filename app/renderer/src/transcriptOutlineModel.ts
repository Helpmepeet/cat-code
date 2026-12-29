import type { NestedTranscriptRow } from './transcriptProjector.js'
import { groupUserImages } from './userImageLayout.js'

export type TranscriptOutlineEntry = {
  id: string
  rowKey: string
  prompt: string
  answer: string
}

/** A short chat is quicker to scroll than to navigate by ticks. */
export const TRANSCRIPT_OUTLINE_MIN_PROMPTS = 5

// Bound work before normalizing whitespace, including for unfinished fences or
// hostile-looking HTML. Prompts are one-line text; answers keep their line
// breaks because the card renders them as Markdown.
function bound(text: string): string {
  return text.length > 240 ? `${text.slice(0, 239)}…` : text
}

function preview(text: string): string {
  return bound(text.slice(0, 4096).replace(/\s+/g, ' ').trim())
}

function markdownPreview(text: string): string {
  return bound(text.slice(0, 4096).trim())
}

function frameKey(row: NestedTranscriptRow): string {
  return JSON.stringify([row.sessionId, row.frameId])
}

function topLevel(row: NestedTranscriptRow): boolean {
  return !('parentToolUseId' in row && row.parentToolUseId != null) &&
    !('agentName' in row && row.agentName)
}

// A response may change its excerpt while its prompt and answer priority
// stay the same. Check the whole immutable prefix before reusing that work.
function sameOutlineStructure(previous: readonly NestedTranscriptRow[], rows: readonly NestedTranscriptRow[]) {
  if (previous.length !== rows.length) return false
  const last = rows.length - 1
  const a = previous[last]
  const b = rows[last]
  if (a !== b) {
    if (!a || !b || a.sessionId !== b.sessionId || a.frameId !== b.frameId ||
      a.isHidden !== b.isHidden || topLevel(a) !== topLevel(b) || 'origin' in a || 'origin' in b) return false
    if (a.kind === 'assistant-text' && b.kind === 'assistant-text') {
      if (a.phase !== b.phase) return false
    } else if (a.kind !== 'thinking' || b.kind !== 'thinking') return false
  }
  for (let i = 0; i < last; i++) if (previous[i] !== rows[i]) return false
  return true
}

type TailAnswer = { index: number; fallback: string }

export function createTranscriptOutlineSelector() {
  let previous: readonly NestedTranscriptRow[] = []
  let entries: TranscriptOutlineEntry[] = []
  let tail: TailAnswer | undefined
  return (rows: readonly NestedTranscriptRow[]) => {
    if (!sameOutlineStructure(previous, rows)) {
      const outline = buildOutline(rows)
      entries = outline.entries
      tail = outline.tail
    } else if (tail) {
      const row = rows.at(-1)
      const entry = entries[tail.index]!
      if (row?.kind === 'assistant-text') {
        const answer = markdownPreview(row.content) || tail.fallback
        if (entry.answer !== answer) {
          entries = entries.slice()
          entries[tail.index] = { ...entry, answer }
        }
      }
    }
    previous = rows
    return entries
  }
}

/** Derive navigation data without editing rows or traversing worker children. */
export function deriveTranscriptOutline(rows: readonly NestedTranscriptRow[]): TranscriptOutlineEntry[] {
  return buildOutline(rows).entries
}

function buildOutline(rows: readonly NestedTranscriptRow[]) {
  let tail: TailAnswer | undefined
  const excluded = new Set<string>()
  let hasImages = false
  for (const row of rows) {
    if (row.kind === 'user-image') hasImages = true
    if (row.isHidden || row.kind === 'injected-turn' || row.kind === 'task-notification' ||
      row.kind === 'question-reply' || ('origin' in row && row.origin != null)) {
      excluded.add(frameKey(row))
    }
  }
  const entries: TranscriptOutlineEntry[] = []
  const byFrame = new Map<string, TranscriptOutlineEntry>()
  const hasText = new Set<string>()
  const finalAnswers = new Set<string>()
  const promptParts = new Map<string, Set<string>>()
  let current: TranscriptOutlineEntry | undefined
  function visit(row: NestedTranscriptRow, rowKey: string, last: boolean) {
    if (!topLevel(row) || row.isHidden || (excluded.size !== 0 && excluded.has(frameKey(row)))) return
    if (row.kind === 'user-text' || row.kind === 'user-image' || row.kind === 'command-echo') {
      const id = frameKey(row)
      let entry = byFrame.get(id)
      if (!entry) {
        entry = { id, rowKey, prompt: 'Image attachment', answer: '' }
        entries.push(entry)
        byFrame.set(id, entry)
        promptParts.set(id, new Set())
      }
      current = entry
      if (row.kind !== 'user-image') {
        const text = preview(row.kind === 'command-echo'
          ? `${row.commandName.startsWith('/') ? '' : '/'}${row.commandName}${row.args ? ` ${row.args}` : ''}`
          : row.content)
        const parts = promptParts.get(id)!
        if (text && !parts.has(text)) {
          entry.prompt = preview(hasText.has(id) ? `${entry.prompt} ${text}` : text)
          parts.add(text)
          hasText.add(id)
        }
      }
    } else if (row.kind === 'assistant-text' && current) {
      const firstFinal = row.phase === 'final_answer' && !finalAnswers.has(current.id)
      // An empty final answer falls back to the earlier commentary. A repeated
      // prompt frame can make the current entry different from the last one.
      if (last && (firstFinal || !current.answer)) {
        tail = { index: entries.indexOf(current), fallback: current.answer }
      }
      const text = markdownPreview(row.content)
      if (!text) return
      if (firstFinal) {
        current.answer = text
        finalAnswers.add(current.id)
      } else if (!current.answer) {
        current.answer = text
      }
    }
  }
  if (hasImages) {
    const items = groupUserImages(rows.map(row => ({ kind: 'single' as const, row })))
    const last = items.at(-1)
    for (const item of items) {
      if (item.kind !== 'single' && item.kind !== 'user-images') continue
      const row = item.kind === 'single' ? item.row : item.members[0]!
      visit(row, item.kind === 'single' ? row.id : item.id, item === last)
    }
  } else {
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!
      visit(row, row.id, index === rows.length - 1)
    }
  }
  return { entries, tail }
}
