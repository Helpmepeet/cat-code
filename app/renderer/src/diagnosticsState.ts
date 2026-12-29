/**
 * Diagnostics domain state — PROGRAM-PLAN §5 layer 3 (per-domain selector),
 * the renderer half of the P4-14 diagnostics read seam. Basic facts arrive
 * before optional installation checks. A reducer over the read-only frames
 * plus a read-time selector; stays OUT of `transcriptProjector.ts`, matching
 * the lifecycle of `settingsState.ts`.
 */

import type {
  DiagnosticsFacts,
  DiagnosticsSnapshot,
  ServerFrame,
  SessionId,
} from '../../shared/protocol.js'
import { removeSessionSnapshot, type SessionRemoved } from './sessionRemoval.js'

export type SessionDiagnostics = DiagnosticsSnapshot | DiagnosticsFacts

export type DiagnosticsState = {
  /** Latest diagnostics per session; null once seen-then-reset (lifecycle). */
  sessions: Record<SessionId, SessionDiagnostics | null>
}

export type DiagnosticsAction = { type: 'frame'; frame: ServerFrame } | SessionRemoved

export function createDiagnosticsState(): DiagnosticsState {
  return { sessions: {} }
}

export function reduceDiagnosticsState(
  state: DiagnosticsState,
  action: DiagnosticsAction,
): DiagnosticsState {
  if (action.type === 'session-removed') return removeSessionSnapshot(state, action.sessionId)
  const { frame } = action

  if (frame.kind === 'diagnostics.facts' || frame.kind === 'diagnostics.snapshot') {
    return {
      ...state,
      sessions: { ...state.sessions, [frame.sessionId]: frame.diagnostics },
    }
  }

  // A process/transport reset drops stale diagnostics; fresh facts arrive on
  // re-attach. Untracked sessions are left alone (mirrors settingsState).
  if (frame.kind === 'lifecycle') {
    if (!(frame.sessionId in state.sessions)) return state
    return {
      ...state,
      sessions: { ...state.sessions, [frame.sessionId]: null },
    }
  }

  return state
}

/** The latest engine diagnostics for a session (null before the first frame). */
export function selectDiagnosticsSnapshot(
  state: DiagnosticsState,
  sessionId: SessionId | null,
): SessionDiagnostics | null {
  const snapshot = sessionId ? state.sessions[sessionId] : undefined
  return snapshot ?? null
}
