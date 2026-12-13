export type CodeModeStatus = 'completed' | 'failed' | 'cancelled' | 'blocked' | 'yielded' | 'running' | 'unknown'
export type CodeModeCall = { toolUseId: string; name: string; input: unknown; inputOmission?: { bytes: number }; status: string; started?: boolean; line?: number; result?: unknown; error?: string; outcomeUnknown?: true; savedOutput?: { path: string; bytes?: number } }
// Keep the host's error receipt intact for replay and recovery. Only the
// presentation distinguishes uncertain effects from a known failure.
const recoveryView = Symbol('Script recovery display')
export type CodeModeEnvelope = {
  [recoveryView]?: CodeModeEnvelope
  kind: 'code-mode'; cellId: string; generation: string; description: string; code: string
  taskId?: string
  status: CodeModeStatus; output: string; calls: CodeModeCall[]
  changedFiles: { path: string; additions?: number; deletions?: number }[]; error?: string; line?: number
}
/** Audit-shaped data from any other tool is ordinary output, not host provenance. */
export function codeModeForRow(row: { toolName: string; toolUseId: string; result: { codeMode?: CodeModeEnvelope } | null }): CodeModeEnvelope | undefined {
  return row.toolName === 'REPL' && row.result?.codeMode?.cellId === row.toolUseId ? codeModeDisplayReceipt(row.result.codeMode) : undefined
}
export function codeModeDisplayReceipt(cell: CodeModeEnvelope): CodeModeEnvelope {
  return cell[recoveryView] ?? cell
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const line = (value: unknown) => value === undefined || (Number.isSafeInteger(value) && (value as number) > 0)
const count = (value: unknown) => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0)
const statuses = new Set(['completed', 'failed', 'cancelled', 'blocked', 'yielded', 'running', 'unknown'])
const callStatuses = new Set(['completed', 'failed', 'cancelled', 'blocked', 'running', 'skipped'])
// TWIN: UNKNOWN_SCRIPT_OUTCOME in codeModeRecoveryEvidence.ts. Persisted
// recovery receipts use the failure wire status with this exact diagnostic.
const UNKNOWN_SCRIPT_OUTCOME = 'This runtime incarnation does not own or continue the prior background execution, which has no terminal receipt here. Its final outcome is unknown; recorded completed effects remain valid. No continuation was resumed or replayed.'
export function codeModeRecoveryReceipt(cell: CodeModeEnvelope, summary: unknown): CodeModeEnvelope {
  return cell.status === 'failed' && summary === 'Background Script outcome unknown' && cell.error === UNKNOWN_SCRIPT_OUTCOME
    ? { ...cell, [recoveryView]: { ...cell, status: 'unknown' } } : cell
}

function validInputOmission(value: unknown): value is { bytes: number } {
  return object(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'bytes') &&
    Number.isSafeInteger(value.bytes) && Number(value.bytes) >= 0
}

