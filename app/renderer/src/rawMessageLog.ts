import type { SDKMessage } from '@cat-code/engine/sdk'
import {
  HISTORY_REPLAY_TRUNCATION_REQUEST_ID,
  REPLAY_BUFFER_TRUNCATION_REQUEST_ID,
  type ServerFrame,
  type SessionId,
} from '../../shared/protocol.js'
import { isAppReadyFrame } from './connectionState.js'
import type { BatchAction } from './serverFrameBatch.js'

/**
 * Sized so the BYTE budget below is what binds, the same correction
 * `DEFAULT_MAX_BUFFERED_FRAMES` took (app/main/replayBuffer.ts) and
 * `MAX_HISTORY_REPLAY_FRAMES` took after it. 512 was the third copy of the
 * P1-0 walking-skeleton number and truncated real sessions at roughly a
 * quarter of their length while the byte budget sat nearly empty. Raising the
 * count does NOT raise this store's memory ceiling: 8 MiB already bounded it,
 * and the count only ever cut retention short of that.
 */
export const DEFAULT_MAX_RAW_MESSAGES = 8_000
/**
 * Per-session raw-message retention budget, measured as serialized UTF-8 JSON.
 * Oldest messages are evicted until both this and the count cap hold; an
 * individually oversized message is therefore observed live but not retained.
 */
export const DEFAULT_MAX_RAW_MESSAGE_BYTES = 8 * 1024 * 1024

export type RawMessageSessionLog = {
  inputEnabled: boolean
  messages: SDKMessage[]
  retainedBytes: number
  truncated: boolean
  error: string | null
  /** Display-only acknowledgement; the diagnostic itself stays available. */
  dismissedNotice?: string | null
  /** Parallel to messages; avoids re-serializing surviving messages on eviction. */
  messageBytes: number[]
}

export type RawMessageLogState = {
  sessions: Record<SessionId, RawMessageSessionLog>
}

export type RawMessageLogLimits = {
  maxMessages: number
  maxBytes: number
}

const DEFAULT_LIMITS: RawMessageLogLimits = {
  maxMessages: DEFAULT_MAX_RAW_MESSAGES,
  maxBytes: DEFAULT_MAX_RAW_MESSAGE_BYTES,
}

export type RawMessageLogAction =
  | ServerFrame
  | { type: 'session-removed'; sessionId: SessionId }
  | { type: 'notice-dismissed'; sessionId: SessionId; notice: string }

const EMPTY_SESSION_LOG: RawMessageSessionLog = {
  inputEnabled: false,
  messages: [],
  retainedBytes: 0,
  truncated: false,
  error: null,
  messageBytes: [],
}

export function createRawMessageLogState(): RawMessageLogState {
  return { sessions: {} }
}

export function selectRawMessageLog(
  state: RawMessageLogState,
  sessionId: SessionId | null,
): RawMessageSessionLog {
  return sessionId
    ? (state.sessions[sessionId] ?? EMPTY_SESSION_LOG)
    : EMPTY_SESSION_LOG
}

export function reduceServerFrame(
  state: RawMessageLogState,
  action: RawMessageLogAction,
): RawMessageLogState {
  if ('type' in action) {
    if (action.type === 'notice-dismissed') {
      const session = state.sessions[action.sessionId] ?? EMPTY_SESSION_LOG
      if (session.error !== null && session.error !== action.notice) return state
      if (session.dismissedNotice === action.notice) return state
      return updateSession(state, action.sessionId, {
        ...session,
        dismissedNotice: action.notice,
      })
    }
    if (action.type === 'session-removed') {
      if (!state.sessions[action.sessionId]) return state
      const sessions = { ...state.sessions }
      delete sessions[action.sessionId]
      return { ...state, sessions }
    }
    return state
  }
  return reduceServerFrameWithLimits(state, action, DEFAULT_LIMITS)
}

export function reduceRawMessageLog(
  state: RawMessageLogState,
  action: RawMessageLogAction | BatchAction<ServerFrame>,
): RawMessageLogState {
  if ('type' in action && action.type === '__frameBatch') {
    return reduceServerFramesWithLimits(state, action.actions, DEFAULT_LIMITS)
  }
  return reduceServerFrame(state, action)
}

