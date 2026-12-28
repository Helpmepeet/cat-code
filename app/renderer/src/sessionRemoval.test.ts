import { expect, test } from 'bun:test'
import { createSettingsState, reduceSettingsState } from './settingsState.js'
import { createAgentConfigState, reduceAgentConfigState } from './agentConfigState.js'
import { createDiagnosticsState, reduceDiagnosticsState } from './diagnosticsState.js'
import { createSlashCatalogState, reduceSlashCatalogState } from './slashCatalogState.js'
import { createWorkspaceTrustState, reduceWorkspaceTrustState } from './workspaceTrustState.js'
import { createRemoteSettingsState, reduceRemoteSettingsState } from './remoteSettingsState.js'
import { createContextBreakdownState, reduceContextBreakdownState } from './contextBreakdownState.js'
import { createGoalMemoryState, reduceGoalMemoryState } from './goalMemoryState.js'
import { createVerbAckResultState, reduceVerbAckResultState } from './verbAckResultState.js'
import type { SessionRemoved } from './sessionRemoval.js'

const removal: SessionRemoved = { type: 'session-removed', sessionId: 'gone' }

function expectSessionRemoval<State extends { sessions: Record<string, unknown> }>(
  create: () => State,
  reduce: (state: State, event: SessionRemoved) => State,
) {
  const before = { ...create(), sessions: { gone: null, kept: null } }
  const after = reduce(before, removal)
  expect(after).toEqual({ ...before, sessions: { kept: null } })
  expect(before.sessions).toEqual({ gone: null, kept: null })
  expect(reduce(after, removal)).toBe(after)
}

test('settings removes a session snapshot', () => {
  expectSessionRemoval(createSettingsState, reduceSettingsState)
})

test('agent config removes a session snapshot', () => {
  expectSessionRemoval(createAgentConfigState, reduceAgentConfigState)
})

test('diagnostics removes a session snapshot', () => {
  expectSessionRemoval(createDiagnosticsState, reduceDiagnosticsState)
})

test('slash catalog removes a session snapshot', () => {
  expectSessionRemoval(createSlashCatalogState, reduceSlashCatalogState)
})

test('workspace trust removes a session snapshot', () => {
  expectSessionRemoval(createWorkspaceTrustState, reduceWorkspaceTrustState)
})

test('remote settings removes a session snapshot', () => {
  expectSessionRemoval(createRemoteSettingsState, reduceRemoteSettingsState)
})

test('slash catalog removal preserves sibling payload identity', () => {
  const before = { ...createSlashCatalogState(), sessions: { gone: [], kept: [] } }
  const after = reduceSlashCatalogState(before, removal)
  expect(after).toEqual({ ...before, sessions: { kept: before.sessions.kept } })
  expect(after.sessions.kept).toBe(before.sessions.kept)
  expect(before.sessions).toHaveProperty('gone')
  expect(reduceSlashCatalogState(after, removal)).toBe(after)
})

test('context breakdown removes a session snapshot and its controls', () => {
  const before = {
    ...createContextBreakdownState(),
    sessions: { gone: null, kept: null },
    controls: { gone: { currentModel: 'a' }, kept: { currentModel: 'b' } },
  }
  const after = reduceContextBreakdownState(before, removal)
  expect(after).toEqual({ ...before, sessions: { kept: null }, controls: { kept: { currentModel: 'b' } } })
  expect(before.sessions).toEqual({ gone: null, kept: null })
  expect(before.controls.gone.currentModel).toBe('a')
  expect(reduceContextBreakdownState(after, removal)).toBe(after)
})

test('context breakdown removes controls even without a session snapshot', () => {
  const before = {
    ...createContextBreakdownState(),
    sessions: { kept: null },
    controls: { gone: { currentModel: 'a' }, kept: { currentModel: 'b' } },
  }
  const after = reduceContextBreakdownState(before, removal)
  expect(after).toEqual({ ...before, controls: { kept: { currentModel: 'b' } } })
  expect(after.sessions).toBe(before.sessions)
  expect(before.controls.gone.currentModel).toBe('a')
  expect(reduceContextBreakdownState(after, removal)).toBe(after)
})

test('goal memory removes the session goal', () => {
  const before = { ...createGoalMemoryState(), goals: { gone: null, kept: null } }
  const after = reduceGoalMemoryState(before, removal)
  expect(after).toEqual({ ...before, goals: { kept: null } })
  expect(before.goals).toEqual({ gone: null, kept: null })
  expect(reduceGoalMemoryState(after, removal)).toBe(after)
})

test('verb acknowledgement removes the session result', () => {
  const before = { ...createVerbAckResultState(), lastBySession: { gone: null, kept: null } }
  const after = reduceVerbAckResultState(before, removal)
  expect(after).toEqual({ ...before, lastBySession: { kept: null } })
  expect(before.lastBySession).toEqual({ gone: null, kept: null })
  expect(reduceVerbAckResultState(after, removal)).toBe(after)
})
