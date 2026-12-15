import type { AssistantMessage, Message } from '../../types/message.js'

export const COMPACT_OUTPUT_CUTOFF_ATTEMPT_LIMIT = 3

export function hasCompactToolUse(messages: Message[]): boolean {
  return messages.some(
    message => message.type === 'assistant' && message.message.content.some(
      block => block.type === 'tool_use' || block.type === 'server_tool_use' ||
        block.type === 'mcp_tool_use',
    ),
  )
}

export const COMPACT_OUTPUT_CONTINUATION_PROMPT =
  'Output token limit hit. Continue the summary from the exact point of the cutoff. Do not repeat text or start over. Finish the summary and close its outer tag if open. Return only the remaining summary text.'

export function getCompactLimitStopReason(message: AssistantMessage | undefined) {
  const reason = message?.message.stop_reason
  return reason === 'max_tokens' || reason === 'model_context_window_exceeded'
    ? reason
    : undefined
}