export function reduceServerFrameWithLimits(
  state: RawMessageLogState,
  frame: ServerFrame,
  limits: RawMessageLogLimits,
): RawMessageLogState {
  const session = state.sessions[frame.sessionId]
  if (frame.kind !== 'event' || frame.event.type !== 'message') {
    const updated = reduceLogStatus(session, frame)
    return updated && updated !== session
      ? updateSession(state, frame.sessionId, updated)
      : state
  }
  if (!session) return state

  // Crash recovery replays the same UUIDs against the retained log. Old UUIDs
  // can re-enter after eviction, and live frames always record what arrived.
  if (frame.replay === true) {
    const uuid = messageUuid(frame.event.message)
    if (uuid !== null && session.messages.some(m => messageUuid(m) === uuid)) {
      return state
    }
  }

  const messageBytes = serializedUtf8Bytes(frame.event.message)
  if (messageBytes > limits.maxBytes || limits.maxMessages < 1) {
    return updateSession(state, frame.sessionId, {
      ...session, messages: [], messageBytes: [], retainedBytes: 0, truncated: true,
    })
  }

  // One large live result can evict thousands of messages. Find the surviving
  // suffix first so each array needs only one slice.
  let head = 0
  let retainedBytes = session.retainedBytes + messageBytes
  while (session.messages.length + 1 - head > limits.maxMessages || retainedBytes > limits.maxBytes) {
    retainedBytes -= session.messageBytes[head++]!
  }
  const messages = appendRetained(session.messages, head, frame.event.message)
  const sizes = appendRetained(session.messageBytes, head, messageBytes)
  return updateSession(state, frame.sessionId, {
    ...session,
    messages,
    messageBytes: sizes,
    retainedBytes,
    truncated: session.truncated || head > 0,
  })
}

function appendRetained<T>(values: T[], head: number, value: T): T[] {
  // Concat avoids V8 spare capacity on immutable append. Slice first on bulk
  // eviction to avoid copying the full array.
  if (head > 1) return values.slice(head).concat([value])
  const next = values.concat([value])
  if (head === 1) next.shift()
  return next
}

function reduceLogStatus(
  session: RawMessageSessionLog | undefined,
  frame: ServerFrame,
): RawMessageSessionLog | undefined {
  if (isAppReadyFrame(frame)) {
    return {
      ...(session ?? EMPTY_SESSION_LOG),
      inputEnabled: frame.payload.inputEnabled,
      error: null,
      dismissedNotice: null,
    }
  }

  if (frame.kind === 'transcript.reset') {
    if (!session) return session
    return {
      ...EMPTY_SESSION_LOG,
      inputEnabled: session.inputEnabled,
    }
  }

  if (frame.kind === 'error') {
    // Transcript truncation has a boundary row. Image preview truncation uses
    // the dismissible error line along with other errors.
    if (
      frame.requestId === REPLAY_BUFFER_TRUNCATION_REQUEST_ID ||
      frame.requestId === HISTORY_REPLAY_TRUNCATION_REQUEST_ID
    ) {
      return session
    }
    return {
      ...(session ?? EMPTY_SESSION_LOG),
      error: frame.message,
      dismissedNotice: null,
    }
  }

  // Match the readiness signal in connectionState: the composer checks both.
  if (session && frame.kind === 'event' && frame.event.type === 'turn.status') {
    const inputEnabled = !frame.event.activeTurn
    if (session.inputEnabled !== inputEnabled) return { ...session, inputEnabled }
  }
  return session
}

type MessageDraft = Pick<
  RawMessageSessionLog,
  'messages' | 'messageBytes' | 'retainedBytes' | 'truncated'
> & {
  head: number
  uuidCounts?: Map<string, number>
}

export function reduceServerFramesWithLimits(
  state: RawMessageLogState,
  frames: readonly ServerFrame[],
  limits: RawMessageLogLimits,
): RawMessageLogState {
  if (frames.length === 0) return state
  if (frames.length === 1) return reduceServerFrameWithLimits(state, frames[0]!, limits)

  // Scanning a handful of frames avoids indexing the full retained log for a
  // short replay, especially when its UUIDs are near the front of the log.
  const indexReplay = frames.length > 8
  const updated = new Map<SessionId, RawMessageSessionLog>()
  const drafts = new Map<SessionId, MessageDraft>()
  for (const frame of frames) {
    const { sessionId } = frame
    const session = updated.get(sessionId) ?? state.sessions[sessionId]
    if (frame.kind !== 'event' || frame.event.type !== 'message') {
      const next = reduceLogStatus(session, frame)
      if (next && next !== session) updated.set(sessionId, next)
      if (frame.kind === 'transcript.reset') drafts.delete(sessionId)
      continue
    }
    if (!session) continue

    let draft = drafts.get(sessionId)
    if (!draft) {
      draft = {
        messages: session.messages,
        messageBytes: session.messageBytes,
        retainedBytes: session.retainedBytes,
        truncated: session.truncated,
        head: 0,
      }
      drafts.set(sessionId, draft)
    }
    appendBatchMessage(session, draft, frame.event.message, frame.replay === true, indexReplay, limits)
  }

  for (const [sessionId, draft] of drafts) {
    const session = updated.get(sessionId) ?? state.sessions[sessionId]!
    if (session.messages === draft.messages) continue
    updated.set(sessionId, {
      ...session,
      messages: draft.head === 0 ? draft.messages : draft.messages.slice(draft.head),
      messageBytes: draft.head === 0 ? draft.messageBytes : draft.messageBytes.slice(draft.head),
      retainedBytes: draft.retainedBytes,
      truncated: draft.truncated,
    })
  }
  if (updated.size === 0) return state
  return { ...state, sessions: { ...state.sessions, ...Object.fromEntries(updated) } }
}

