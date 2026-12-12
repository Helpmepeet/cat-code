import type { Message, UserMessage } from '../../types/message.js'
import type { ToolUseContext } from '../../Tool.js'
import { createUserMessage } from '../../utils/messages.js'
import { toTaskNotificationOrigin } from '../../utils/taskNotification.js'
import { collectScriptEffects, collectScriptOutcomes, UNKNOWN_SCRIPT_OUTCOME as UNKNOWN_OUTCOME } from './codeModeRecoveryEvidence.js'
import type { CodeModeResult } from './codeModeHost.js'
import { formatCodeModeReceipt } from './codeModeReceipt.js'

function unknownOutcomeOrigin(result: CodeModeResult) {
  return toTaskNotificationOrigin({
    summary: 'Background Script outcome unknown',
    status: 'failed',
    taskType: 'code_mode',
    taskId: result.taskId,
    toolUseId: result.cellId,
  })
}

/** Reconstructs outcome evidence, never interpreter state or executable continuations. */
export function restoreCodeModeHistory(
  messages: Message[],
  tasks: ReturnType<ToolUseContext['getAppState']>['tasks'],
  { includeRuntimeReset = true }: { includeRuntimeReset?: boolean } = {},
): Message[] {
  const latest = collectScriptOutcomes(messages)
  if (!latest.length) return messages
  const converted = new Map<Message, UserMessage>()
  const confirmed = new Set<string>()
  const receiptKey = (source: string, data: Partial<CodeModeResult>) =>
    JSON.stringify([source, data.cellId, data.generation, data.taskId])
  const additions: Message[] = []
  for (const outcome of latest) {
    const { result, source, message, pending } = outcome
    // Recover the provenance of older terminal notifications.
    if (message && result.taskId && result.status === 'failed' && result.error === UNKNOWN_OUTCOME &&
        message.isMeta && message.origin === undefined && message.message.content === result.output) {
      converted.set(message, { ...message, origin: unknownOutcomeOrigin(result) })
    }
    if (result.status !== 'running' && result.taskId && result.error !== UNKNOWN_OUTCOME) {
      confirmed.add(receiptKey(source, result))
    }
    if (result.status !== 'running') continue
    const live = Object.values(tasks).some(task => task && typeof task === 'object' &&
      'type' in task && task.type === 'code_mode' &&
      'cellId' in task && task.cellId === result.cellId &&
      'generation' in task && task.generation === result.generation &&
      (!result.taskId || ('id' in task && task.id === result.taskId)) &&
      'delivery' in task && task.delivery !== 'delivered')
    if (live) continue
    const { calls: auditCalls, changedFiles } = collectScriptEffects(outcome, messages)
    const restored: CodeModeResult = {
      ...result, status: 'failed', error: UNKNOWN_OUTCOME,
      output: '',
      calls: [...auditCalls.values()].map(call => call.status === 'running' ? { ...call, status: 'failed', outcomeUnknown: true, error: 'Outcome unknown in this runtime incarnation; effects may have occurred' } : call),
      changedFiles: [...changedFiles.values()],
    }
    const notices = [UNKNOWN_OUTCOME]
    if (pending?.omitted) notices.push(`${pending.omitted} earlier audit details were omitted at compaction.`)
    const { receipt } = formatCodeModeReceipt(restored, '', true, new Map(), new Map(), [], notices)
    restored.output = receipt
    restored.receipt = receipt
    additions.push({ ...createUserMessage({
      content: restored.output, isMeta: true, toolUseResult: restored,
      ...(restored.taskId ? { origin: unknownOutcomeOrigin(restored) } : {}),
      sourceToolAssistantUUID: source as `${string}-${string}-${string}-${string}-${string}`,
    }), codeModeReceipt: { cellId: result.cellId, text: receipt } })
  }
  if (includeRuntimeReset) additions.push(createUserMessage({
    content: '[Code Mode] A new runtime incarnation has empty interpreter variables and functions. Prior scripts were not replayed, and no prior background continuation was resumed. Retained audit and file-change receipts are historical evidence, not live interpreter state.',
    isMeta: true,
  }))
  if (!converted.size && !confirmed.size && !additions.length) return messages
  const retained = messages.flatMap(message => {
    if (message.type === 'user' && !message.isVirtual && message.sourceToolAssistantUUID) {
      const data = message.toolUseResult as Partial<CodeModeResult> | undefined
      if (data?.kind === 'code-mode' && data.error === UNKNOWN_OUTCOME &&
          confirmed.has(receiptKey(message.sourceToolAssistantUUID, data))) return []
    }
    return [converted.get(message) ?? message]
  })
  if (!additions.length && !converted.size && retained.length === messages.length) return messages
  return [...retained, ...additions]
}
