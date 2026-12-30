import type { SessionDescriptor } from '../../shared/hostApi.js'
import { groupAgentDelegates, type NestedTranscriptRow, type TranscriptDisplayItem } from './transcriptProjector.js'
import { groupReasoningRuns, type ReasoningLayoutItem, type ReasoningLayoutMode } from './reasoningLayout.js'
import { groupToolRuns, type TranscriptLayoutItem } from './toolRunLayout.js'
import { groupUserImages } from './userImageLayout.js'
import { narrationRowIds } from './transcriptViewModel.js'
import {
  deriveFocusedSegments,
  deriveFocusedTranscript,
  summarizeFocusedWork,
  type FocusedFilesItem,
  type FocusedTranscriptItem,
  type FocusedTurnItem,
} from './focusedTranscriptLayout.js'
import type { TranscriptMode } from './transcriptMode.js'

/**
 * The `trail` reasoning mode's grouping pass. `blocks` returns the items
 * untouched, so selecting it restores exactly the pre-existing row-per-block
 * rendering — the two modes differ by this one derivation plus the row
 * components they dispatch, nothing else.
 */
export function groupDisplayItems(
  items: readonly TranscriptDisplayItem[],
  mode: ReasoningLayoutMode,
): readonly ReasoningLayoutItem[] {
  // `blocks` returns the input array BY REFERENCE — copying it would throw away
  // the identity `groupAgentDelegates` caches per rows-slice.
  return mode === 'trail' ? groupReasoningRuns(items) : items
}

export function displayItemKey(item: TranscriptLayoutItem): string {
  return item.kind === 'single' ? item.row.id : item.id
}

export type PersistedContextTransition = NonNullable<SessionDescriptor['contextTransitions']>[number]
export type ContextTransition = Omit<PersistedContextTransition, 'binding'> & { binding: { kind: 'project' | 'managed' } }

export type TranscriptLaneEntry =
  | { kind: 'item'; item: TranscriptLayoutItem }
  | { kind: 'focused'; turn: FocusedTurnItem }
  | { kind: 'focused-files'; item: FocusedFilesItem }
  | { kind: 'transition'; transition: ContextTransition }

type Lane = ReturnType<typeof layoutWithContextTransitions> & { entryKeys: string[] }

// Replacing the last visible prose block cannot change group boundaries,
// narration or entry keys. Rebuild any live Focused work that contains it.
function updateStreamingProse(
  rows: readonly NestedTranscriptRow[],
  previous: readonly NestedTranscriptRow[],
  lane: Lane,
): Lane | undefined {
  const old = previous.at(-1)
  const last = rows.at(-1)
  if (rows.length !== previous.length || old?.kind !== 'assistant-text' || last?.kind !== 'assistant-text' ||
    !old.isStreaming || !last.isStreaming || old.id !== last.id || old.frameId !== last.frameId ||
    old.phase !== last.phase || old.replayEndTurn !== last.replayEndTurn ||
    old.isHidden || last.isHidden || old.parentToolUseId || last.parentToolUseId ||
    old.children.length || last.children.length) return
  for (let i = rows.length - 2; i >= 0; i--) if (rows[i] !== previous[i]) return

  const tail = lane.entries.at(-1)
  let replacement: TranscriptLaneEntry
  if (tail?.kind === 'item' && tail.item.kind === 'single' && tail.item.row === old) {
    replacement = { kind: 'item', item: { kind: 'single', row: last } }
  } else if (tail?.kind === 'focused' && tail.turn.live && tail.turn.rows.at(-1) === old) {
    const work = tail.turn.rows.slice()
    work[work.length - 1] = last
    replacement = { kind: 'focused', turn: {
      ...tail.turn, ...summarizeFocusedWork(work), rows: work, segments: deriveFocusedSegments(work),
    } }
  } else return

  const entries = lane.entries.slice()
  entries[entries.length - 1] = replacement
  return { ...lane, entries }
}

/** Keep one layout per mounted view. Dividers also depend on hidden boundary rows. */
export function createTranscriptLaneSelector() {
  let prior: {
    rows: readonly NestedTranscriptRow[]
    mode: ReasoningLayoutMode
    transcriptMode: TranscriptMode
    turnLive: boolean
    lane: Lane
  } | undefined
  return (...args: Parameters<typeof layoutWithContextTransitions>): Lane => {
    const [rows, , mode, transitions, transcriptMode, turnLive] = args
    if (!transitions.length && prior && prior.mode === mode &&
      prior.transcriptMode === transcriptMode && prior.turnLive === turnLive) {
      if (rows === prior.rows) return prior.lane
      const lane = updateStreamingProse(rows, prior.rows, prior.lane)
      if (lane) {
        prior = { rows, mode, transcriptMode, turnLive, lane }
        return lane
      }
    }

    const { entries, narration } = layoutWithContextTransitions(...args)
    const entryKeys = entries.map(entry => entry.kind === 'transition'
      ? `context-transition:${entry.transition.id}`
      : entry.kind === 'focused' ? entry.turn.id : entry.kind === 'focused-files' ? entry.item.id : displayItemKey(entry.item))
    const lane = { entries, entryKeys, narration }
    prior = transitions.length ? undefined : { rows, mode, transcriptMode, turnLive, lane }
    return lane
  }
}

