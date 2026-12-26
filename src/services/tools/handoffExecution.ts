import type { UUID } from 'crypto'
import { WORKSPACE_HANDOFF_SKIPPED_CONTENT, WORKSPACE_HANDOFF_SKIPPED_RESULT } from '../../app-runtime/handoff.js'
import type { AssistantMessage, UserMessage } from '../../types/message.js'
import { createUserMessage } from '../../utils/messages.js'

export function createHandoffSkippedResult(toolUseId: string, assistant: AssistantMessage): UserMessage {
  return createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true,
      content: WORKSPACE_HANDOFF_SKIPPED_CONTENT }],
    toolUseResult: WORKSPACE_HANDOFF_SKIPPED_RESULT,
    sourceToolAssistantUUID: assistant.uuid as UUID,
  })
}