// Older host receipts report a failed delivery on an otherwise completed Bash call.
function restoreSavedOutput(call: CodeModeCall): CodeModeCall {
  if (call.name !== 'Bash' || call.status !== 'completed' || call.savedOutput || !call.error) return call
  const match = /^sh could not deliver complete stdout\. Narrow the command output or use Read if Bash retained it\.\nOutput too large \([^)]+\)\. Full output saved to: ([^\r\n]+)$/.exec(call.error)
  const path = match?.[1]
  if (!path || !/[\\/]tool-results[\\/]/.test(path)) return call
  const { error: _error, ...rest } = call
  return { ...rest, savedOutput: { path }, result: { ...(object(call.result) ? call.result : {}), isError: false } }
}
/** Only the host audit envelope is accepted, never JSON parsed from selected output. */
export function parseCodeMode(value: unknown): CodeModeEnvelope | null {
  if (!object(value) || value.kind !== 'code-mode' || typeof value.cellId !== 'string' || !value.cellId ||
    typeof value.generation !== 'string' || !value.generation || typeof value.description !== 'string' ||
    typeof value.code !== 'string' || typeof value.output !== 'string' || typeof value.status !== 'string' || !statuses.has(value.status) ||
    (value.taskId !== undefined && (typeof value.taskId !== 'string' || !value.taskId)) ||
    !line(value.line) || (value.error !== undefined && typeof value.error !== 'string') ||
    !Array.isArray(value.calls) || !Array.isArray(value.changedFiles)) return null
  if (!value.calls.every(call => object(call) && typeof call.toolUseId === 'string' && !!call.toolUseId &&
    typeof call.name === 'string' && 'input' in call && typeof call.status === 'string' && callStatuses.has(call.status) && line(call.line) &&
    (call.error === undefined || typeof call.error === 'string') &&
    (call.started === undefined || typeof call.started === 'boolean') &&
    (call.outcomeUnknown === undefined || call.outcomeUnknown === true) &&
    (call.savedOutput === undefined || (call.name === 'Bash' && object(call.savedOutput) &&
      typeof call.savedOutput.path === 'string' && !!call.savedOutput.path &&
      count(call.savedOutput.bytes))) &&
    (call.inputOmission === undefined || validInputOmission(call.inputOmission)))) return null
  if (!value.changedFiles.every(file => object(file) && typeof file.path === 'string' && count(file.additions) && count(file.deletions))) return null
  if (new Set(value.calls.map(call => call.toolUseId)).size !== value.calls.length) return null
  const cell = value as CodeModeEnvelope
  const calls = cell.calls.map(restoreSavedOutput)
  return calls.some((call, index) => call !== cell.calls[index]) ? { ...cell, calls } : cell
}
export function codeModeInput(call: CodeModeCall): Record<string, unknown> {
  return object(call.input) ? call.input : {}
}
export function codeModeInputWasOmitted(call: CodeModeCall): boolean {
  // Arguments are guest data; only the separate host field is omission control.
  return validInputOmission(call.inputOmission)
}
const digestCache = new WeakMap<CodeModeEnvelope, string | null>()
export function codeModeCallCompleted(call: CodeModeCall): boolean {
  return (call.status === 'completed' || call.status === 'success') && !call.error && !call.outcomeUnknown &&
    !(object(call.result) && call.result.isError === true)
}
export function bashResultHasExit(content?: string): boolean {
  return /^Exit code \d+(?:\r?\n|$)/.test(content ?? '')
}
export function codeModeCallExecuted(call: CodeModeCall, pairedError?: string): boolean {
  if (call.status === 'blocked' || call.status === 'skipped') return false
  const result = object(call.result) ? call.result : undefined
  if (result?.permission === 'denied' || result?.permission === 'skipped') return false
  if (call.started !== undefined) return call.started
  if (call.status === 'completed' || call.status === 'success') return true
  // Legacy Bash receipts can prove a real exit through their paired tool
  // result. Validation and permission errors have no shell exit record.
  return call.name === 'Bash' && call.status === 'failed' && !call.outcomeUnknown &&
    (Number.isInteger(result?.exitCode) || bashResultHasExit(
      pairedError ?? (result?.isError === true && typeof result.content === 'string' ? result.content : ''),
    ))
}
export function codeModeStepDigest(calls: readonly CodeModeCall[]): string | null {
  if (calls.length === 0) return null
  if (calls.every(call => call.name === 'Read')) {
    const files = new Set(calls.filter(codeModeCallCompleted).map(call => codeModeInput(call).file_path ?? codeModeInput(call).path).filter(path => typeof path === 'string'))
    return files.size ? `${files.size} ${files.size === 1 ? 'file' : 'files'} read` : null
  }
  if (calls.every(call => call.name === 'Bash' && /^\s*(?:test\s+-[efdrw]\s|\[\s+-[efdrw]\s)/.test(String(codeModeInput(call).command ?? '')))) {
    const completed = calls.filter(codeModeCallCompleted).length
    return completed ? `${completed} ${completed === 1 ? 'check' : 'checks'}` : null
  }
  if (calls.length === 1 && calls[0]!.name === 'Glob' && object(calls[0]!.result)) {
    const call = calls[0]!
    const receipt = call.result as Record<string, unknown>
    // CodeModeDispatch retains effective built-in structured data explicitly.
    // Missing/incomplete data and selected text cannot supply a file count.
    if (!codeModeCallCompleted(call) || receipt.isError !== false || receipt.dataComplete !== true || !object(receipt.data)) return null
    const files = receipt.data.numFiles
    if (Number.isSafeInteger(files) && Number(files) >= 0) return `${files} ${files === 1 ? 'file' : 'files'}`
  }
  return null
}
export function codeModeDigest(cell: CodeModeEnvelope): string | null {
  const cached = digestCache.get(cell)
  if (cached !== undefined) return cached
  let errors = 0, blocked = 0, stopped = 0, unknown = 0, skipped = 0, callCount = 0
  for (const call of cell.calls) {
    if (call.outcomeUnknown) unknown++
    else if (call.status === 'skipped') skipped++
    else if (call.status === 'blocked') blocked++
    else if (call.status === 'cancelled') stopped++
    else if (call.error || call.status === 'failed' || call.status === 'error') errors++
    else if (codeModeCallCompleted(call) || (cell.status === 'running' && call.status === 'running')) callCount++
  }
  const reads = cell.calls.filter(call => ['Read', 'read_file'].includes(call.name) && codeModeCallCompleted(call))
  const files = new Set(reads.map(call => codeModeInput(call).file_path ?? codeModeInput(call).path).filter(path => typeof path === 'string'))
  const activity = cell.changedFiles.length ? `${cell.changedFiles.length} ${cell.changedFiles.length === 1 ? 'file' : 'files'} changed`
    : files.size ? `${files.size} ${files.size === 1 ? 'file' : 'files'} read`
    : codeModeStepDigest(cell.calls) ?? (callCount ? `${callCount} ${callCount === 1 ? 'call' : 'calls'}` : null)
  const parts = activity ? [activity] : []
  if (errors) parts.push(`${errors} ${errors === 1 ? 'error' : 'errors'}`)
  if (blocked) parts.push(`${blocked} blocked`)
  if (stopped) parts.push(`${stopped} stopped`)
  if (skipped) parts.push(`${skipped} skipped`)
  if (unknown) parts.push(`${unknown} with unknown outcome`)
  const result = parts.join(' · ') || null
  digestCache.set(cell, result)
  return result
}