/** A move belongs between producer frames, before display-only row grouping. */
export function layoutWithContextTransitions(
  rows: readonly NestedTranscriptRow[],
  boundaryRows: readonly NestedTranscriptRow[],
  mode: ReasoningLayoutMode,
  transitions: readonly ContextTransition[],
  transcriptMode: TranscriptMode,
  turnLive: boolean,
): { entries: TranscriptLaneEntry[]; narration: Set<string> } {
  const layout = (parts: readonly FocusedTranscriptItem[]): { entries: TranscriptLaneEntry[]; narration: Set<string> } => {
    const entries: TranscriptLaneEntry[] = []
    const narration = new Set<string>()
    for (const part of parts) {
      if (part.kind === 'focused-turn') {
        entries.push({ kind: 'focused', turn: part })
        continue
      }
      if (part.kind === 'focused-files') {
        entries.push({ kind: 'focused-files', item: part })
        continue
      }
      const items = groupUserImages(groupToolRuns(groupDisplayItems(groupAgentDelegates(part.rows), mode)))
      for (const id of narrationRowIds(items)) narration.add(id)
      if (transcriptMode === 'focused') for (const row of part.rows) {
        if (row.kind === 'assistant-text' && row.phase === 'final_answer') narration.delete(row.id)
      }
      for (const item of items) entries.push({ kind: 'item', item })
    }
    return { entries, narration }
  }
  if (transitions.length === 0) {
    return layout(transcriptMode === 'focused' ? deriveFocusedTranscript(rows, turnLive) : [{ kind: 'rows', rows }])
  }
  const visibleIndexById = new Map(rows.map((row, index) => [row.id, index]))
  const lastRowByFrame = new Map<string, number>()
  let precedingVisibleRow = -1
  for (const row of boundaryRows) {
    precedingVisibleRow = visibleIndexById.get(row.id) ?? precedingVisibleRow
    lastRowByFrame.set(row.frameId, precedingVisibleRow)
  }
  const atRow = new Map<number, ContextTransition[]>()
  for (const transition of transitions) {
    const index = transition.afterFrameId === null
      ? -1
      : lastRowByFrame.get(transition.afterFrameId)
    // A bounded replay may omit the anchor. Showing its divider at the tail
    // would falsely place old project work after the new messages.
    if (index === undefined) continue
    const existing = atRow.get(index)
    if (existing) existing.push(transition)
    else atRow.set(index, [transition])
  }

  const entries: TranscriptLaneEntry[] = []
  const narration = new Set<string>()
  let chunk: NestedTranscriptRow[] = []
  const flush = () => {
    if (chunk.length === 0) return
    const grouped = layout([{ kind: 'rows', rows: chunk }])
    for (const id of grouped.narration) narration.add(id)
    entries.push(...grouped.entries)
    chunk = []
  }
  const mark = (index: number) => {
    const matching = atRow.get(index)
    if (!matching) return
    flush()
    for (const transition of matching) entries.push({ kind: 'transition', transition })
  }
  mark(-1)
  const parts = transcriptMode === 'focused'
    ? deriveFocusedTranscript(rows, turnLive, new Set([...atRow.keys()].flatMap(index => rows[index] ? [rows[index]!.id] : [])))
    : [{ kind: 'rows' as const, rows }]
  for (const part of parts) {
    if (part.kind === 'focused-turn') {
      flush()
      entries.push({ kind: 'focused', turn: part })
      const last = part.rows.at(-1)
      if (last) mark(visibleIndexById.get(last.id)!)
    } else if (part.kind === 'focused-files') {
      flush()
      // A move made after the answer comes after the turn's files too.
      let at = entries.length
      while (entries[at - 1]?.kind === 'transition') at--
      entries.splice(at, 0, { kind: 'focused-files', item: part })
    } else {
      for (const row of part.rows) {
        chunk.push(row)
        mark(visibleIndexById.get(row.id)!)
      }
    }
  }
  flush()
  return { entries, narration }
}
