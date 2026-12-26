import type { ResumeCheckpoint, WorkspaceHandoffExecutionOutcome } from '../../app/shared/workspaceHandoff.js'
import type { Message } from '../types/message.js'
type HandoffCaller = { agentId?: unknown; turnHandoff?: TurnHandoff }

export type HandoffRequest = { operationId: string; toolUseId: string }
export type HandoffBoundary = { tip_uuid: string; tool_use_id: string }
export type HandoffTerminalOutcome = 'failed' | 'cancelled' | 'uncertain' | 'continuation_failed'
export const PROJECT_JUMP_ACCEPTED_MESSAGE = 'Project jump accepted. The conversation is moving.'

export function isAcceptedWorkspaceJumpResult(messages: readonly Message[], index: number): boolean {
  const result = messages[index]
  if (result?.type !== 'user' || !Array.isArray(result.message.content)) return false
  const block = result.message.content[0]
  if (block?.type !== 'tool_result' || block.is_error ||
      (block.content !== PROJECT_JUMP_ACCEPTED_MESSAGE &&
        block.content !== 'Workspace jump accepted. Work will continue after the conversation moves.')) return false

  for (let i = index - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.type !== 'assistant') continue
    for (const use of message.message.content) {
      if (use.type === 'tool_use' && use.id === block.tool_use_id) {
        return use.name === 'JumpToProject' || use.name === 'JumpWorkspace'
      }
    }
  }
  return false
}

/** Shared by every executor/provider attempt in one main conversational turn. */
export class TurnHandoff {
  private request: HandoffRequest | null = null
  private pending: HandoffRequest | null = null
  private invalid = false

  reserve(context: HandoffCaller, request: HandoffRequest): void {
    if (context.agentId || context.turnHandoff !== this || this.invalid || this.pending || this.request || !request.operationId || !request.toolUseId) {
      throw new Error('Handoff cannot be reserved')
    }
    this.pending = { ...request }
  }

  release(operationId: string): void {
    if (this.request) throw new Error('Accepted handoff cannot be released within its turn')
    if (this.pending?.operationId === operationId) this.pending = null
  }

  accept(context: HandoffCaller, request: HandoffRequest): void {
    if (context.agentId || context.turnHandoff !== this) {
      throw new Error('Only the main conversational turn can hand off')
    }
    if (this.invalid || this.request || !request.operationId || !request.toolUseId ||
      (this.pending && (this.pending.operationId !== request.operationId || this.pending.toolUseId !== request.toolUseId))) {
      throw new Error('Handoff cannot be accepted')
    }
    this.request = { ...request }
  }

  get accepted(): HandoffRequest | null { return this.request }
  get requested(): HandoffRequest | null { return this.request ?? this.pending }
  get isValid(): boolean { return !this.invalid }
  invalidate(): void { this.invalid = true }
}

export function getAcceptedHandoff(context: HandoffCaller): HandoffRequest | null {
  return context.agentId ? null : context.turnHandoff?.accepted ?? null
}

export function isHandoffExecutionFenced(context: HandoffCaller): boolean {
  return !context.agentId && Boolean(context.turnHandoff?.accepted ||
    (context.turnHandoff?.requested && !context.turnHandoff.isValid))
}

export function handoffContinuationPrompt(): string {
  return 'The conversation has moved to the selected project. Its instructions are now loaded.'
}

export function handoffTerminalPrompt(outcome: HandoffTerminalOutcome): string {
  if (outcome === 'continuation_failed') return 'The workspace changed successfully, but the continuation failed. Some actions may have completed. Wait for the user to review existing progress and provide the next instruction.'
  if (outcome === 'uncertain') return 'The workspace changed, but continuation completion could not be confirmed. Some work may have started. Wait for the user to reconcile the conversation before continuing.'
  return outcome === 'cancelled'
    ? 'Work was stopped. Some actions may have completed. Wait for the user to review existing progress and provide the next instruction.'
    : 'The accepted workspace jump could not finish safely. Work did not continue. Wait for the user to reconcile the conversation before continuing.'
}

export function handoffOutcomeText(outcome: HandoffTerminalOutcome): string {
  if (outcome === 'continuation_failed') return 'The workspace changed successfully, but the work that followed failed. Send a message to review progress and continue.'
  if (outcome === 'uncertain') return 'The workspace changed, but completion could not be confirmed. Some work may have started. Send a message to review what happened.'
  if (outcome === 'cancelled') return 'Work was stopped. Review existing progress before continuing.'
  return 'The workspace change could not finish. Work did not continue. Send a message when you are ready to continue.'
}

// Saved warnings are recovery evidence. Recognize old copy without rewriting it.
export function isHandoffOutcomeText(value: unknown, outcome: HandoffTerminalOutcome): boolean {
  return value === handoffOutcomeText(outcome) || (outcome === 'cancelled' &&
    value === 'The workspace change or continuation was stopped. Review existing progress before continuing.')
}

export function isHandoffTerminalPrompt(value: unknown, outcome: HandoffTerminalOutcome): boolean {
  return value === handoffTerminalPrompt(outcome) || (outcome === 'cancelled' &&
    value === 'The workspace change or continuation was stopped. Some work may have started. Wait for the user to review existing progress and provide the next instruction.')
}

export function readHandoffOutcomeData(value: unknown): { operationId: string; outcome: HandoffTerminalOutcome } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const data = value as Record<string, unknown>
  if (Object.keys(data).sort().join(',') !== 'operationId,outcome' ||
    typeof data.operationId !== 'string' || !data.operationId || data.operationId.length > 128 ||
    typeof data.outcome !== 'string' || !['failed', 'cancelled', 'uncertain', 'continuation_failed'].includes(data.outcome)) return null
  return { operationId: data.operationId, outcome: data.outcome as HandoffTerminalOutcome }
}

export type HandoffTurnLifecycleOptions = {
  onHandoffInputCommitted?: (checkpoint: ResumeCheckpoint) => Promise<void>
  onExecutionClosed?: (outcome: WorkspaceHandoffExecutionOutcome) => void
  onProviderInterruptible?: (interruptible: boolean) => void
  handoffReconciliationContext?: { operationId: string; noticeUuid: string; contextUuid: string }
}

export function handoffReconciliationPrompt(): string {
  return "The user's message satisfies the workspace warning's wait condition. Review existing progress and follow this user's instruction."
}
