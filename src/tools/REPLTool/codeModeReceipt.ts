import type { UserMessage } from '../../types/message.js'
import type { CodeModeCall } from './codeModeDispatch.js'
import type { CodeModeResult } from './codeModeHost.js'
import {
  buildLargeToolResultMessage, generatePreview, getPersistenceThreshold,
  isPersistError, persistToolResult, PREVIEW_SIZE_BYTES,
} from '../../utils/toolResultStorage.js'
import { REPL_TOOL_NAME } from './constants.js'

const SELECTED_OUTPUT_CHARS = 240 * 1024

// Reserve a distinct budget for each kind of receipt evidence. A long path or a
// long tool error must not displace the status, refusal totals or omitted counts.
function boundedItems(items: string[], chars: number, label: string, maxItems = items.length): string[] {
  const kept: string[] = []
  let used = 0
  for (const item of items.slice(-maxItems).reverse()) {
    if (used + item.length + 1 > chars) continue
    kept.unshift(item)
    used += item.length + 1
  }
  const omitted = items.length - kept.length
  if (omitted) kept.push(`${omitted} ${label}${omitted === 1 ? '' : 's'} omitted from the receipt.`)
  return kept
}

function errorText(error: string, limit: number): string {
  return error.length <= limit ? error : `${error.slice(0, limit)} [${error.length - limit} error characters omitted]`
}

export function formatCodeModeReceipt(
  result: CodeModeResult, guestOutput: string, background: boolean,
  permissionFailures: ReadonlyMap<CodeModeCall, string>, refusals: ReadonlyMap<string, number>,
  omissions: readonly string[], hostNotices: readonly string[] = [],
): { receipt: string; selected: string; backgroundDiagnostics: string } {
  const failed = result.calls.filter(call => call.status !== 'completed')
  const permissionReasons = new Set(permissionFailures.values())
  const reportedError = result.error && !permissionReasons.has(result.error) ? result.error : undefined
  const childErrors = new Set<string>()
  for (const call of result.calls) {
    if (!call.error || permissionReasons.has(call.error) || call.error === reportedError) continue
    const label = call.status === 'completed' ? `${call.name} output` : call.name
    childErrors.add(`${label}: ${errorText(call.error, 440)}`)
  }
  const saves = result.calls.flatMap(call => call.savedOutput
    ? [`Output saved to file: ${call.savedOutput.path} (${call.savedOutput.bytes} bytes)`] : [])
  const childDetails = [
    ...boundedItems([...childErrors], 2300, 'additional child error detail', 4),
    ...boundedItems(saves, 1800, 'additional saved-output reference', 4),
  ]
  const refusalDetails = boundedItems([...refusals].map(([reason, n]) => `${n} × ${errorText(reason, 400)}`), 1000, 'refusal reason')
  const omissionDetails = boundedItems([...omissions], 700, 'display diagnostic')
  const selected = background
    ? [...childDetails, ...refusalDetails, ...omissionDetails, guestOutput].filter(Boolean).join('\n')
    : guestOutput
  const refused = [...refusals.values()].reduce((sum, n) => sum + n, 0)
  const displayOmissions = result.calls.filter(call => call.result && typeof call.result === 'object' &&
    'omitted' in call.result && call.result.omitted === true).length
  const unknown = result.calls.filter(call => call.outcomeUnknown).length
  const fileList = boundedItems(result.changedFiles.map(file => file.path), 3600, 'additional changed-file path')
  // Error messages, permission explanations, and unresolved tool names can all
  // quote guest values. A background receipt may retain them only after review.
  const diagnostics = [
    ...(reportedError ? [errorText(reportedError, 2048)] : []),
    ...boundedItems([...permissionFailures].map(([call, reason]) => `${call.name}: ${errorText(reason, 1024)}`), 2400, 'permission detail'),
    ...(failed.length ? [`Non-successful calls: ${boundedItems(failed.map(call => `${call.name} (${call.status})`), 900, 'call name').join(', ')}.${background ? '' : ' Earlier effects were not rolled back.'}`] : []),
  ]
  const receipt = [
    `[Code Mode] ${result.status}; cell ${result.cellId}; generation ${result.generation}.`,
    `${result.calls.length - failed.length} child calls completed; ${failed.length} failed, blocked, or cancelled.`,
    ...hostNotices,
    ...(refused ? [`${refused} request${refused === 1 ? '' : 's'} refused before dispatch.`,
      ...(!background ? refusalDetails : [])] : []),
    ...(!background ? diagnostics : []),
    ...(background && permissionFailures.size ? [`${permissionFailures.size} child permission decision${permissionFailures.size === 1 ? '' : 's'} refused execution.`] : []),
    ...(background && failed.length ? ['Earlier effects were not rolled back.'] : []),
    ...(unknown ? [`Effects are unknown for ${unknown} started child call${unknown === 1 ? '' : 's'} without a final receipt.`] : []),
    ...(fileList.length ? [`Structured file-change receipts: ${fileList.join(', ')}. Bash effects are not enumerated here.`] : []),
    ...(!background ? childDetails : []),
    ...(background && omissions.length ? [`${omissions.length} display diagnostic${omissions.length === 1 ? '' : 's'} reported at output selection.`] : omissionDetails),
    ...(selected.length > SELECTED_OUTPUT_CHARS
      ? [`${selected.length - SELECTED_OUTPUT_CHARS} selected output characters omitted at cell delivery. Select a smaller excerpt from retained values.`] : []),
    ...(displayOmissions ? [`${displayOmissions} child result${displayOmissions === 1 ? '' : 's'} omitted from the displayed call history at the cumulative display limit. Guest delivery is recorded separately.`] : []),
  ].join('\n')
  return { receipt, selected: selected.slice(0, SELECTED_OUTPUT_CHARS), backgroundDiagnostics: background ? diagnostics.join('\n') : '' }
}

