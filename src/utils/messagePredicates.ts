import type { Message, UserMessage } from '../types/message.js'

// tool_result messages share type:'user' with human turns; the discriminant
// is the optional toolUseResult field. Four PRs (#23977, #24016, #24022,
// #24025) independently fixed miscounts from checking type==='user' alone.
export function isHumanTurn(m: Message): m is UserMessage {
  return m.type === 'user' && !m.isMeta && !m.isCompactCommand && m.toolUseResult === undefined
}

// Virtual children stay in history for display and recovery. They take no
// space in the provider request and never start a new model round.
export function isVirtualConversationMessage(message: {
  type: string
  isVirtual?: boolean
  codeMode?: unknown
  isCompactCommand?: boolean
}): boolean {
  return (message.type === 'assistant' || message.type === 'user') &&
    Boolean(message.isVirtual || message.codeMode || message.isCompactCommand)
}
