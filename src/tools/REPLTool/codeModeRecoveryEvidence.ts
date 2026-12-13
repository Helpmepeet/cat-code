import type { Message } from '../../types/message.js'
import type { CodeModeCall } from './codeModeDispatch.js'
import type { CodeModeResult } from './codeModeHost.js'
import { codeModeChangedFilePaths, codeModeChangeKey } from './codeModeChangedFiles.js'
import { isValidRuntimeCellId } from './runtime/protocol.js'

export const SCRIPT_RECOVERY_CHARS = 16_384
export const UNKNOWN_SCRIPT_OUTCOME = 'This runtime incarnation does not own or continue the prior background execution, which has no terminal receipt here. Its final outcome is unknown; recorded completed effects remain valid. No continuation was resumed or replayed.'
const MAX_PENDING_SCRIPTS = 8
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

type PendingCall = {
  id: string
  name: string
  status: CodeModeCall['status']
  source?: string
}

export type PendingScriptEvidence = {
  cellId: string
  generation: string
  taskId: string
  source: string
  calls: PendingCall[]
  paths: string[]
  omitted: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isPendingScriptEvidence(value: unknown): value is PendingScriptEvidence[] {
  return Array.isArray(value) && value.length <= MAX_PENDING_SCRIPTS &&
    JSON.stringify(value).length <= SCRIPT_RECOVERY_CHARS &&
    value.every(entry => isRecord(entry) && isValidRuntimeCellId(entry.cellId) &&
      typeof entry.generation === 'string' && uuid.test(entry.generation) &&
      isValidRuntimeCellId(entry.taskId) && typeof entry.source === 'string' && uuid.test(entry.source) &&
      typeof entry.omitted === 'number' && Number.isSafeInteger(entry.omitted) && entry.omitted >= 0 &&
      Array.isArray(entry.paths) && entry.paths.every(path => typeof path === 'string' && path.length > 0) &&
      Array.isArray(entry.calls) && entry.calls.every(call => isRecord(call) && isValidRuntimeCellId(call.id) &&
        typeof call.name === 'string' && call.name.length <= 512 &&
        (call.status === 'running' || call.status === 'completed' || call.status === 'failed' ||
          call.status === 'cancelled' || call.status === 'blocked' || call.status === 'skipped') &&
        (call.source === undefined || (typeof call.source === 'string' && uuid.test(call.source)))))
}

type ScriptOutcome = {
  result: CodeModeResult
  source: string
  message?: Extract<Message, { type: 'user' }>
  pending?: PendingScriptEvidence
}
const identity = (cell: { cellId: string; generation: string; taskId?: string }) =>
  JSON.stringify([cell.cellId, cell.generation, cell.taskId ?? null])

export function collectScriptOutcomes(messages: readonly Message[]): ScriptOutcome[] {
  const launchers = new Map<string, string>()
  const outcomes = new Map<string, ScriptOutcome>()
  for (const message of messages) {
    if (message.type === 'assistant' && !message.isVirtual) {
      for (const block of message.message.content) {
        if (block.type === 'tool_use' && block.name === 'REPL') launchers.set(block.id, message.uuid)
      }
    }
    if (message.type !== 'attachment' || !isRecord(message.attachment) || message.attachment.type !== 'script_outcomes') continue
    const pending = message.attachment.pending
    if (!pending || !isPendingScriptEvidence(pending)) continue
    for (const entry of pending) {
      outcomes.set(identity(entry), {
        source: entry.source, pending: entry,
        result: {
          kind: 'code-mode', cellId: entry.cellId, generation: entry.generation, taskId: entry.taskId,
          status: 'running', code: '', description: 'Background Script', output: '',
          calls: entry.calls.map(call => ({ toolUseId: call.id, name: call.name, input: {}, status: call.status })),
          changedFiles: entry.paths.map(path => ({ path })),
        },
      })
    }
  }
  for (const message of messages) {
    if (message.type !== 'user' || message.isVirtual || !message.sourceToolAssistantUUID) continue
    const data = message.toolUseResult
    if (!isRecord(data) || data.kind !== 'code-mode' || typeof data.cellId !== 'string' ||
        typeof data.generation !== 'string' || !Array.isArray(data.calls) || !Array.isArray(data.changedFiles)) continue
    const result = data as CodeModeResult
    const key = identity(result)
    const previous = outcomes.get(key)
    const source = message.sourceToolAssistantUUID
    if (source !== launchers.get(result.cellId) && source !== previous?.source) continue
    if (result.status === 'running' && previous && (previous.pending || previous.result.status !== 'running')) continue
    if (result.error === UNKNOWN_SCRIPT_OUTCOME && previous && previous.result.status !== 'running' &&
        previous.result.error !== UNKNOWN_SCRIPT_OUTCOME) continue
    outcomes.set(key, { result, source, message })
  }
  return [...outcomes.values()]
}

export function collectScriptEffects(outcome: ScriptOutcome, messages: readonly Message[]) {
  const { result, pending } = outcome
  const calls = new Map(result.calls.map(call => [call.toolUseId, { ...call }]))
  const sources = new Map(pending?.calls.flatMap(call => call.source ? [[call.id, call.source] as const] : []))
  const changedFiles = new Map(result.changedFiles.map(file => [codeModeChangeKey(file.path), file]))
  for (const message of messages) {
    if ((message.type !== 'assistant' && message.type !== 'user') || !message.isVirtual ||
        message.codeMode?.cellId !== result.cellId || message.codeMode.generation !== result.generation) continue
    if (message.type === 'assistant') for (const block of message.message.content) {
      if (block.type !== 'tool_use') continue
      sources.set(block.id, message.uuid)
      if (!calls.has(block.id)) calls.set(block.id, {
        toolUseId: block.id, name: block.name, input: block.input, status: 'running',
        ...(message.codeMode.line ? { line: message.codeMode.line } : {}),
      })
    }
    if (message.type === 'user' && Array.isArray(message.message.content)) for (const block of message.message.content) {
      if (block.type !== 'tool_result' || !message.sourceToolAssistantUUID ||
          sources.get(block.tool_use_id) !== message.sourceToolAssistantUUID) continue
      const call = calls.get(block.tool_use_id)
      if (!call) continue
      call.status = message.toolResultStatus === 'cancelled' ? 'cancelled'
        : message.permissionDecision ? (message.permissionDecision.humanDisposition === 'skip' ? 'skipped' : 'blocked')
        : block.is_error ? 'failed' : 'completed'
      if (call.status === 'completed') {
        for (const path of codeModeChangedFilePaths(call.name, message.toolUseResult)) changedFiles.set(codeModeChangeKey(path), { path })
      }
    }
  }
  return { calls, sources, changedFiles }
}

function pendingCall(call: CodeModeCall, source: string | undefined): PendingCall {
  return { id: call.toolUseId, name: call.name.slice(0, 512), status: call.status, source }
}

export function compactPendingScripts(messages: readonly Message[]): PendingScriptEvidence[] {
  const open = collectScriptOutcomes(messages).filter(outcome => outcome.result.status === 'running' && outcome.result.taskId)
    .slice(-MAX_PENDING_SCRIPTS)
  if (!open.length) return []
  const budget = Math.floor((SCRIPT_RECOVERY_CHARS - 16) / open.length)
  return open.flatMap(outcome => {
    const { result, source } = outcome
    if (!isValidRuntimeCellId(result.cellId) || !uuid.test(result.generation) ||
        !isValidRuntimeCellId(result.taskId) || !uuid.test(source)) return []
    const { calls, sources, changedFiles } = collectScriptEffects(outcome, messages)
    const entry: PendingScriptEvidence = {
      cellId: result.cellId, generation: result.generation, taskId: result.taskId, source,
      calls: [], paths: [], omitted: outcome.pending?.omitted ?? 0,
    }
    let remaining = budget - JSON.stringify(entry).length - 32
    for (const { path } of changedFiles.values()) {
      const size = JSON.stringify(path).length + 1
      if (size <= remaining) { entry.paths.push(path); remaining -= size }
      else entry.omitted++
    }
    // Outstanding child identities pair with results appended after compaction.
    const children = [...calls.values()].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
    for (const call of children) {
      const child = pendingCall(call, sources.get(call.toolUseId))
      const size = JSON.stringify(child).length + 1
      if (size <= remaining && isValidRuntimeCellId(child.id)) { entry.calls.push(child); remaining -= size }
      else entry.omitted++
    }
    return [entry]
  })
}
