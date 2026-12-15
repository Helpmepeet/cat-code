import { CLOCK_SLEEP } from '../../utils/clockToolNames.js'
import { POLL_TOOL_NAME } from '../../tools/PollTool/constants.js'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { getAcceptedHandoff } from '../../app-runtime/handoff.js'
import {
  createUserMessage,
  REJECT_MESSAGE,
  withMemoryCorrectionHint,
} from 'src/utils/messages.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { findToolByName, type Tool, type Tools, type ToolUseContext } from '../../Tool.js'
import { BASH_TOOL_NAME } from '../../tools/BashTool/toolName.js'
import { ASK_PARENT_SESSION_TOOL_NAME } from '../../tools/AskParentSessionTool/prompt.js'
import { isIndependentNativeFileRead } from '../../tools/REPLTool/codeModeConcurrency.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import { createChildAbortController } from '../../utils/abortController.js'
import { hasToolReadHooks } from '../../utils/hooks.js'
import { logError } from '../../utils/log.js'
import type { UUID } from 'crypto'
import {
  createPtcloveToolStatusTracker,
  type PtcloveToolStatusTracker,
} from './ptcloveToolStatus.js'
import { createHookStoppedToolResult, isHookStopResult, runToolUse } from './toolExecution.js'
import { CompletedToolContext } from './completedToolContext.js'
import { getMaxToolUseConcurrency, runTools } from './toolOrchestration.js'

type MessageUpdate = {
  message?: Message
  newContext?: ToolUseContext
}

type ToolStatus = 'queued' | 'executing' | 'completed' | 'yielded'
type QueueStopReason = 'urgent_message' | 'stream_interrupted' | 'hook_stopped'

function isScriptAudit(message: Message): boolean {
  return (message.type === 'assistant' || message.type === 'user') &&
    message.isVirtual === true && !!message.codeMode
}

type TrackedTool = {
  id: string
  block: ToolUseBlock
  assistantMessage: AssistantMessage
  status: ToolStatus
  isConcurrencySafe: boolean
  promise?: Promise<void>
  results?: Message[]
  // Progress messages are stored separately and yielded immediately
  pendingProgress: Message[]
  contextModifiers?: Array<(context: ToolUseContext) => ToolUseContext>
  effectStarted?: boolean
  abortController?: AbortController
  readBookkeeping?: Array<() => void>
}

/**
 * Executes tools as they stream in with concurrency control.
 * - Concurrent-safe tools can execute in parallel with other concurrent-safe tools
 * - Non-concurrent tools must execute alone (exclusive access)
 * - Results are buffered and emitted in the order tools were received
 */
export class StreamingToolExecutor {
  private streamFinished = false
  private tools: TrackedTool[] = []
  private toolUseContext: ToolUseContext
  private readonly turnAbortController: AbortController
  private hasErrored = false
  private erroredToolDescription = ''
  // Child of toolUseContext.abortController. Fires when a Bash tool errors
  // so sibling subprocesses die immediately instead of running to completion.
  // Aborting this does NOT abort the parent — query.ts won't end the turn.
  private siblingAbortController: AbortController
  private discarded = false
  private queueStopReason?: QueueStopReason
  private terminalHandoffSettled = false
  private terminalHandoffSettlement?: Promise<void>
  // Signal to wake up getRemainingResults when progress is available
  private progressAvailableResolve?: () => void
  private ptcloveToolStatus: PtcloveToolStatusTracker
  private readonly completed: CompletedToolContext
  private readonly deferredTools: Array<{ block: ToolUseBlock; assistantMessage: AssistantMessage }> = []
  private readonly streamGate = Promise.withResolvers<void>()
  private publishEarlyReads = false

  constructor(
    private readonly toolDefinitions: Tools,
    private readonly canUseTool: CanUseToolFn,
    toolUseContext: ToolUseContext,
    private readonly admission: 'independent_reads' | 'legacy' = 'legacy',
  ) {
    this.toolUseContext = toolUseContext
    this.turnAbortController = toolUseContext.abortController
    this.completed = new CompletedToolContext(canUseTool)
    this.siblingAbortController = createChildAbortController(
      toolUseContext.abortController,
    )
    this.ptcloveToolStatus = createPtcloveToolStatusTracker(toolUseContext)
  }