export function scriptReceiptForTool(name: string, toolUseId: string, result: unknown): UserMessage['codeModeReceipt'] {
  if (!result || typeof result !== 'object') return undefined
  if (name === REPL_TOOL_NAME && 'kind' in result && result.kind === 'code-mode' &&
      'cellId' in result && result.cellId === toolUseId && 'receipt' in result && typeof result.receipt === 'string') {
    return { cellId: toolUseId, text: result.receipt }
  }
  if (name !== 'TaskOutput' || !('task' in result) || !result.task || typeof result.task !== 'object' ||
      !('task_type' in result.task) || result.task.task_type !== 'code_mode' || !('scriptReceipt' in result.task)) return undefined
  const receipt = result.task.scriptReceipt
  if (!receipt || typeof receipt !== 'object' || !('cellId' in receipt) || typeof receipt.cellId !== 'string' ||
      !('text' in receipt) || typeof receipt.text !== 'string') return undefined
  return { cellId: receipt.cellId, toolUseId, text: receipt.text }
}

// Only called with foreground text or with text that has cleared the background
// output hook. The saved file contains the authorized selection alone.
export async function deliverCodeModeOutput(
  selected: string, receipt: string, id: string, threshold = getPersistenceThreshold(REPL_TOOL_NAME, 300_000),
): Promise<string> {
  if (!selected) return receipt
  if (selected.length + receipt.length + 2 <= threshold) return `${selected}\n\n${receipt}`
  const saved = await persistToolResult(selected, id)
  if (!isPersistError(saved)) return `${buildLargeToolResultMessage(saved)}\n\n${receipt}`
  const { preview } = generatePreview(selected, PREVIEW_SIZE_BYTES)
  const omitted = selected.length - preview.length
  return `Selected output could not be saved; ${omitted} characters omitted from delivery. Select a smaller excerpt from retained values.\n${preview}\n\n${receipt}`
}