function appendBatchMessage(
  session: RawMessageSessionLog,
  draft: MessageDraft,
  message: SDKMessage,
  replay: boolean,
  indexReplay: boolean,
  limits: RawMessageLogLimits,
): boolean {
  const uuid = messageUuid(message)
  if (replay && uuid !== null) {
    if (!indexReplay) {
      for (let i = draft.head; i < draft.messages.length; i++) {
        if (messageUuid(draft.messages[i]!) === uuid) return false
      }
    } else if (!draft.uuidCounts) {
      const counts = new Map<string, number>()
      for (let i = draft.head; i < draft.messages.length; i++) {
        const heldUuid = messageUuid(draft.messages[i]!)
        if (heldUuid !== null) counts.set(heldUuid, (counts.get(heldUuid) ?? 0) + 1)
      }
      draft.uuidCounts = counts
    }
    if (draft.uuidCounts?.has(uuid)) return false
  }

  if (draft.messages === session.messages) {
    draft.messages = session.messages.slice()
    draft.messageBytes = session.messageBytes.slice()
  }
  const bytes = serializedUtf8Bytes(message)
  draft.messages.push(message)
  draft.messageBytes.push(bytes)
  draft.retainedBytes += bytes
  const counts = draft.uuidCounts
  if (uuid !== null && counts) counts.set(uuid, (counts.get(uuid) ?? 0) + 1)

  // Evict logically after each append so the next replay sees the same UUIDs
  // as a single-frame dispatch. Slice the physical arrays only at publication.
  while (
    draft.messages.length - draft.head > limits.maxMessages ||
    draft.retainedBytes > limits.maxBytes
  ) {
    if (counts) {
      const evictedUuid = messageUuid(draft.messages[draft.head]!)
      if (evictedUuid !== null) {
        const count = counts.get(evictedUuid)!
        if (count === 1) counts.delete(evictedUuid)
        else counts.set(evictedUuid, count - 1)
      }
    }
    draft.retainedBytes -= draft.messageBytes[draft.head] ?? 0
    draft.head++
    draft.truncated = true
  }
  return true
}

function updateSession(
  state: RawMessageLogState,
  sessionId: SessionId,
  session: RawMessageSessionLog,
): RawMessageLogState {
  return {
    ...state,
    sessions: { ...state.sessions, [sessionId]: session },
  }
}

// Raw retention measures the wire representation, including JSON escapes.
// Reuse a bounded buffer so a single image cannot allocate a second image-sized copy.
const utf8Encoder = new TextEncoder()
const utf8Scratch = new Uint8Array(64 * 1024)

function serializedUtf8Bytes(value: unknown): number {
  const json = JSON.stringify(value) ?? ''
  if (!/[^\x00-\x7f]/.test(json)) return json.length

  let bytes = 0
  let offset = 0
  while (offset < json.length) {
    // Bound the input, too. Encoding the whole remaining suffix on each
    // iteration can repeatedly flatten megabytes of multilingual text.
    const { read, written } = utf8Encoder.encodeInto(
      json.slice(offset, offset + utf8Scratch.length),
      utf8Scratch,
    )
    offset += read
    bytes += written
  }
  utf8Scratch.fill(0, 0, Math.min(bytes, utf8Scratch.length))
  return bytes
}

/** The message's engine uuid, or null when absent/empty (then never deduped). */
function messageUuid(message: SDKMessage): string | null {
  const uuid = (message as { uuid?: unknown }).uuid
  return typeof uuid === 'string' && uuid.length > 0 ? uuid : null
}
