import { PROJECT_JUMP_ACCEPTED_MESSAGE, WORKSPACE_HANDOFF_SCRIPT_RESET, WORKSPACE_HANDOFF_SKIPPED_CONTENT, WORKSPACE_HANDOFF_SKIPPED_RESULT } from '../app-runtime/handoff.js'
import type { Message } from '../types/message.js'
import type { Attachment } from './attachments.js'

export const INTERRUPTED_TURN_CONTINUATION = 'Continue from where you left off.'

function isMetaText(message: Message | undefined, text: string): boolean {
  if (message?.type !== 'user' || !message.isMeta) return false
  const content = message.message.content
  return typeof content === 'string' ? content === text
    : content.length === 1 && content[0]?.type === 'text' && content[0].text === text
}

export function isWorkspaceJumpRecoveryContinuation(message: Message | undefined): boolean {
  return isMetaText(message, INTERRUPTED_TURN_CONTINUATION)
}

function isHandoffBookkeeping(message: Message, hooks: Set<string>): boolean {
  if (message.type === 'system' || message.type === 'progress' || isMetaText(message, WORKSPACE_HANDOFF_SCRIPT_RESET)) return true
  if (message.type !== 'attachment') return false
  const hook = message.attachment as Attachment | undefined
  if (hook?.type !== 'hook_success' && hook?.type !== 'hook_additional_context' &&
      hook?.type !== 'hook_non_blocking_error' && hook?.type !== 'hook_permission_decision') return false
  if ((hook.hookEvent !== 'PreToolUse' && hook.hookEvent !== 'PostToolUse') || !hook.toolUseID) return false
  hooks.add(hook.toolUseID)
  return true
}

function toolResult(message: Message | undefined) {
  if (message?.type !== 'user' || !Array.isArray(message.message.content)) return undefined
  const block = message.message.content[0]
  return block?.type === 'tool_result' ? block : undefined
}

/** Recognize a jump and its trailing skipped results, all from the same provider reply. */
export function isAcceptedWorkspaceJumpExchange(messages: readonly Message[], index: number): boolean {
  const skipped = new Set<string>()
  const hooks = new Set<string>()
  let jumpId: string | undefined
  let i = index
  for (; i >= 0; i--) {
    const message = messages[i]!
    if (isHandoffBookkeeping(message, hooks)) continue
    const block = toolResult(message)
    if (!block || message.type !== 'user') return false
    if (!block.is_error && (block.content === PROJECT_JUMP_ACCEPTED_MESSAGE ||
        block.content === 'Workspace jump accepted. Work will continue after the conversation moves.')) {
      jumpId = block.tool_use_id
      break
    }
    if (!block.is_error || block.content !== WORKSPACE_HANDOFF_SKIPPED_CONTENT ||
        message.toolUseResult !== WORKSPACE_HANDOFF_SKIPPED_RESULT) return false
    skipped.add(block.tool_use_id)
  }
  if (!jumpId || skipped.has(jumpId)) return false
  let replyId: string | undefined
  for (i--; i >= 0; i--) {
    const message = messages[i]!
    if (isHandoffBookkeeping(message, hooks)) continue
    // An earlier tool in the same response may already have published a result.
    if (replyId === undefined && toolResult(message)) continue
    if (message.type !== 'assistant' || (replyId !== undefined && replyId !== message.message.id)) return false
    replyId = message.message.id
    for (const use of message.message.content) {
      if (use.type !== 'tool_use') continue
      hooks.delete(use.id)
      if (use.id === jumpId) {
        if (use.name !== 'JumpToProject' && use.name !== 'JumpWorkspace') return false
        jumpId = undefined
      } else {
        skipped.delete(use.id)
      }
    }
    if (!jumpId && skipped.size === 0 && hooks.size === 0) return true
  }
  return false
}
