import type { SessionId } from '../../shared/protocol.js'

/** Only the host can retire a row. A reset or a parked tab can still return. */
export type SessionRemoved = { type: 'session-removed'; sessionId: SessionId }

export function removeSessionKey<T>(
  entries: Record<SessionId, T>,
  sessionId: SessionId,
): Record<SessionId, T> {
  if (!Object.hasOwn(entries, sessionId)) return entries
  const next = { ...entries }
  delete next[sessionId]
  return next
}

export function removeSessionSnapshot<S extends { sessions: Record<SessionId, unknown> }>(
  state: S,
  sessionId: SessionId,
): S {
  const sessions = removeSessionKey(state.sessions, sessionId)
  return sessions === state.sessions ? state : { ...state, sessions }
}
