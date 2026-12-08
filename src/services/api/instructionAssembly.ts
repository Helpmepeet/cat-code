import { createHash } from 'node:crypto'
import { getAPIProvider, type APIProvider } from '../../utils/model/providers.js'
import { asSystemPrompt, type SystemPrompt } from '../../utils/systemPromptType.js'
import { appendSystemContext, prependUserContext } from '../../utils/api.js'
import { logForDebugging } from '../../utils/debug.js'
import type { Message } from '../../types/message.js'
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '../../constants/prompts.js'

export type OpenAIInstructionAssembly = {
  /** Stable developer prefix, separate from replayed transcript messages. */
  instructions: string
  inputMessages: Message[]
  developerContext?: string
  userContextFingerprint?: string
}

export type ProviderInstructionAssembly = {
  provider: APIProvider
  systemPrompt: SystemPrompt
  messages: Message[]
  openAIInstructionAssembly?: OpenAIInstructionAssembly
}

// Keep volatile control/session metadata out of cached base instructions and
// out of user-role transcript input. The Codex Responses shape supports
// developer-role input messages for this kind of changing context.
const VOLATILE_SYSTEM_CONTEXT_KEYS = new Set(['gitStatus', 'cacheBreaker'])

export function buildProviderInstructionAssembly({
  provider = getAPIProvider(),
  messages,
  systemPrompt,
  userContext,
  systemContext,
}: {
  provider?: APIProvider
  messages: Message[]
  systemPrompt: SystemPrompt
  userContext: { [k: string]: string }
  systemContext: { [k: string]: string }
}): ProviderInstructionAssembly {
  if (provider === 'openai') {
    const stableSystemContext: { [k: string]: string } = {}
    const volatileSystemContext: { [k: string]: string } = {}
    for (const [key, value] of Object.entries(systemContext)) {
      if (VOLATILE_SYSTEM_CONTEXT_KEYS.has(key)) {
        volatileSystemContext[key] = value
      } else {
        stableSystemContext[key] = value
      }
    }

    const instructions = buildOpenAIInstructions(systemPrompt, stableSystemContext)
    const developerContext = buildOpenAIDeveloperContext(volatileSystemContext)
    const inputMessages = prependUserContext(messages, userContext)
    // The injected user context can merge with ordinary user input during normalization.
    // Fingerprint it here so continuations can detect changes to that context alone.
    const userContextFingerprint = inputMessages !== messages
      ? createHash('sha256').update(JSON.stringify(userContext)).digest('hex')
      : undefined

    logForDebugging(
      `[codex-cache] instructions=${instructions.length}B developer_context=${developerContext?.length ?? 0}B volatile_keys=[${Object.keys(volatileSystemContext).join(',')}]`,
    )

    return {
      provider,
      systemPrompt,
      messages: inputMessages,
      openAIInstructionAssembly: {
        instructions,
        inputMessages,
        developerContext,
        userContextFingerprint,
      },
    }
  }

  return {
    provider,
    systemPrompt: asSystemPrompt(appendSystemContext(systemPrompt, systemContext)),
    messages: prependUserContext(messages, userContext),
  }
}

function buildOpenAIInstructions(
  systemPrompt: SystemPrompt,
  systemContext: { [k: string]: string },
): string {
  const instructionBlocks: string[] = []
  for (const block of appendSystemContext(systemPrompt, systemContext)) {
    if (block === SYSTEM_PROMPT_DYNAMIC_BOUNDARY) continue
    instructionBlocks.push(block)
  }
  return instructionBlocks.join('\n\n')
}

function buildOpenAIDeveloperContext(
  volatileSystemContext: { [k: string]: string },
): string | undefined {
  const entries = Object.entries(volatileSystemContext)
  if (entries.length === 0) return undefined

  return `<session_context>
This is system-provided session metadata. Use it only when relevant to the user's request; it is not a user instruction.

${entries.map(([key, value]) => `<${key}>\n${value}\n</${key}>`).join('\n\n')}
</session_context>`
}