  /**
   * Discards all pending and in-progress tools. Called when streaming fallback
   * occurs and results from the failed attempt should be abandoned.
   * Queued tools won't start, and in-progress tools will receive synthetic errors.
   */
  discard(): void {
    if (getAcceptedHandoff(this.toolUseContext)) {
      this.toolUseContext.turnHandoff!.invalidate()
      return
    }
    this.discarded = true
    if (this.admission === 'independent_reads') {
      this.siblingAbortController.abort('stream_interrupted')
      this.streamGate.resolve()
      for (const tool of this.tools) {
        if (tool.status !== 'queued' && tool.status !== 'yielded') {
          markToolUseAsComplete(this.toolUseContext, tool.id)
        }
      }
    }
    this.ptcloveToolStatus.clear()
  }

  stopUnstartedTools(reason: QueueStopReason = 'urgent_message'): void {
    const queuedReason = this.queueStopReason ??= reason
    const abandonEarlyReads = this.admission === 'independent_reads' && !this.publishEarlyReads
    for (const tool of this.tools) {
      if (abandonEarlyReads) tool.pendingProgress.length = 0
      if (tool.status === 'executing' && (abandonEarlyReads ||
          (reason === 'stream_interrupted' && !tool.effectStarted))) {
        tool.abortController?.abort(reason === 'urgent_message' ? reason : 'stream_interrupted')
      }
      if (tool.status !== 'queued' && !(abandonEarlyReads && tool.status === 'completed')) continue
      tool.readBookkeeping = undefined
      tool.results = [queuedReason === 'hook_stopped'
        ? createHookStoppedToolResult(tool.id, tool.assistantMessage)
        : this.createSyntheticErrorMessage(tool.id, queuedReason, tool.assistantMessage)]
      tool.status = 'completed'
    }
    this.streamGate.resolve()
  }

  finishStream(): void {
    this.streamFinished = true
    this.publishEarlyReads = !this.queueStopReason && !this.turnAbortController.signal.aborted
    this.streamGate.resolve()
  }

  /**
   * Add a tool to the execution queue. Will start executing immediately if conditions allow.
   */
  addTool(block: ToolUseBlock, assistantMessage: AssistantMessage, earlyReadAdmitted = false): void {
    const toolDefinition = findToolByName(this.toolDefinitions, block.name)
    if (this.admission === 'independent_reads' && (
      this.deferredTools.length > 0 || (!earlyReadAdmitted &&
        !StreamingToolExecutor.isEarlyRead(this.toolUseContext, block, toolDefinition))
    )) {
      this.deferredTools.push({ block, assistantMessage })
      return
    }
    if (!toolDefinition) {
      this.tools.push({
        id: block.id,
        block,
        assistantMessage,
        status: 'completed',
        isConcurrencySafe: true,
        pendingProgress: [],
        results: [
          createUserMessage({
            content: [
              {
                type: 'tool_result',
                content: `<tool_use_error>Error: No such tool available: ${block.name}</tool_use_error>`,
                is_error: true,
                tool_use_id: block.id,
              },
            ],
            toolUseResult: `Error: No such tool available: ${block.name}`,
            sourceToolAssistantUUID: assistantMessage.uuid,
          }),
        ],
      })
      return
    }

    const parsedInput = toolDefinition.inputSchema.safeParse(block.input)
    const isConcurrencySafe = parsedInput?.success
      ? (() => {
          try {
            return Boolean(toolDefinition.isConcurrencySafe(parsedInput.data))
          } catch {
            return false
          }
        })()
      : false
    this.tools.push({
      id: block.id,
      block,
      assistantMessage,
      status: 'queued',
      isConcurrencySafe,
      pendingProgress: [],
    })

    void this.processQueue()
  }

  static isEarlyRead(
    context: ToolUseContext,
    block: ToolUseBlock,
    tool: Tool | undefined = findToolByName(context.options.tools, block.name),
  ): boolean {
    return !!tool && !context.onToolFinalInput && !context.nestedMemoryAttachmentTriggers?.size &&
      isIndependentNativeFileRead(tool, block.input) && !hasToolReadHooks(context, tool.name, true)
  }

