import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { findToolByName, type ToolUseContext } from '../../Tool.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import { all } from '../../utils/generators.js'
import { createPtcloveToolStatusTracker } from './ptcloveToolStatus.js'
import { CompletedToolContext } from './completedToolContext.js'
import { createHookStoppedToolResult, isHookStopResult, type MessageUpdateLazy, runToolUse } from './toolExecution.js'

export function getMaxToolUseConcurrency(): number {
  return (
    parseInt(process.env.CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY || '', 10) || 10
  )
}

export type MessageUpdate = {
  message?: Message
  newContext: ToolUseContext
}

export async function* runTools(
  toolUseMessages: ToolUseBlock[],
  assistantMessages: AssistantMessage[],
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
  completed = new CompletedToolContext(canUseTool),
): AsyncGenerator<MessageUpdate, void> {
  let currentContext = toolUseContext
  let hookStopped = false
  for (const { isConcurrencySafe, blocks } of partitionToolCalls(
    toolUseMessages,
    currentContext,
  )) {
    if (hookStopped) {
      for (const block of blocks) {
        const assistant = assistantMessages.find(message => message.message.content.some(item =>
          item.type === 'tool_use' && item.id === block.id))!
        yield { message: createHookStoppedToolResult(block.id, assistant), newContext: currentContext }
      }
      continue
    }
    if (isConcurrencySafe) {
      const queuedContextModifiers: Record<
        string,
        ((context: ToolUseContext) => ToolUseContext)[]
      > = {}
      // Run read-only batch concurrently
      for await (const update of runToolsConcurrently(
        blocks,
        assistantMessages,
        completed,
        currentContext,
        () => hookStopped,
      )) {
        if (isHookStopResult(update.message)) hookStopped = true
        if (update.contextModifier) {
          const { toolUseID, modifyContext } = update.contextModifier
          if (!queuedContextModifiers[toolUseID]) {
            queuedContextModifiers[toolUseID] = []
          }
          queuedContextModifiers[toolUseID].push(modifyContext)
        }
        yield {
          message: update.message,
          newContext: currentContext,
        }
      }
      for (const block of blocks) {
        const modifiers = queuedContextModifiers[block.id]
        if (!modifiers) {
          continue
        }
        for (const modifier of modifiers) {
          currentContext = modifier(currentContext)
        }
      }
      yield { newContext: currentContext }
    } else {
      // Run non-read-only batch serially
      for await (const update of runToolsSerially(
        blocks,
        assistantMessages,
        completed,
        currentContext,
      )) {
        if (update.message && isHookStopResult(update.message)) hookStopped = true
        if (update.newContext) {
          currentContext = update.newContext
        }
        yield {
          message: update.message,
          newContext: currentContext,
        }
      }
    }
  }
}

type Batch = { isConcurrencySafe: boolean; blocks: ToolUseBlock[] }

/**
 * Partition tool calls into batches where each batch is either:
 * 1. A single non-read-only tool, or
 * 2. Multiple consecutive read-only tools
 */
function partitionToolCalls(
  toolUseMessages: ToolUseBlock[],
  toolUseContext: ToolUseContext,
): Batch[] {
  return toolUseMessages.reduce((acc: Batch[], toolUse) => {
    const tool = findToolByName(toolUseContext.options.tools, toolUse.name)
    const parsedInput = tool?.inputSchema.safeParse(toolUse.input)
    const isConcurrencySafe = parsedInput?.success
      ? (() => {
          try {
            return Boolean(tool?.isConcurrencySafe(parsedInput.data))
          } catch {
            // If isConcurrencySafe throws (e.g., due to shell-quote parse failure),
            // treat as not concurrency-safe to be conservative
            return false
          }
        })()
      : false
    if (isConcurrencySafe && acc[acc.length - 1]?.isConcurrencySafe) {
      acc[acc.length - 1]!.blocks.push(toolUse)
    } else {
      acc.push({ isConcurrencySafe, blocks: [toolUse] })
    }
    return acc
  }, [])
}

async function* runToolsSerially(
  toolUseMessages: ToolUseBlock[],
  assistantMessages: AssistantMessage[],
  completed: CompletedToolContext,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdate, void> {
  let currentContext = toolUseContext
  const ptcloveToolStatus = createPtcloveToolStatusTracker(toolUseContext)

  for (const toolUse of toolUseMessages) {
    const assistant = assistantMessages.find(message => message.message.content.some(
      block => block.type === 'tool_use' && block.id === toolUse.id,
    ))!
    const results: Message[] = []
    ptcloveToolStatus.start(toolUse)
    toolUseContext.setInProgressToolUseIDs(prev =>
      new Set(prev).add(toolUse.id),
    )
    try {
      for await (const update of runToolUse(
        toolUse,
        assistant,
        completed.checkPermission,
        currentContext,
      )) {
        if (update.message) results.push(update.message)
        if (update.contextModifier) {
          currentContext = update.contextModifier.modifyContext(currentContext)
        }
        yield {
          message: update.message,
          newContext: currentContext,
        }
      }
      completed.record(toolUse, assistant, results)
    } finally {
      ptcloveToolStatus.complete(toolUse.id)
      markToolUseAsComplete(toolUseContext, toolUse.id)
    }
  }
}

async function* runToolsConcurrently(
  toolUseMessages: ToolUseBlock[],
  assistantMessages: AssistantMessage[],
  completed: CompletedToolContext,
  toolUseContext: ToolUseContext,
  hookStopped: () => boolean,
): AsyncGenerator<MessageUpdateLazy, void> {
  const ptcloveToolStatus = createPtcloveToolStatusTracker(toolUseContext)
  yield* all(
    toolUseMessages.map(async function* (toolUse) {
      const assistant = assistantMessages.find(message => message.message.content.some(
        block => block.type === 'tool_use' && block.id === toolUse.id,
      ))!
      if (hookStopped()) {
        yield { message: createHookStoppedToolResult(toolUse.id, assistant) }
        return
      }
      const results: Message[] = []
      ptcloveToolStatus.start(toolUse)
      toolUseContext.setInProgressToolUseIDs(prev =>
        new Set(prev).add(toolUse.id),
      )
      try {
        for await (const update of runToolUse(
          toolUse,
          assistant,
          completed.checkPermission,
          toolUseContext,
        )) {
          if (update.message) results.push(update.message)
          yield update
        }
        completed.record(toolUse, assistant, results)
      } finally {
        ptcloveToolStatus.complete(toolUse.id)
        markToolUseAsComplete(toolUseContext, toolUse.id)
      }
    }),
    getMaxToolUseConcurrency(),
  )
}

function markToolUseAsComplete(
  toolUseContext: ToolUseContext,
  toolUseID: string,
) {
  toolUseContext.setInProgressToolUseIDs(prev => {
    const next = new Set(prev)
    next.delete(toolUseID)
    return next
  })
}
