import { getSessionId } from '../../bootstrap/state.js'
import type { Message } from '../../types/message.js'
import { isVirtualConversationMessage } from '../../utils/messagePredicates.js'
import { isCompactBoundaryMessage, SYNTHETIC_MODEL } from '../../utils/messages.js'
import type { CompactionResult } from './compact.js'

const RAPID_REFILL_ROUNDS = 3
const RAPID_REFILL_LIMIT = 3
const noRefill = { consecutiveRefills: 0, blocked: false } as const

export const RAPID_REFILL_MESSAGE =
  'Context filled up again after repeated automatic compaction. Run /compact manually or start a new chat. Read large files in smaller chunks or limit tool output before retrying.'

// The latest applied boundary is the checkpoint. This keeps the guard scoped
// to the active history and lets a manual compact or a rewind replace it.
export function getRapidRefillDecision(
  messages: readonly Message[],
  agentId?: string,
): Readonly<{ consecutiveRefills: number; blocked: boolean }> {
  const boundaryIndex = messages.findLastIndex(isCompactBoundaryMessage)
  const boundary = messages[boundaryIndex]
  if (!boundary || !isCompactBoundaryMessage(boundary)) return noRefill
  const metadata = boundary.compactMetadata
  const previous = metadata?.rapidRefill
  if (
    metadata?.trigger !== 'auto' ||
    previous?.scopeId !== (agentId ?? getSessionId())
  ) {
    return noRefill
  }

  const tailUuid = metadata.preservedSegment?.tailUuid
  const tailIndex = tailUuid === undefined
    ? boundaryIndex
    : messages.findLastIndex(message => message.uuid === tailUuid)
  // Projection or resume can omit the tail. Exclude any known preserved rows
  // that survived rather than counting them as work done after compaction.
  const preserved = tailIndex < boundaryIndex
    ? new Set(metadata.preservedMessages?.liveUuids ?? metadata.preservedMessages?.durableUuids)
    : undefined
  const startIndex = Math.max(boundaryIndex, tailIndex) + 1
  const rounds = new Set<string>()
  for (let index = messages.length - 1; index >= startIndex; index--) {
    const message = messages[index]
    if (
      message?.type !== 'assistant' ||
      message.isApiErrorMessage ||
      isVirtualConversationMessage(message) ||
      preserved?.has(message.uuid)
    ) continue
    const { id, model, stop_reason } = message.message
    if (id && model !== SYNTHETIC_MODEL && stop_reason != null) {
      rounds.add(id)
      if (rounds.size >= RAPID_REFILL_ROUNDS) return noRefill
    }
  }

  const consecutiveRefills = previous.consecutiveRefills + 1
  return { consecutiveRefills, blocked: consecutiveRefills >= RAPID_REFILL_LIMIT }
}

export function recordRapidRefillCompaction(
  result: CompactionResult,
  consecutiveRefills: number,
  agentId?: string,
): CompactionResult {
  const { boundaryMarker } = result
  if (boundaryMarker.compactMetadata?.trigger !== 'auto') return result
  return {
    ...result,
    boundaryMarker: {
      ...boundaryMarker,
      compactMetadata: {
        ...boundaryMarker.compactMetadata,
        rapidRefill: { scopeId: agentId ?? getSessionId(), consecutiveRefills },
      },
    },
  }
}