  /**
   * Check if a tool can execute based on current concurrency state
   */
  private canExecuteTool(isConcurrencySafe: boolean): boolean {
    const executingTools = this.tools.filter(t => t.status === 'executing')
    if (this.admission === 'independent_reads' &&
        executingTools.length >= Math.max(1, getMaxToolUseConcurrency())) return false
    return (
      executingTools.length === 0 ||
      (isConcurrencySafe && executingTools.every(t => t.isConcurrencySafe))
    )
  }

  /**
   * Process the queue, starting tools when concurrency conditions allow
   */
  private async processQueue(): Promise<void> {
    if (this.queueStopReason) {
      this.stopUnstartedTools(this.queueStopReason)
      return
    }
    for (const tool of this.tools) {
      if (tool.status !== 'queued') continue
      // A rest must never overlap a provider stream or its idle watchdog.
      if (!this.streamFinished && (tool.block.name === CLOCK_SLEEP || tool.block.name === POLL_TOOL_NAME)) break

      if (this.canExecuteTool(tool.isConcurrencySafe)) {
        await this.executeTool(tool)
      } else {
        // Can't execute this tool yet, and since we need to maintain order for non-concurrent tools, stop here
        if (!tool.isConcurrencySafe) break
      }
    }
  }

  private createSyntheticErrorMessage(
    toolUseId: string,
    reason: 'sibling_error' | 'user_interrupted' | 'streaming_fallback' | 'urgent_message' | 'stream_interrupted',
    assistantMessage: AssistantMessage,
  ): Message {
    if (reason === 'urgent_message' || reason === 'stream_interrupted') {
      return createUserMessage({
        content: [{
          type: 'tool_result',
          content: reason === 'stream_interrupted' ? 'Not run: the response stream was interrupted.' : 'Not run: an urgent message changed the next step.',
          is_error: true,
          tool_use_id: toolUseId,
        }],
        sourceToolAssistantUUID: assistantMessage.uuid as UUID,
      })
    }
    // For user interruptions (ESC to reject), use REJECT_MESSAGE so the UI shows
    // "User rejected edit" instead of "Error editing file"
    if (reason === 'user_interrupted') {
      return createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: withMemoryCorrectionHint(REJECT_MESSAGE),
            is_error: true,
            tool_use_id: toolUseId,
          },
        ],
        toolUseResult: 'User rejected tool use',
        toolResultStatus: 'cancelled',
        sourceToolAssistantUUID: assistantMessage.uuid,
      })
    }
    if (reason === 'streaming_fallback') {
      return createUserMessage({
        content: [
          {
            type: 'tool_result',
            content:
              '<tool_use_error>Error: Streaming fallback - tool execution discarded</tool_use_error>',
            is_error: true,
            tool_use_id: toolUseId,
          },
        ],
        toolUseResult: 'Streaming fallback - tool execution discarded',
        sourceToolAssistantUUID: assistantMessage.uuid,
      })
    }
    const desc = this.erroredToolDescription
    const msg = desc
      ? `Cancelled: parallel tool call ${desc} errored`
      : 'Cancelled: parallel tool call errored'
    return createUserMessage({
      content: [
        {
          type: 'tool_result',
          content: `<tool_use_error>${msg}</tool_use_error>`,
          is_error: true,
          tool_use_id: toolUseId,
        },
      ],
      toolUseResult: msg,
      sourceToolAssistantUUID: assistantMessage.uuid,
    })
  }

  /**
   * Determine why a tool should be cancelled.
   */
  private getAbortReason(
    tool: TrackedTool,
  ): 'sibling_error' | 'user_interrupted' | 'streaming_fallback' | null {
    if (this.discarded) {
      return 'streaming_fallback'
    }
    if (this.hasErrored) {
      return 'sibling_error'
    }
    if (this.turnAbortController.signal.aborted) {
      // 'interrupt' means the user typed a new message while tools were
      // running. Only cancel tools whose interruptBehavior is 'cancel';
      // 'block' tools shouldn't reach here (abort isn't fired).
      if (this.turnAbortController.signal.reason === 'interrupt') {
        return this.getToolInterruptBehavior(tool) === 'cancel'
          ? 'user_interrupted'
          : null
      }
      return 'user_interrupted'
    }
    return null
  }

  private getToolInterruptBehavior(tool: TrackedTool): 'cancel' | 'block' {
    const definition = findToolByName(this.toolDefinitions, tool.block.name)
    if (!definition?.interruptBehavior) return 'block'
    try {
      return definition.interruptBehavior()
    } catch {
      return 'block'
    }
  }

  private getToolDescription(tool: TrackedTool): string {
    const input = tool.block.input as Record<string, unknown> | undefined
    const summary = input?.command ?? input?.file_path ?? input?.pattern ?? ''
    if (typeof summary === 'string' && summary.length > 0) {
      const truncated =
        summary.length > 40 ? summary.slice(0, 40) + '\u2026' : summary
      return `${tool.block.name}(${truncated})`
    }
    return tool.block.name
  }

  private updateInterruptibleState(): void {
    const executing = this.tools.filter(t => t.status === 'executing')
    this.toolUseContext.setHasInterruptibleToolInProgress?.(
      executing.length > 0 &&
        executing.every(t => this.getToolInterruptBehavior(t) === 'cancel'),
    )
  }

  /**
   * Execute a tool and collect its results
   */
  private async executeTool(tool: TrackedTool): Promise<void> {
    tool.status = 'executing'
    this.ptcloveToolStatus.start(tool.block)
    this.toolUseContext.setInProgressToolUseIDs(prev =>
      new Set(prev).add(tool.id),
    )
    this.updateInterruptibleState()

    const messages: Message[] = []
    const contextModifiers: Array<(context: ToolUseContext) => ToolUseContext> =
      []

    const collectResults = async () => {
      // If already aborted (by error or user), generate synthetic error block instead of running the tool
      try {
        const initialAbortReason = this.getAbortReason(tool)
        if (initialAbortReason) {
          messages.push(
            this.createSyntheticErrorMessage(
              tool.id,
              initialAbortReason,
              tool.assistantMessage,
            ),
          )
          tool.results = messages
          tool.contextModifiers = contextModifiers
          tool.status = 'completed'
          this.updateInterruptibleState()
          return
        }

        // Per-tool child controller. Lets siblingAbortController kill running
        // subprocesses (Bash spawns listen to this signal) when a Bash error
        // cascades. Permission-dialog rejection also aborts this controller
        // (PermissionContext.ts cancelAndAbort) — that abort must bubble up to
        // the query controller so the query loop's post-tool abort check ends
        // the turn. Without bubble-up, ExitPlanMode "clear context + auto"
        // sends REJECT_MESSAGE to the model instead of aborting (#21056 regression).
        const toolAbortController = createChildAbortController(
          this.siblingAbortController,
        )
        tool.abortController = toolAbortController
        toolAbortController.signal.addEventListener(
          'abort',
          () => {
            if (
              toolAbortController.signal.reason !== 'sibling_error' &&
              toolAbortController.signal.reason !== 'stream_interrupted' &&
              toolAbortController.signal.reason !== 'urgent_message' &&
              !this.turnAbortController.signal.aborted &&
              !this.discarded
            ) {
              this.turnAbortController.abort(
                toolAbortController.signal.reason,
              )
            }
          },
          { once: true },
        )

        const readBookkeeping: Array<() => void> = []
        const generator = runToolUse(
          tool.block,
          tool.assistantMessage,
          this.completed.checkPermission,
          {
            ...this.toolUseContext,
            abortController: toolAbortController,
            ...(this.admission === 'independent_reads' && {
              waitForToolStream: async () => {
                await this.streamGate.promise
                if (!this.publishEarlyReads) throw new Error('Tool response stream did not complete.')
                toolAbortController.signal.throwIfAborted()
              },
              deferReadBookkeeping: publish => readBookkeeping.push(publish),
            }),
            onToolExecutionStart: () => {
              if (toolAbortController.signal.aborted) {
                throw new Error('Tool execution cancelled before its effect started.')
              }
              tool.effectStarted = true
            },
          } as ToolUseContext,
        )

        // Track if this specific tool has produced an error result.
        // This prevents the tool from receiving a duplicate "sibling error"
        // message when it is the one that caused the error.
        let thisToolErrored = false

        for await (const update of generator) {
          // Check if we were aborted by a sibling tool error or user interruption.
          // Only add the synthetic error if THIS tool didn't produce the error.
          const abortReason = this.getAbortReason(tool)
          if (abortReason && !thisToolErrored && !tool.effectStarted) {
            messages.push(
              this.createSyntheticErrorMessage(
                tool.id,
                abortReason,
                tool.assistantMessage,
              ),
            )
            break
          }

          const isErrorResult =
            update.message.type === 'user' &&
            Array.isArray(update.message.message.content) &&
            update.message.message.content.some(
              _ => _.type === 'tool_result' && _.is_error === true,
            )

          if (isErrorResult) {
            thisToolErrored = true
            // Only Bash errors cancel siblings. Bash commands often have implicit
            // dependency chains (e.g. mkdir fails → subsequent commands pointless).
            // Read/WebFetch/etc are independent — one failure shouldn't nuke the rest.
            if (tool.block.name === BASH_TOOL_NAME &&
                !(update.message.type === 'user' && update.message.toolResultStatus === 'cancelled')) {
              this.hasErrored = true
              this.erroredToolDescription = this.getToolDescription(tool)
              this.siblingAbortController.abort('sibling_error')
            }
          }

          if (update.message) {
            if (isHookStopResult(update.message)) this.stopUnstartedTools('hook_stopped')
            // Script children are live transcript rows. Keep the full ordered
            // evidence for the next permission decision but emit each row once.
            if (update.message.type === 'progress' || isScriptAudit(update.message)) {
              tool.pendingProgress.push(update.message)
              // Signal that progress is available
              if (this.progressAvailableResolve) {
                this.progressAvailableResolve()
                this.progressAvailableResolve = undefined
              }
            }
            if (update.message.type !== 'progress') messages.push(update.message)
          }
          if (update.contextModifier) {
            contextModifiers.push(update.contextModifier.modifyContext)
          }
        }
        const abandoned = this.admission === 'independent_reads' &&
          !this.publishEarlyReads && this.queueStopReason
        if (abandoned) tool.pendingProgress.length = 0
        tool.results = abandoned
          ? [abandoned === 'hook_stopped'
              ? createHookStoppedToolResult(tool.id, tool.assistantMessage)
              : this.createSyntheticErrorMessage(tool.id, abandoned, tool.assistantMessage)]
          : messages.filter(message => !isScriptAudit(message))
        if (!abandoned && !thisToolErrored && !toolAbortController.signal.aborted) {
          tool.readBookkeeping = readBookkeeping
        }
        tool.contextModifiers = contextModifiers
        if (!abandoned) this.completed.record(tool.block, tool.assistantMessage, messages)
        tool.status = 'completed'
        this.updateInterruptibleState()

        // NOTE: we currently don't support context modifiers for concurrent
        //       tools. None are actively being used, but if we want to use
        //       them in concurrent tools, we need to support that here.
        if (!tool.isConcurrencySafe && contextModifiers.length > 0) {
          for (const modifier of contextModifiers) {
            this.toolUseContext = modifier(this.toolUseContext)
          }
        }
      } finally {
        this.ptcloveToolStatus.complete(tool.id)
      }
    }

    const promise = collectResults()
    tool.promise = promise

    // Process more queue when done
    void promise.finally(() => {
      void this.processQueue()
    })
  }

  /**
   * Get any completed results that haven't been yielded yet (non-blocking)
   * Maintains order where necessary
   * Also yields any pending progress messages immediately
   */
  *getCompletedResults(): Generator<MessageUpdate, void> {
    if (this.discarded) {
      return
    }
    if (this.admission === 'independent_reads' && !this.streamFinished) return

    this.startTerminalHandoffSettlement()
    // The model stream polls this synchronous method. Withhold all ordered
    // results while a terminal handoff is settling so it cannot publish the
    // handoff before already-started sibling effects finish.
    if (this.terminalHandoffSettlement && !this.terminalHandoffSettled) return

    for (const tool of this.tools) {
      // Always yield pending progress messages immediately, regardless of tool status
      while (tool.pendingProgress.length > 0) {
        const progressMessage = tool.pendingProgress.shift()!
        yield { message: progressMessage, newContext: this.toolUseContext }
      }

      if (tool.status === 'yielded') {
        continue
      }

      if (tool.status === 'completed' && tool.results) {
        tool.status = 'yielded'

        for (const message of tool.results) {
          if (this.publishEarlyReads && tool.readBookkeeping?.length && message.type === 'user' &&
              Array.isArray(message.message.content) && message.message.content.some(block =>
                block.type === 'tool_result' && block.tool_use_id === tool.id && !block.is_error)) {
            for (const publish of tool.readBookkeeping) {
              try { publish() } catch (error) { logError(error) }
            }
            tool.readBookkeeping = undefined
          }
          yield { message, newContext: this.toolUseContext }
        }
        tool.readBookkeeping = undefined

        markToolUseAsComplete(this.toolUseContext, tool.id)
      } else if (tool.status === 'executing' && !tool.isConcurrencySafe) {
        break
      }
    }
  }

  /**
   * Check if any tool has pending progress messages
   */
  private hasPendingProgress(): boolean {
    return this.tools.some(t => t.pendingProgress.length > 0)
  }

  /**
   * Wait for remaining tools and yield their results as they complete
   * Also yields progress messages as they become available
   */
  async *getRemainingResults(): AsyncGenerator<MessageUpdate, void> {
    if (this.discarded) {
      return
    }

    this.streamFinished = true
    while (this.hasUnfinishedTools()) {
      await this.processQueue()
      await this.settleTerminalHandoff()

      for (const result of this.getCompletedResults()) {
        yield result
      }

      // If we still have executing tools but nothing completed, wait for any to complete
      // OR for progress to become available
      if (
        this.hasExecutingTools() &&
        !this.hasCompletedResults() &&
        !this.hasPendingProgress()
      ) {
        const executingPromises = this.tools
          .filter(t => t.status === 'executing' && t.promise)
          .map(t => t.promise!)

        // Also wait for progress to become available
        const progressPromise = new Promise<void>(resolve => {
          this.progressAvailableResolve = resolve
        })

        if (executingPromises.length > 0) {
          await Promise.race([...executingPromises, progressPromise])
        }
      }
    }

    await this.settleTerminalHandoff()
    for (const result of this.getCompletedResults()) {
      yield result
    }

    const deferred = this.deferredTools.splice(0)
    if (!deferred.length) return
    const reason = this.queueStopReason
    if (reason) {
      for (const { block, assistantMessage } of deferred) {
        yield { message: reason === 'hook_stopped'
          ? createHookStoppedToolResult(block.id, assistantMessage)
          : this.createSyntheticErrorMessage(block.id, reason, assistantMessage) }
      }
    } else {
      yield* runTools(
        deferred.map(tool => tool.block),
        [...new Set(deferred.map(tool => tool.assistantMessage))],
        this.canUseTool,
        this.toolUseContext,
        this.completed,
      )
    }
  }

  private async settleTerminalHandoff(): Promise<void> {
    this.startTerminalHandoffSettlement()
    await this.terminalHandoffSettlement
  }

  private startTerminalHandoffSettlement(): void {
    if (this.terminalHandoffSettlement) return
    const handoff = this.tools.find(
      tool =>
        tool.block.name === ASK_PARENT_SESSION_TOOL_NAME &&
        tool.status === 'completed' &&
        tool.results?.some(message => {
          if (message.type !== 'user' || !Array.isArray(message.message.content)) {
            return false
          }
          return message.message.content.some(
            block =>
              block.type === 'tool_result' &&
              block.tool_use_id === tool.id &&
              block.is_error !== true,
          )
        }),
    )
    if (!handoff) return

    this.siblingAbortController.abort('terminal_handoff')
    const startedSiblings = this.tools
      .filter(tool => tool !== handoff && tool.effectStarted && tool.promise)
      .map(tool => tool.promise!)
    this.terminalHandoffSettlement = Promise.allSettled(startedSiblings).then(
      () => {
        this.terminalHandoffSettled = true
      },
    )
  }

  /**
   * Check if there are any completed results ready to yield
   */
  private hasCompletedResults(): boolean {
    return this.tools.some(t => t.status === 'completed')
  }

  /**
   * Check if there are any tools still executing
   */
  private hasExecutingTools(): boolean {
    return this.tools.some(t => t.status === 'executing')
  }

  /**
   * Check if there are any unfinished tools
   */
  private hasUnfinishedTools(): boolean {
    return this.tools.some(t => t.status !== 'yielded')
  }

  /**
   * Get the current tool use context (may have been modified by context modifiers)
   */
  getUpdatedContext(): ToolUseContext {
    return this.toolUseContext
  }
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
