import { CLOCK_SLEEP, isPersistentClockTool } from './utils/clockToolNames.js'
import { withActivePeerTools } from './constants/peerTools.js'
import { getPollQuietWaitMs, POLL_TOOL_NAME } from './tools/PollTool/constants.js'
import { sameCodeModeOwner } from './tasks/CodeModeTask.js'
import { persistentProfile, persistentSettingsConflict, validUtc, type createPersistentTurn, type PersistentTurnStatus } from './utils/persistentMode.js'
import { filterToolsByDenyRules, getPersistentClockTools } from './tools.js'
// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import type {
  BetaJSONOutputFormat,
  ToolResultBlockParam,
  ToolUseBlock,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { UUID } from 'node:crypto'
import type { CanUseToolFn } from './hooks/useCanUseTool.js'
import {
  eagerProjectRulePathsKey,
  getUserContext,
  getUserContextRevision,
  type UserContext,
} from './context.js'
import { poolManagesCredentials } from './services/api/codexAccountPool.js'
import {
  registerCodexLease,
  releaseCodexLease,
} from './services/api/codexAccountLeaseManager.js'
import { getAPIProvider, resolveRequestProvider } from './utils/model/providers.js'
import { FallbackTriggeredError } from './services/api/withRetry.js'
import {
  calculateTokenWarningState,
  getPersistedAutoCompactTracking,
  isAutoCompactEnabled,
  measureNonMessageOverheadTokens,
  setPersistedAutoCompactConsecutiveFailures,
  type AutoCompactTrackingState,
} from './services/compact/autoCompact.js'
import { buildPostCompactMessages } from './services/compact/compact.js'
/* eslint-disable @typescript-eslint/no-require-imports */
const reactiveCompact = feature('REACTIVE_COMPACT')
  ? (require('./services/compact/reactiveCompact.js') as typeof import('./services/compact/reactiveCompact.js'))
  : null
const contextCollapse = feature('CONTEXT_COLLAPSE')
  ? (require('./services/contextCollapse/index.js') as typeof import('./services/contextCollapse/index.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { ImageSizeError } from './utils/imageValidation.js'
import { ImageResizeError } from './utils/imageResizer.js'
import { findToolByName, type ToolUseContext } from './Tool.js'
import { getAcceptedHandoff, isHandoffExecutionFenced } from './app-runtime/handoff.js'
import type { SystemPrompt } from './utils/systemPromptType.js'
import { asSystemPrompt } from './utils/systemPromptType.js'
import { assertLidWorkAdmission, lidWorkContext } from './services/lidClosedWork.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  RequestStartEvent,
  StreamEvent,
  ToolUseSummaryMessage,
  UserMessage,
  TombstoneMessage,
} from './types/message.js'
import { logError } from './utils/log.js'
import { workerAnswerPrefixes, workerAnswerText } from './utils/workerAnswer.js'
import { isDetachedCodeModeReceipt, retryFailedCodeModePublications } from './tools/REPLTool/codeModeHost.js'
import { codeModeModelTools, codeModeServerUpdate, hasScriptTool, isNativeScriptTool, usesScriptForCodingTools } from './tools/REPLTool/codeModeModelTools.js'
import { initializeCodeModePreference } from './tools/REPLTool/codeModePreference.js'
import { isReplModeEnabled, REPL_TOOL_NAME } from './tools/REPLTool/constants.js'
import { getCacheControl, getPromptCachingEnabled } from './services/api/claude.js'
import {
  PROMPT_TOO_LONG_ERROR_MESSAGE,
  isPromptTooLongMessage,
  parsePromptTooLongTokenCounts,
} from './services/api/errors.js'
import { logAntError, logForDebugging } from './utils/debug.js'
import {
  createUserMessage,
  createUserInterruptionMessage,
  isSystemLocalCommandMessage,
  createSystemMessage,
  createAssistantAPIErrorMessage,
  createCommandInputMessage,
  getMessagesAfterCompactBoundary,
  createToolUseSummaryMessage,
  createMicrocompactBoundaryMessage,
  createSystemTransportRecoveryMessage,
  stripSignatureBlocks,
} from './utils/messages.js'
import { sleep } from './utils/sleep.js'
import {
  parseCodexPartialStreamFailure,
  type CodexPartialStreamFailureV1,
} from './services/api/errorUtils.js'
import { generateToolUseSummary } from './services/toolUseSummary/toolUseSummaryGenerator.js'
import { buildProviderInstructionAssembly } from './services/api/instructionAssembly.js'
import { withoutScriptToolGuidance, withScriptFirstToolGuidance } from './constants/promptStyles/scriptToolGuidance.js'
import { withHarnessFeedback } from './constants/harnessFeedback.js'
import {
  createAgentPendingMessageAttachment,
  createAttachmentMessage,
  filterDuplicateMemoryAttachments,
  getAttachmentMessages,
  getDateChangeAttachments,
  getDeferredToolsDeltaAttachment,
  getMcpInstructionsDeltaAttachment,
  startRelevantMemoryPrefetch,
  type Attachment,
} from './utils/attachments.js'
import {
  admitAgentModelRequest,
  clearAgentModelRequest,
  claimPendingMessagesOrClose,
  claimPendingMessagesForRequest,
  settleAgentMessagesForTerminal,
  settleAgentMessagesForRun,
  settleAgentMessageDeliveries,
  submitPreparedAgentMessages,
  markAgentModelRequestCut,
  URGENT_MESSAGE_ABORT_REASON,
} from './tasks/LocalAgentTask/LocalAgentTask.js'
import { createAbortController } from './utils/abortController.js'
/* eslint-disable @typescript-eslint/no-require-imports */
const skillPrefetch = feature('EXPERIMENTAL_SKILL_SEARCH')
  ? (require('./services/skillSearch/prefetch.js') as typeof import('./services/skillSearch/prefetch.js'))
  : null
const jobClassifier = feature('TEMPLATES')
  ? (require('./jobs/classifier.js') as typeof import('./jobs/classifier.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  remove as removeFromQueue,
  getCommandsByMaxPriority,
  getCommandQueueSnapshot,
  isSlashCommand,
} from './utils/messageQueueManager.js'
import { notifyCommandLifecycle } from './utils/commandLifecycle.js'
import { headlessProfilerCheckpoint } from './utils/headlessProfiler.js'
import {
  getRuntimeMainLoopModel,
  renderModelName,
} from './utils/model/model.js'
import {
  doesMostRecentAssistantMessageExceed200k,
  finalContextTokensFromLastResponse,
  tokenCountWithEstimation,
} from './utils/tokens.js'
import { ESCALATED_MAX_TOKENS } from './utils/context.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from './services/analytics/growthbook.js'
import { SLEEP_TOOL_NAME } from './tools/SleepTool/prompt.js'
import { executePostSamplingHooks } from './utils/hooks/postSamplingHooks.js'
import { executeStopFailureHooks } from './utils/hooks.js'
import type { QuerySource } from './constants/querySource.js'
import { createDumpPromptsFetch } from './services/api/dumpPrompts.js'
import { StreamingToolExecutor } from './services/tools/StreamingToolExecutor.js'
import {
  getInterruptedToolRun, settleInterruptedTools, toolUpdatesUntilAbort, UNRESOLVED_TOOL_MESSAGE,
} from './services/tools/interruptedToolRun.js'
import { queryCheckpoint } from './utils/queryProfiler.js'
import { runTools } from './services/tools/toolOrchestration.js'
import { applyToolResultBudget } from './utils/toolResultStorage.js'
import { recordContentReplacement } from './utils/sessionStorage.js'
import { cleanupHandoffTurn, handleStopHooks, type StopHookResult } from './query/stopHooks.js'
import { buildQueryConfig } from './query/config.js'
import { productionDeps, type QueryDeps } from './query/deps.js'
import { watchPostTurnStall } from './query/postTurnStall.js'
import type { Terminal, Continue } from './query/transitions.js'
import {
  COMPACT_OUTPUT_CONTINUATION_PROMPT,
  COMPACT_OUTPUT_CUTOFF_ATTEMPT_LIMIT,
  getCompactLimitStopReason,
  hasCompactToolUse,
} from './services/compact/outputCutoff.js'
import {
  getRapidRefillDecision,
  RAPID_REFILL_MESSAGE,
  recordRapidRefillCompaction,
} from './services/compact/rapidRefill.js'
import { feature } from 'bun:bundle'
import {
  getCurrentTurnTokenBudget,
  getOriginalCwd,
  getSessionId,
  getTurnOutputTokens,
  incrementBudgetContinuationCount,
} from './bootstrap/state.js'
import { captureInterruptedTurn } from './utils/interruptedTurn.js'
import { createBudgetTracker, checkTokenBudget } from './query/tokenBudget.js'
import { count } from './utils/array.js'
import { createCuaDriverRun, type CuaDriverRun } from './utils/cuaDriver/run.js'
import { emitTaskTerminatedSdk } from './utils/sdkEventQueue.js'
import { isAgentOutcomeOrigin, isCodeModeTaskWake, parseTaskNotificationDetails, queuedCommandOrigin } from './utils/taskNotification.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const snipModule = feature('HISTORY_SNIP')
  ? (require('./services/compact/snipCompact.js') as typeof import('./services/compact/snipCompact.js'))
  : null
const taskSummaryModule = feature('BG_SESSIONS')
  ? (require('./utils/taskSummary.js') as typeof import('./utils/taskSummary.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

function* yieldMissingToolResultBlocks(
  assistantMessages: AssistantMessage[],
  errorMessage: string,
  toolResultStatus?: 'cancelled',
) {
  for (const assistantMessage of assistantMessages) {
    // Extract all tool use blocks from this assistant message
    const toolUseBlocks = assistantMessage.message.content.filter(
      content => content.type === 'tool_use',
    ) as ToolUseBlock[]

    // Emit an interruption message for each tool use
    for (const toolUse of toolUseBlocks) {
      yield createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: errorMessage,
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: errorMessage,
        ...(toolResultStatus === undefined ? {} : { toolResultStatus }),
        sourceToolAssistantUUID: assistantMessage.uuid,
      })
    }
  }
}

/**
 * Persist what the interrupted turn had already produced, bound to the leaf it
 * was produced at.
 *
 * Called immediately after the interruption marker is yielded, which is the
 * last user message the abort path appends, so `[...messages,
 * ...assistantMessages, interruption]` is the conversation as the transcript
 * will hold it and the leaf derived from it is the leaf resume will compute.
 *
 * Main thread only: subagents run on sidechains but share the session id, so
 * capturing there would overwrite the main record with a sidechain's output.
 *
 * The complementary hole is deliberate and documented in `interruptedTurn.ts`:
 * a shutdown or crash that never reaches this branch leaves no record, and
 * resume falls back to the generic continuation.
 *
 * INTERRUPTED_TURN gates capture ONLY, and that is the whole feature gate:
 * writing a record is the only thing this feature originates. The resume-side
 * reader (`conversationRecovery.ts` takeInterruptedTurnRecord) finds nothing
 * without one and reproduces the pre-feature `Continue from where you left
 * off.` behaviour exactly, so no second gate is needed there.
 */
function captureInterruptedTurnForAbort(
  messages: Message[],
  assistantMessages: AssistantMessage[],
  interruption: UserMessage,
  toolUseContext: ToolUseContext,
): void {
  if (!feature('INTERRUPTED_TURN')) return
  if (toolUseContext.agentId) return
  captureInterruptedTurn({
    sessionId: getSessionId(),
    messages: [...messages, ...assistantMessages, interruption],
    assistantMessages,
    reason:
      toolUseContext.abortController.signal.reason === 'user-cancel'
        ? 'user_abort'
        : 'aborted',
  })
}

/**
 * Visible thinking rules apply only to providers that replay thinking blocks as
 * transcript state.
 *
 * The rules follow:
 * 1. A message that contains a thinking or redacted_thinking block must be part of a query whose max_thinking_length > 0
 * 2. A thinking block may not be the last message in a block
 * 3. Thinking blocks must be preserved for the duration of an assistant trajectory (a single turn, or if that turn includes a tool_use block then also its subsequent tool_result and the following assistant message)
 *
 * These are Claude-native invariants. OpenAI reasoning is provider-managed and
 * should not be replayed as visible transcript thinking.
 */
const MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3

/**
 * Is this a max_output_tokens error message? If so, the streaming loop should
 * withhold it from SDK callers until we know whether the recovery loop can
 * continue. Yielding early leaks an intermediate error to SDK callers (e.g.
 * cowork/desktop) that terminate the session on any `error` field — the
 * recovery loop keeps running but nobody is listening.
 *
 * Mirrors reactiveCompact.isWithheldPromptTooLong.
 */
function isWithheldMaxOutputTokens(
  msg: Message | StreamEvent | undefined,
): msg is AssistantMessage {
  return msg?.type === 'assistant' && msg.apiError === 'max_output_tokens'
}

/**
 * A Codex turn can lose its transport twice and still be worth continuing. A
 * third time is a failing connection rather than a blip, and the honest
 * outcome is the error the user can act on.
 *
 * The budget is scoped to the whole top-level `query()` call. A tool round, a
 * compaction retry, a stop-hook iteration and a token-budget continuation are
 * all the same user turn, so none of them refills it: resetting per model call
 * would let a flapping connection continue forever.
 */
const CODEX_PARTIAL_STREAM_CONTINUATION_LIMIT = 2

const CODEX_PARTIAL_STREAM_RECOVERY_PROMPT =
  'The previous response was interrupted after partial output. Continue from ' +
  'the preserved response without repeating completed work. Reconcile the ' +
  'transcript and current state before using tools.'

/**
 * The interruption marker the Codex adapter minted, but only when it authorizes
 * a continuation. Withholding is what keeps an intermediate error row off the
 * desktop while the loop decides; the same reasoning as
 * `isWithheldMaxOutputTokens`.
 *
 * The Codex-only rule is enforced by `parseCodexPartialStreamFailure`, which
 * rejects any payload whose `provider` is not `openai`. The re-check below is
 * a readability guard over an already-narrowed value, not the enforcement: the
 * strategy is Codex-specific because an Anthropic thinking block with a missing
 * signature is what the tombstoning above exists to keep out of a follow-up
 * request.
 */
function getEligibleCodexPartialStreamFailure(
  msg: Message | StreamEvent | undefined,
): CodexPartialStreamFailureV1 | null {
  if (msg?.type !== 'assistant') return null
  const failure = parseCodexPartialStreamFailure(msg.apiError)
  if (!failure) return null
  return failure.provider === 'openai' && failure.automaticContinuationEligible
    ? failure
    : null
}

export type QueryParams = {
  compactPreparation?: import('./services/compact/precompute.js').CompactPreparation
  compactFromMain?: { scriptHost: boolean; persistentTools?: boolean }
  messages: Message[]
  systemPrompt: SystemPrompt
  userContext: UserContext
  systemContext: { [k: string]: string }
  canUseTool: CanUseToolFn
  toolUseContext: ToolUseContext
  fallbackModel?: string
  querySource: QuerySource
  maxOutputTokensOverride?: number
  maxTurns?: number
  skipCacheWrite?: boolean
  outputFormat?: BetaJSONOutputFormat
  // API task_budget (output_config.task_budget, beta task-budgets-2026-03-13).
  // Distinct from the tokenBudget +500k auto-continue feature. `total` is the
  // budget for the whole agentic turn; `remaining` is computed per iteration
  // from cumulative API usage. See configureTaskBudgetParams in claude.ts.
  taskBudget?: { total: number }
  deps?: QueryDeps
  flushTurnReceipts?: () => Promise<void>
  persistentTurn?: ReturnType<typeof createPersistentTurn>
  onPersistentStatus?: (status: PersistentTurnStatus) => void
  /** A workspace continuation can cut a provider response, not tool or input admission. */
  onProviderInterruptible?: (interruptible: boolean) => void
}

// -- query loop state

// Mutable state carried between loop iterations
type State = {
  workerAnswerPrefix?: ReturnType<typeof workerAnswerText>
  messages: Message[]
  toolUseContext: ToolUseContext
  autoCompactTracking: AutoCompactTrackingState | undefined
  maxOutputTokensRecoveryCount: number
  codexPartialStreamContinuationCount: number
  hasAttemptedReactiveCompact: boolean
  maxOutputTokensOverride: number | undefined
  pendingToolUseSummary: Promise<ToolUseSummaryMessage | null> | undefined
  stopHookActive: boolean | undefined
  turnCount: number
  // Why the previous iteration continued. Undefined on first iteration.
  // Lets tests assert recovery paths fired without inspecting message contents.
  transition: Continue | undefined
}

export async function* query(
  params: QueryParams,
): AsyncGenerator<
  | StreamEvent
  | RequestStartEvent
  | Message
  | TombstoneMessage
  | ToolUseSummaryMessage,
  Terminal
> {
  const consumedCommandUuids: string[] = []
  const cuaDriverRun = createCuaDriverRun()
  const endBackgroundModelTurn = !params.toolUseContext.agentId
    ? params.toolUseContext.codeModeHost?.deferBackgroundModelWakes() : undefined
  try {
    const terminal = yield* queryLoop(
      params,
      consumedCommandUuids,
      cuaDriverRun,
    )
    // Only reached if queryLoop returned normally. Skipped on throw (error
    // propagates through yield*) and on .return() (Return completion closes
    // both generators). This gives the same asymmetric started-without-completed
    // signal as print.ts's drainCommandQueue when the turn fails.
    for (const uuid of consumedCommandUuids) {
      notifyCommandLifecycle(uuid, 'completed')
    }
    return terminal
  } finally {
    endBackgroundModelTurn?.()
    // Every terminal return of queryLoop, a throw, and a consumer's .return()
    // all pass here. Several returns (API error, max turns, hook stops) skip
    // handleStopHooks, so the stop cannot live there.
    if (!params.toolUseContext.agentId && params.toolUseContext.turnHandoff?.requested) {
      await cleanupHandoffTurn(params.toolUseContext)
    }
    await cuaDriverRun.end()
  }
}

async function* queryLoop(
  params: QueryParams,
  consumedCommandUuids: string[],
  cuaDriverRun: CuaDriverRun,
): AsyncGenerator<
  | StreamEvent
  | RequestStartEvent
  | Message
  | TombstoneMessage
  | ToolUseSummaryMessage,
  Terminal
> {
  // Immutable params — never reassigned during the query loop.
  const {
    systemPrompt: initialSystemPrompt,
    systemContext,
    canUseTool,
    fallbackModel,
    querySource,
    maxTurns,
    skipCacheWrite,
    outputFormat,
  } = params
  let userContext = params.userContext
  let userContextRevision = getUserContextRevision()
  const isMainThread =
    querySource.startsWith('repl_main_thread') || querySource === 'sdk'

  let persistentConflictReported = false
  let queuedInputAdmitted = false

  function eligibleQueuedCommands(currentAgentId: ToolUseContext['agentId'], drainLater: boolean) {
    return getCommandsByMaxPriority(drainLater || !isMainThread ? 'later' : 'next').filter(cmd => {
      if (cmd.mode !== 'prompt' && cmd.mode !== 'task-notification') return false
      if (isSlashCommand(cmd) || cmd.origin?.kind === 'deferred-continuation') return false
      if (isCodeModeTaskWake(cmd.origin)) {
        if (isMainThread || cmd.origin?.kind !== 'task-notification' || !cmd.origin.taskId) return false
        const current = params.toolUseContext
        const owner = current.codeModeHost?.getPollOwner(current)
        const task = current.getAppState().tasks[cmd.origin.taskId]
        if (!owner || !task || typeof task !== 'object' || !('type' in task) || task.type !== 'code_mode' ||
            !('owner' in task) || !sameCodeModeOwner((task as import('./tasks/CodeModeTask.js').CodeModeTaskState).owner, owner)) return false
      }
      if (cmd.origin?.kind === 'question-reply' && cmd.origin.engineSessionId !== undefined &&
        cmd.origin.engineSessionId !== getSessionId()) return false
      return isMainThread ? cmd.agentId === undefined
        : cmd.mode === 'task-notification' && cmd.agentId === currentAgentId
    })
  }

  async function* drainQueuedAttachments(
    context: ToolUseContext,
    history: Message[],
    results: Message[],
    nextTurnCount: number,
    drainLater: boolean,
    queuedOnly = false,
  ): AsyncGenerator<AttachmentMessage, void> {
    const currentAgentId = context.agentId
    const queuedCommandsSnapshot = eligibleQueuedCommands(currentAgentId, drainLater)
    if (queuedOnly && !queuedCommandsSnapshot.length) return
    const preparedQueuedAttachments: AttachmentMessage[] = []
    for await (const attachment of getAttachmentMessages(
      null,
      context,
      null,
      queuedCommandsSnapshot,
      [...history, ...results],
      querySource,
      { queuedOnly },
    )) {
      const data = attachment.attachment as Attachment
      if (
        maxTurns &&
        nextTurnCount > maxTurns &&
        data.type === 'queued_command' &&
        data.commandMode === 'local-agent-message'
      ) {
        continue
      }
      preparedQueuedAttachments.push(attachment)
    }

    // Attachment preparation may resize images or perform other asynchronous
    // work. A send-now interruption during that window still owns the queued
    // prompt: leave it queued for the sidecar's between-turn submission, and
    // do not publish a transcript attachment that was never sent to a model.
    const acceptedQueuedAttachments = new Map<string, {
      timestamp?: string
      data: Extract<Attachment, { type: 'queued_command' }>
    }>()
    for (const attachment of preparedQueuedAttachments) {
      if (context.abortController.signal.aborted) break
      const data = attachment.attachment as Attachment
      if (data.type === 'queued_command' && data.source_uuid &&
        !getCommandQueueSnapshot().some(cmd => cmd.uuid === data.source_uuid)) continue
      // Once handing off queued input, let this continuation finish. A later
      // force click must not cut the provider request carrying an earlier prompt.
      if (data.type === 'queued_command') queuedInputAdmitted = true
      yield attachment
      results.push(attachment)
      if (data.type === 'queued_command' && data.source_uuid) {
        acceptedQueuedAttachments.set(data.source_uuid, { timestamp: attachment.timestamp, data })
      }
    }

    // Remove only commands that were actually consumed as attachments.
    // Prompt and task-notification commands are converted to attachments above.
    const consumedCommands = queuedCommandsSnapshot.filter(cmd =>
      cmd.uuid ? acceptedQueuedAttachments.has(cmd.uuid)
        : !context.abortController.signal.aborted && getCommandQueueSnapshot().includes(cmd),
    )
    if (consumedCommands.length > 0) {
      for (const cmd of consumedCommands) {
        if (cmd.uuid) {
          consumedCommandUuids.push(cmd.uuid)
          // Use the attachment's persisted time, not the later time at which
          // its yield resumes after the transcript durability barrier.
          const attachment = acceptedQueuedAttachments.get(cmd.uuid)
          const data = attachment?.data
          const origin = queuedCommandOrigin(data)
          const agentOutcome = !currentAgentId && typeof data?.prompt === 'string' && isAgentOutcomeOrigin(origin)
            ? { prompt: data.prompt, origin } : undefined
          notifyCommandLifecycle(cmd.uuid, 'started', attachment?.timestamp, agentOutcome)
        }
        if (cmd.mode === 'task-notification' && typeof cmd.value === 'string') {
          const details = parseTaskNotificationDetails(cmd.value)
          if (
            details?.taskId &&
            (details.status === 'completed' ||
              details.status === 'failed' ||
              details.status === 'killed')
          ) {
            emitTaskTerminatedSdk(
              details.taskId,
              details.status === 'killed' ? 'stopped' : details.status,
              {
                runId: cmd.taskRunId,
                toolUseId: details.toolUseId,
                summary: details.summary,
                outputFile: details.outputFile,
                usage: details.usage
                  ? {
                      total_tokens: details.usage.totalTokens,
                      tool_uses: details.usage.toolUses,
                      duration_ms: details.usage.durationMs,
                    }
                  : undefined,
              },
            )
          }
        }
      }
      removeFromQueue(consumedCommands, 'reserve')
    }

  }

  async function reloadUserInstructions(revision: number): Promise<void> {
    const refreshed = await getUserContext()
    // Preserve the session date and any per-run context such as coordinator state.
    const { claudeMd: _previousInstructions, ...otherContext } = userContext
    userContext = {
      ...otherContext,
      ...(refreshed.claudeMd ? { claudeMd: refreshed.claudeMd } : {}),
      [eagerProjectRulePathsKey]: refreshed[eagerProjectRulePathsKey],
    }
    userContextRevision = revision
  }

  function withUserInstructions(context: ToolUseContext): ToolUseContext {
    return {
      ...context,
      autoModeInstructionContext: userContext.claudeMd ?? null,
      eagerProjectRulePaths: userContext.claudeMd ? userContext[eagerProjectRulePathsKey] : undefined,
    }
  }

  const deps = params.deps ?? productionDeps()
  const interruptedTools = params.toolUseContext.interruptedToolRun ??
    getInterruptedToolRun(getSessionId(), params.toolUseContext.agentId)
  if (interruptedTools.blocked) {
    interruptedTools.retryDelivery()
    const error = new Error(UNRESOLVED_TOOL_MESSAGE)
    yield createAssistantAPIErrorMessage({ content: error.message })
    return { reason: 'model_error', error }
  }
  if (params.toolUseContext.codeModeHost && !params.toolUseContext.agentId &&
      isReplModeEnabled() && hasScriptTool(params.toolUseContext.options.tools)) {
    await initializeCodeModePreference(params.toolUseContext)
  }
  const preference = params.toolUseContext.getAppState().codeModePreference
  const nativeOnly = preference?.sessionId === getSessionId() && !preference.enabled
  const baseSystemPrompt = nativeOnly ? withoutScriptToolGuidance(initialSystemPrompt) : initialSystemPrompt

  // Cache-sharing children inherit transcript rows, but the starting roster is
  // main-only. Filter the child view without changing the parent's saved history.
  const initialMessages = params.toolUseContext.agentId
    ? params.messages.filter(message => {
        if (message.type !== 'attachment') return true
        const attachment = message.attachment
        return !(typeof attachment === 'object' && attachment !== null &&
          'type' in attachment && attachment.type === 'peer_roster_snapshot')
      })
    : params.messages

  // Mutable cross-iteration state. The loop body destructures this at the top
  // of each iteration so reads stay bare-name (`messages`, `toolUseContext`).
  // Continue sites write `state = { ... }` instead of 9 separate assignments.
  let state: State = {
    messages: initialMessages,
    toolUseContext: initialMessages === params.messages
      ? params.toolUseContext
      : { ...params.toolUseContext, messages: initialMessages },
    maxOutputTokensOverride: params.maxOutputTokensOverride,
    autoCompactTracking: getPersistedAutoCompactTracking(params.toolUseContext),
    stopHookActive: undefined,
    maxOutputTokensRecoveryCount: 0,
    codexPartialStreamContinuationCount: 0,
    hasAttemptedReactiveCompact: false,
    turnCount: 1,
    pendingToolUseSummary: undefined,
    transition: undefined,
  }
  const budgetTracker = feature('TOKEN_BUDGET') ? createBudgetTracker() : null
  // Tracks consecutive turns where every tool result was an unknown-tool error
  // for the same tool name. Resets when a clean turn occurs. Used to break the
  // silent retry loop when a model hallucinates a tool it cannot call.
  const unknownToolConsecutiveCounts = new Map<string, number>()
  let attemptedCodexMalformedToolRecovery = false
  let codexCorrectionReceiptIds: Set<string> | undefined

  // task_budget.remaining tracking across compaction boundaries. Undefined
  // until first compact fires — while context is uncompacted the server can
  // see the full history and handles the countdown from {total} itself (see
  // api/api/sampling/prompt/renderer.py:292). After a compact, the server sees
  // only the summary and would under-count spend; remaining tells it the
  // pre-compact final window that got summarized away. Cumulative across
  // multiple compacts: each subtracts the final context at that compact's
  // trigger point. Loop-local (not on State) to avoid touching the 7 continue
  // sites.
  let taskBudgetRemaining: number | undefined = undefined

  // Snapshot immutable env/statsig/session state once at entry. See QueryConfig
  // for what's included and why feature() gates are intentionally excluded.
  const config = buildQueryConfig()

  // Fired once per user turn — the prompt is invariant across loop iterations,
  // so per-iteration firing would ask sideQuery the same question N times.
  // Consume point polls settledAt (never blocks). `using` disposes on all
  // generator exit paths — see MemoryPrefetch for dispose/telemetry semantics.
  using pendingMemoryPrefetch = startRelevantMemoryPrefetch(
    state.messages,
    state.toolUseContext,
    state.toolUseContext.agentId,
  )

  // Codex account routing: the main thread now uses a lease too, preserving
  // compatibility while sharing the same lease-local failover semantics.
  let registeredMainCodexLease = false
  if (getAPIProvider() === 'openai' && poolManagesCredentials() && !state.toolUseContext.agentId) {
    registerCodexLease({
      ownerId: 'main-thread',
      ownerType: 'main',
      ownerLabel: 'Main thread',
    })
    registeredMainCodexLease = true
  }

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      assertLidWorkAdmission()
      const codeModeHost = state.toolUseContext.codeModeHost
      void retryFailedCodeModePublications(getSessionId()).catch(logError)
      await params.flushTurnReceipts?.()
      const pendingCodeModeMessages = codeModeHost?.takePendingModelMessages(state.messages) ?? []
      if (pendingCodeModeMessages.length) {
        state = { ...state, messages: [...state.messages, ...pendingCodeModeMessages] }
      }
      if (codeModeHost) {
        const context = codeModeHost.consumeContextModifiers(state.toolUseContext)
        if (context !== state.toolUseContext) state = { ...state, toolUseContext: context }
      }
      for (const message of pendingCodeModeMessages) {
        // Detached receipts have their own durable writer. Copy the evidence
        // into this query above, without racing it to publish the same frame.
        if (!params.flushTurnReceipts || !isDetachedCodeModeReceipt(message)) yield message
      }
      const temporaryWorkContext = lidWorkContext()
      const peerContext = isMainThread ? state.toolUseContext.getPeerContext?.(state.messages) : undefined
      const peerGuidance = peerContext?.guidance
      const systemPrompt = temporaryWorkContext || peerGuidance
        ? asSystemPrompt([...baseSystemPrompt, ...(peerGuidance ? [peerGuidance] : []), ...(temporaryWorkContext ? [temporaryWorkContext] : [])])
        : baseSystemPrompt
      // Destructure state at the top of each iteration. toolUseContext alone
    // is reassigned within an iteration (queryTracking, messages updates);
    // the rest are read-only between continue sites.
    let { toolUseContext } = state
    const nextUserContextRevision = getUserContextRevision()
    if (nextUserContextRevision !== userContextRevision) {
      await reloadUserInstructions(nextUserContextRevision)
    }
    if (toolUseContext.persistentClock) {
      toolUseContext = {
        ...toolUseContext,
        persistentClock: undefined,
        options: { ...toolUseContext.options, tools: toolUseContext.options.tools.filter(tool => !isPersistentClockTool(tool.name)) },
      }
    }
    // A runtime refresh can restore the full registry between requests. Remove
    // Script from execution as well as declarations, including for stale calls.
    if (nativeOnly && hasScriptTool(toolUseContext.options.tools)) {
      toolUseContext = {
        ...toolUseContext,
        options: { ...toolUseContext.options, tools: toolUseContext.options.tools.filter(tool => !isNativeScriptTool(tool)) },
      }
    }
    toolUseContext = withUserInstructions(toolUseContext)
    const {
      messages,
      autoCompactTracking,
      maxOutputTokensRecoveryCount,
      codexPartialStreamContinuationCount,
      hasAttemptedReactiveCompact,
      maxOutputTokensOverride,
      pendingToolUseSummary,
      stopHookActive,
      turnCount,
    } = state

    // Read once per iteration: the withhold above and the surface-once decision
    // below must agree, or the same error is yielded twice or never.
    const codexPartialStreamAffordsContinuation =
      codexPartialStreamContinuationCount <
      CODEX_PARTIAL_STREAM_CONTINUATION_LIMIT

    // Skill discovery prefetch — per-iteration (uses findWritePivot guard
    // that returns early on non-write iterations). Discovery runs while the
    // model streams and tools execute; awaited post-tools alongside the
    // memory prefetch consume. Replaces the blocking assistant_turn path
    // that ran inside getAttachmentMessages (97% of those calls found
    // nothing in prod). Turn-0 user-input discovery still blocks in
    // userInputAttachments — that's the one signal where there's no prior
    // work to hide under.
    const pendingSkillPrefetch = skillPrefetch?.startSkillDiscoveryPrefetch(
      null,
      messages,
      toolUseContext,
    )

    yield { type: 'stream_request_start' }

    queryCheckpoint('query_fn_entry')

    // Record query start for headless latency tracking (skip for subagents)
    if (!toolUseContext.agentId) {
      headlessProfilerCheckpoint('query_started')
    }

    // Initialize or increment query chain tracking
    const queryTracking = toolUseContext.queryTracking
      ? {
          chainId: toolUseContext.queryTracking.chainId,
          depth: toolUseContext.queryTracking.depth + 1,
        }
      : {
          chainId: deps.uuid(),
          depth: 0,
        }

    const queryChainIdForAnalytics =
      queryTracking.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS

    toolUseContext = {
      ...toolUseContext,
      queryTracking,
      // Replaces any run inherited from a parent context, so a subagent's
      // cua-driver use is stopped when the subagent's own run ends.
      cuaDriverRun,
    }

    let messagesForQuery = [...getMessagesAfterCompactBoundary(messages)]
    let messagesForRefillTracking = messages

    let tracking = autoCompactTracking

    // Enforce per-message budget on aggregate tool result size. Runs BEFORE
    // microcompact — cached MC operates purely by tool_use_id (never inspects
    // content), so content replacement is invisible to it and the two compose
    // cleanly. No-ops when contentReplacementState is undefined (feature off).
    // Persist only for querySources that read records back on resume: agentId
    // routes to sidechain file (AgentTool resume) or session file (/resume).
    // Ephemeral runForkedAgent callers (agent_summary etc.) don't persist.
    const persistReplacements =
      querySource.startsWith('agent:') ||
      querySource.startsWith('repl_main_thread')
    messagesForQuery = await applyToolResultBudget(
      messagesForQuery,
      toolUseContext.contentReplacementState,
      persistReplacements
        ? records =>
            void recordContentReplacement(
              records,
              toolUseContext.agentId,
            ).catch(logError)
        : undefined,
      new Set(
        toolUseContext.options.tools
          .filter(t => !Number.isFinite(t.maxResultSizeChars))
          .map(t => t.name),
      ),
    )

    // Apply snip before microcompact (both may run — they are not mutually exclusive).
    // snipTokensFreed feeds preRequestTokensFreed below (combined with what
    // microcompact freed) so autocompact's threshold check reflects what snip
    // removed; tokenCountWithEstimation alone can't see it (reads usage from
    // the protected-tail assistant, which survives snip unchanged).
    let snipTokensFreed = 0
    if (feature('HISTORY_SNIP')) {
      queryCheckpoint('query_snip_start')
      const snipResult = snipModule!.snipCompactIfNeeded(messagesForQuery)
      messagesForQuery = snipResult.messages
      snipTokensFreed = snipResult.tokensFreed
      if (snipResult.boundaryMessage) {
        yield snipResult.boundaryMessage
      }
      queryCheckpoint('query_snip_end')
    }

    // Apply microcompact before autocompact
    queryCheckpoint('query_microcompact_start')
    const microcompactResult = await deps.microcompact(
      messagesForQuery,
      toolUseContext,
      querySource,
    )
    messagesForQuery = microcompactResult.messages
    // For cached microcompact (cache editing), defer boundary message until after
    // the API response so we can use actual cache_deleted_input_tokens.
    // Gated behind feature() so the string is eliminated from external builds.
    const pendingCacheEdits = feature('CACHED_MICROCOMPACT')
      ? microcompactResult.compactionInfo?.pendingCacheEdits
      : undefined
    queryCheckpoint('query_microcompact_end')

    // Microcompact reports only savings still priced by a stale server anchor.
    // A post-clear anchor or a rough estimate already prices the smaller array.
    const preRequestTokensFreed =
      snipTokensFreed + (microcompactResult.tokensFreed ?? 0)

    // Project the collapsed context view and maybe commit more collapses.
    // Runs BEFORE autocompact so that if collapse gets us under the
    // autocompact threshold, autocompact is a no-op and we keep granular
    // context instead of a single summary.
    //
    // Nothing is yielded — the collapsed view is a read-time projection
    // over the REPL's full history. Summary messages live in the collapse
    // store, not the REPL array. This is what makes collapses persist
    // across turns: projectView() replays the commit log on every entry.
    // Within a turn, the view flows forward via state.messages at the
    // continue site (query.ts:1192), and the next projectView() no-ops
    // because the archived messages are already gone from its input.
    if (feature('CONTEXT_COLLAPSE') && contextCollapse) {
      const collapseResult = await contextCollapse.applyCollapsesIfNeeded(
        messagesForQuery,
        toolUseContext,
        querySource,
      )
      messagesForQuery = collapseResult.messages
    }

    const appState = toolUseContext.getAppState()
    const permissionMode = appState.toolPermissionContext.mode
    // Reapplying plan-mode selection to a compact fork's shorter transcript
    // can switch away from a model its caller already resolved.
    let currentModel =
      querySource === 'compact' && toolUseContext.options.compactModelIsResolved
        ? toolUseContext.options.mainLoopModel
        : getRuntimeMainLoopModel({
            permissionMode,
            mainLoopModel: toolUseContext.options.mainLoopModel,
            exceeds200kTokens:
              permissionMode === 'plan' &&
              doesMostRecentAssistantMessageExceed200k(messagesForQuery),
          })
    let currentProvider = resolveRequestProvider(
      currentModel,
      toolUseContext.options.mainLoopProvider,
    )

    // Compaction budgets and summary requests must use the model selected for
    // this iteration. Keep the user's configured base model on the durable
    // context so leaving plan mode restores it naturally.
    const compactionToolUseContext: ToolUseContext = {
      ...toolUseContext,
      options: {
        ...toolUseContext.options,
        mainLoopModel: currentModel,
        mainLoopProvider: currentProvider,
        compactModelIsResolved: true,
      },
    }

    const compactPreparation = isMainThread && !toolUseContext.agentId
      ? params.compactPreparation : undefined
    const compactionInput = {
      systemPrompt, userContext, systemContext,
      toolUseContext: compactionToolUseContext,
      forkContextMessages: messagesForQuery,
      compactPreparation,
      persistentTools: !!params.persistentTurn && !!persistentProfile(currentProvider, currentModel) &&
        !persistentSettingsConflict() && toolUseContext.options.thinkingConfig.type !== 'disabled',
    }
    compactPreparation?.check(compactionInput)
    queryCheckpoint('query_autocompact_start')
    const { compactionResult, consecutiveFailures, rapidRefillBlocked } = await deps.autocompact(
      messagesForQuery,
      compactionToolUseContext,
      compactionInput,
      querySource,
      tracking,
      preRequestTokensFreed,
      messagesForRefillTracking,
    )
    queryCheckpoint('query_autocompact_end')

    if (rapidRefillBlocked) {
      compactPreparation?.discard('rapid_refill')
      yield createAssistantAPIErrorMessage({ content: RAPID_REFILL_MESSAGE, error: 'invalid_request' })
      return { reason: 'blocking_limit' }
    }

    if (compactionResult) {
      compactPreparation?.discard('compacted')
      const {
        preCompactTokenCount,
        postCompactTokenCount,
        truePostCompactTokenCount,
        compactionUsage,
      } = compactionResult

      logEvent('tengu_auto_compact_succeeded', {
        originalMessageCount: messages.length,
        compactedMessageCount:
          compactionResult.summaryMessages.length +
          (compactionResult.messagesToKeep?.length ?? 0) +
          compactionResult.attachments.length +
          compactionResult.hookResults.length,
        preCompactTokenCount,
        postCompactTokenCount,
        truePostCompactTokenCount,
        compactionInputTokens: compactionUsage?.input_tokens,
        compactionOutputTokens: compactionUsage?.output_tokens,
        compactionCacheReadTokens:
          compactionUsage?.cache_read_input_tokens ?? 0,
        compactionCacheCreationTokens:
          compactionUsage?.cache_creation_input_tokens ?? 0,
        compactionTotalTokens: compactionUsage
          ? compactionUsage.input_tokens +
            (compactionUsage.cache_creation_input_tokens ?? 0) +
            (compactionUsage.cache_read_input_tokens ?? 0) +
            compactionUsage.output_tokens
          : 0,

        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })

      // task_budget: capture pre-compact final context window before
      // messagesForQuery is replaced with postCompactMessages below.
      // iterations[-1] is the authoritative final window (post server tool
      // loops); see #304930.
      if (params.taskBudget) {
        const preCompactContext =
          finalContextTokensFromLastResponse(messagesForQuery)
        taskBudgetRemaining = Math.max(
          0,
          (taskBudgetRemaining ?? params.taskBudget.total) - preCompactContext,
        )
      }

      // Reset on every compact so turnCounter/turnId reflect the MOST RECENT
      // compact. recompactionInfo (autoCompact.ts:190) already captured the
      // old values for turnsSincePreviousCompact/previousCompactTurnId before
      // the call, so this reset doesn't lose those.
      tracking = {
        compacted: true,
        turnId: deps.uuid(),
        turnCounter: 0,
        consecutiveFailures: 0,
      }
      setPersistedAutoCompactConsecutiveFailures(toolUseContext, 0)

      const postCompactMessages = buildPostCompactMessages(compactionResult)

      for (const message of postCompactMessages) {
        yield message
      }

      // Continue on with the current query call using the post compact messages
      messagesForQuery = postCompactMessages
      messagesForRefillTracking = postCompactMessages
      if (isMainThread) {
        // Compaction clears the instruction caches. This iteration sends the
        // summary immediately, so refresh the snapshot before the next request.
        await reloadUserInstructions(getUserContextRevision())
        toolUseContext = withUserInstructions(toolUseContext)
      }
    } else if (consecutiveFailures !== undefined) {
      // Autocompact failed — propagate failure count so the circuit breaker
      // can stop retrying on the next iteration.
      tracking = {
        ...(tracking ?? { compacted: false, turnId: '', turnCounter: 0 }),
        consecutiveFailures,
      }
      setPersistedAutoCompactConsecutiveFailures(
        toolUseContext,
        consecutiveFailures,
      )
    }

    if (codeModeHost?.hasPendingContextModifiers) {
      state = { ...state, messages: messagesForQuery, toolUseContext, autoCompactTracking: tracking }
      continue
    }
    const requiredCodeModeMessages = codeModeHost?.missingRequiredModelMessages(messagesForQuery) ?? []
    if (requiredCodeModeMessages.length) {
      const existing = new Set(state.messages.map(message => message.uuid))
      for (const message of requiredCodeModeMessages) if (!existing.has(message.uuid)) yield message
      messagesForQuery = [...messagesForQuery, ...requiredCodeModeMessages]
    }
    //TODO: no need to set toolUseContext.messages during set-up since it is updated here
    toolUseContext = {
      ...toolUseContext,
      messages: messagesForQuery,
      authoringWorkspace: getOriginalCwd(),
    }

    const assistantMessages: AssistantMessage[] = []
    const continuedWorkerAnswer = () => toolUseContext.agentId
      ? [...(state.workerAnswerPrefix ?? []), ...assistantMessages.flatMap(workerAnswerText)]
      : undefined
    const executable = toolUseContext.options.tools
    const scriptFirst = (params.compactFromMain?.scriptHost ||
      (!!codeModeHost && (!toolUseContext.agentId || toolUseContext.inheritCodeMode === true))) &&
      appState.codeModePreference?.sessionId === getSessionId() && appState.codeModePreference.enabled && hasScriptTool(executable)
    toolUseContext.scriptFirstFileEdits = scriptFirst
    // A tool_use block schedules execution and a subsequent model round.
    // The provider's stop_reason is insufficient to detect tool calls.
    const toolUseBlocks: ToolUseBlock[] = []
    let pollRequestStartedAt: number | undefined
    let pollCacheTtl: '1h' | undefined
    if (executable.some(tool => tool.name === POLL_TOOL_NAME && !tool.mcpInfo && !tool.isMcp)) {
      if (scriptFirst) {
        const agentId = toolUseContext.agentId
        toolUseContext.codeModePoll = {
          hasQueuedInput: () => eligibleQueuedCommands(agentId, true).some(cmd => cmd.mode === 'prompt'),
          getQueuedEvent: () => {
            const first = eligibleQueuedCommands(agentId, true)[0]
            if (first) return first.mode === 'prompt' ? 'input' : 'notification'
            return undefined
          },
          getQuietWaitMs: () => getPollQuietWaitMs(pollCacheTtl, pollRequestStartedAt),
          getEarlierScriptCalls: pollCallId => {
            const pollIndex = toolUseBlocks.findIndex(block => block.id === pollCallId)
            return pollIndex < 0 ? [] : toolUseBlocks.slice(0, pollIndex)
              .filter(block => block.name === REPL_TOOL_NAME).map(block => block.id)
          },
        }
      } else {
        toolUseContext.options = {
          ...toolUseContext.options,
          tools: executable.filter(tool => tool.name !== POLL_TOOL_NAME || tool.isMcp || tool.mcpInfo),
        }
        toolUseContext.codeModePoll = undefined
      }
    }
    const visibleTools = codeModeModelTools(toolUseContext, scriptFirst)
    const modelTools = peerContext?.loadTools ? withActivePeerTools(visibleTools) : visibleTools
    let requestTools = modelTools
    let attemptOutputEscaped = false
    const toolResults: Message[] = []
    const virtualCalls = new Map<string, AssistantMessage>()
    let shouldPreventContinuation = false
    // Keep authenticated permission evidence for the next review without
    // putting the rest of the Script audit in the working conversation.
    function retainToolOutput(message: Message): void {
      if (message.type === 'attachment') {
        shouldPreventContinuation ||= message.attachment.type === 'hook_stopped_continuation'
        toolResults.push(message)
      } else if (isSystemLocalCommandMessage(message)) {
        toolResults.push(message)
      } else if (message.type === 'assistant' && message.isVirtual && message.codeMode) {
        virtualCalls.set(message.uuid, message)
      } else if (message.type === 'user') {
        if (!message.isVirtual && !message.codeMode) {
          toolResults.push(message)
        } else if (message.sourceToolAssistantUUID) {
          const call = virtualCalls.get(message.sourceToolAssistantUUID)
          if (call) {
            virtualCalls.delete(call.uuid)
            if (message.permissionDecision) toolResults.push(call, message)
          }
        }
      }
    }
    let needsFollowUp = false
    let providerStopReason: AssistantMessage['message']['stop_reason'] | undefined
    let providerCompletedResponse = false
    let codexToolCallIssue: unknown

    queryCheckpoint('query_setup_start')
    const streamingAdmission = config.gates.streamingToolExecution ? 'legacy' : 'independent_reads'
    let streamingToolExecutor: StreamingToolExecutor | null = null
    let interruptedProviderToolStream = false
    let withheldProviderToolStreamError: AssistantMessage | undefined
    let pendingProviderOutputLimit: AssistantMessage | undefined
    const isCompletedCodexToolResponse = () => currentProvider === 'openai' && !interruptedProviderToolStream &&
      (providerStopReason === undefined
        ? assistantMessages.at(-1)?.message.stop_reason === 'tool_use'
        : providerCompletedResponse && providerStopReason === 'tool_use')
    const baseToolUseContext = toolUseContext

    queryCheckpoint('query_setup_end')

    // Create fetch wrapper once per query session to avoid memory retention.
    // Each call to createDumpPromptsFetch creates a closure that captures the request body.
    // Creating it once means only the latest request body is retained (~700KB),
    // instead of all request bodies from the session (~500MB for long sessions).
    // Note: agentId is effectively constant during a query() call - it only changes
    // between queries (e.g., /clear command or session resume).
    const dumpPromptsFetch = config.gates.isAnt
      ? createDumpPromptsFetch(toolUseContext.agentId ?? config.sessionId)
      : undefined

    // Block if we've hit the hard blocking limit (only applies when auto-compact is OFF)
    // This reserves space so users can still run /compact manually
    // Skip this check if compaction just happened - the compaction result is already
    // validated to be under the threshold, and tokenCountWithEstimation would use
    // stale input_tokens from kept messages that reflect pre-compaction context size.
    // Same staleness applies to snip and time-based microcompact: subtract
    // preRequestTokensFreed (otherwise we'd
    // falsely block in the window where snip brought us under autocompact threshold
    // but the stale usage is still above blocking limit — before this PR that
    // window never existed because autocompact always fired on the stale count).
    // Also skip for compact/session_memory queries — these are forked agents that
    // inherit the full conversation and would deadlock if blocked here (the compact
    // agent needs to run to REDUCE the token count).
    // Also skip when reactive compact is enabled and automatic compaction is
    // allowed — the preempt's synthetic error returns before the API call,
    // so reactive compact would never see a prompt-too-long to react to.
    // Widened to walrus so RC can act as fallback when proactive fails.
    //
    // Same skip for context-collapse: its recoverFromOverflow drains
    // staged collapses on a REAL API 413, then falls through to
    // reactiveCompact. A synthetic preempt here would return before the
    // API call and starve both recovery paths. The isAutoCompactEnabled()
    // conjunct preserves the user's explicit "no automatic anything"
    // config — if they set DISABLE_AUTO_COMPACT, they get the preempt.
    let collapseOwnsIt = false
    if (feature('CONTEXT_COLLAPSE')) {
      collapseOwnsIt =
        (contextCollapse?.isContextCollapseEnabled() ?? false) &&
        isAutoCompactEnabled()
    }
    // Hoist media-recovery gate once per turn. Withholding (inside the
    // stream loop) and recovery (after) must agree; CACHED_MAY_BE_STALE can
    // flip during the 5-30s stream, and withhold-without-recover would eat
    // the message. PTL doesn't hoist because its withholding is ungated —
    // it predates the experiment and is already the control-arm baseline.
    const mediaRecoveryEnabled =
      reactiveCompact?.isReactiveCompactEnabled() ?? false
    const codingPrompt = usesScriptForCodingTools(modelTools)
      ? withScriptFirstToolGuidance(systemPrompt, currentProvider === 'openai')
      : systemPrompt
    const requestSystemPrompt = withHarnessFeedback(codingPrompt)
    if (
      !compactionResult &&
      querySource !== 'compact' &&
      querySource !== 'session_memory' &&
      !(
        reactiveCompact?.isReactiveCompactEnabled() && isAutoCompactEnabled()
      ) &&
      !collapseOwnsIt
    ) {
      // Same measurement autocompact uses: when no usage anchor survives (a
      // gpt→claude switch invalidates one), the count falls back to a rough
      // estimate whose 20K non-message floor undershoots a heavy tool block.
      const nonMessageOverheadTokens = await measureNonMessageOverheadTokens({
        model: currentModel,
        toolUseContext,
        systemPrompt: requestSystemPrompt,
        userContext,
        systemContext,
      })
      const { isAtBlockingLimit } = calculateTokenWarningState(
        tokenCountWithEstimation(
          messagesForQuery,
          currentModel,
          nonMessageOverheadTokens,
          preRequestTokensFreed,
        ),
        currentModel,
      )
      if (isAtBlockingLimit) {
        yield createAssistantAPIErrorMessage({
          content: PROMPT_TOO_LONG_ERROR_MESSAGE,
          error: 'invalid_request',
        })
        return { reason: 'blocking_limit' }
      }
    }

    let instructionAssembly:
      | ReturnType<typeof buildProviderInstructionAssembly>
      | undefined

    let attemptWithFallback = true
    let localAgentRequestId: string | undefined
    let requestController: AbortController | undefined
    let urgentRequestCut = false
    let finishModelRequest = () => {}
    let submittedLocalAgentMessageIds: string[] = []
    let confirmedLocalAgentMessageIds = false

    queryCheckpoint('query_api_loop_start')
    try {
      while (attemptWithFallback) {
        attemptWithFallback = false
        let providerStreamReturned = false
        try {
          const turn = params.persistentTurn
          const profile = turn?.sessionId === getSessionId() && isMainThread && !baseToolUseContext.agentId
            ? persistentProfile(currentProvider, currentModel)
            : undefined
          const turnClockTools = profile || params.compactFromMain?.persistentTools ? getPersistentClockTools() : []
          const clockTools = filterToolsByDenyRules(turnClockTools, appState.toolPermissionContext)
          const conflict = !turn ? undefined
            : !profile ? 'the current model or provider does not support it'
            : !validUtc(turn.started) ? 'the turn clock is unavailable'
            : persistentSettingsConflict() || baseToolUseContext.options.thinkingConfig.type === 'disabled'
              ? 'the current effort or thinking settings override it'
              : clockTools.length !== turnClockTools.length ? 'the clock tools are denied'
              : undefined
          const persistentStep = turn && profile && !conflict ? turn.step(profile) : undefined
          if (conflict && !persistentConflictReported) {
            persistentConflictReported = true
            params.onPersistentStatus?.({ until: null, unavailableReason: `Persistent mode is unavailable because ${conflict}.` })
          }
          toolUseContext = persistentStep && turn ? {
            ...baseToolUseContext,
            persistentClock: {
              utcNow: turn.utcNow,
              hasInput: () => eligibleQueuedCommands(undefined, true).length > 0,
              onRest: until => params.onPersistentStatus?.({ until }),
            },
            options: { ...baseToolUseContext.options, tools: [...baseToolUseContext.options.tools, ...clockTools] },
          } : baseToolUseContext
          if (streamingAdmission === 'legacy') {
            streamingToolExecutor = new StreamingToolExecutor(toolUseContext.options.tools, canUseTool, toolUseContext)
          }
          if (toolUseContext.agentId) {
            const agentId = toolUseContext.agentId
            const runId = toolUseContext.agentRunId
            const requestId = deps.uuid()
            localAgentRequestId = requestId
            const controller = createAbortController()
            requestController = controller
            const runSignal = toolUseContext.abortController.signal
            const setTaskState = toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState
            const forwardAbort = () => controller.abort(runSignal.reason)
            const onRequestAbort = () => {
              if (controller.signal.reason !== URGENT_MESSAGE_ABORT_REASON) return
              urgentRequestCut = true
              streamingToolExecutor?.stopUnstartedTools()
              markAgentModelRequestCut(agentId, runId, requestId, setTaskState)
            }
            controller.signal.addEventListener('abort', onRequestAbort, { once: true })
            runSignal.addEventListener('abort', forwardAbort, { once: true })
            if (runSignal.aborted) forwardAbort()
            finishModelRequest = () => {
              clearAgentModelRequest(agentId, runId, requestId, setTaskState)
              runSignal.removeEventListener('abort', forwardAbort)
              controller.signal.removeEventListener('abort', onRequestAbort)
            }
            const admitted = admitAgentModelRequest(agentId, runId, requestId, controller, setTaskState)
            const presentIds = new Set<string>(messagesForQuery.flatMap(message => {
              if (message.type === 'attachment') {
                const attachment = message.attachment as Attachment
                if (attachment.type === 'queued_command' && attachment.source_uuid) return [attachment.source_uuid]
              }
              return message.type === 'user' ? [message.uuid] : []
            }))
            for (const message of admitted) {
              if (presentIds.has(message.id)) continue
              const attachment = createAttachmentMessage(createAgentPendingMessageAttachment(message))
              messagesForQuery.push(attachment)
              presentIds.add(message.id)
              yield attachment
            }
          }
          // Check the actual request transcript after compaction and message
          // admission. A fresh worker or compacted history may lack the date
          // correction even when another conversation already received it.
          for (const correction of await getDateChangeAttachments(messagesForQuery, userContext)) {
            const attachment = createAttachmentMessage(correction)
            messagesForQuery.push(attachment)
            yield attachment
          }
          if (scriptFirst) {
            const update = codeModeServerUpdate(toolUseContext, messagesForQuery)
            if (update) {
              const attachment = createAttachmentMessage(update)
              messagesForQuery.push(attachment)
              yield attachment
            }
          }
          // Use the same MCP generation as this request's tool pool, after
          // any compaction and turn-to-turn runtime refresh.
          const connectorUpdates = [
            ...getDeferredToolsDeltaAttachment(
              modelTools,
              currentModel,
              messagesForQuery,
              { callSite: toolUseContext.agentId ? 'attachments_subagent' : 'attachments_main', querySource },
              currentProvider,
            ),
            ...getMcpInstructionsDeltaAttachment(
              toolUseContext.options.mcpClients,
              toolUseContext.options.tools,
              currentModel,
              messagesForQuery,
            ),
          ]
          for (const update of connectorUpdates) {
            const attachment = createAttachmentMessage(update)
            messagesForQuery.push(attachment)
            yield attachment
          }
          instructionAssembly = buildProviderInstructionAssembly({
            provider: currentProvider,
            messages: messagesForQuery,
            systemPrompt: requestSystemPrompt,
            userContext,
            systemContext,
          })
          if (toolUseContext.agentId && localAgentRequestId && !requestController?.signal.aborted) {
            // Only rebind receipts whose instruction survived request preparation.
            const submittedAgain = codexCorrectionReceiptIds && new Set(messagesForQuery.flatMap(message => {
              if (message.type !== 'attachment') return []
              const attachment = message.attachment as Attachment
              return attachment.type === 'queued_command' && attachment.source_uuid &&
                codexCorrectionReceiptIds?.has(attachment.source_uuid) ? [attachment.source_uuid] : []
            }))
            submittedLocalAgentMessageIds = submitPreparedAgentMessages(
              toolUseContext.agentId,
              toolUseContext.agentRunId,
              localAgentRequestId,
              toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
              submittedAgain,
            )
          }

          let pendingStreamingFallback = false
          let didStreamingFallback = false
          let backgroundOutputsSeen = false
          if (interruptedTools.blocked) {
            const error = new Error(UNRESOLVED_TOOL_MESSAGE)
            yield createAssistantAPIErrorMessage({ content: error.message })
            return { reason: 'model_error', error }
          }
          queryCheckpoint('query_api_streaming_start')
          if (toolUseContext.codeModePoll) {
            pollRequestStartedAt = performance.now()
            // Codex's adapter does not send an explicit TTL. Use the short
            // window when the route cannot establish a one-hour cache.
            pollCacheTtl = currentProvider !== 'openai' && getPromptCachingEnabled(currentModel)
              ? getCacheControl({ querySource }).ttl
              : undefined
          }
          const modelSignal = requestController?.signal ?? toolUseContext.abortController.signal
          if (!modelSignal.aborted && !queuedInputAdmitted) params.onProviderInterruptible?.(true)
          requestTools = (persistentStep || params.compactFromMain?.persistentTools) &&
            !modelTools.some(tool => isPersistentClockTool(tool.name))
            ? [...modelTools, ...clockTools] : modelTools
          for await (const message of modelSignal.aborted ? [] : deps.callModel({
            messages: instructionAssembly.messages,
            systemPrompt: instructionAssembly.systemPrompt,
            openAIInstructionAssembly: instructionAssembly.openAIInstructionAssembly,
            thinkingConfig: toolUseContext.options.thinkingConfig,
            tools: requestTools,
            signal: modelSignal,
            options: {
              async getToolPermissionContext() {
                const appState = toolUseContext.getAppState()
                return appState.toolPermissionContext
              },
              model: currentModel,
              provider: currentProvider,
              ...(config.gates.fastModeEnabled && {
                fastMode: appState.fastMode,
              }),
              toolChoice: undefined,
              isNonInteractiveSession:
                toolUseContext.options.isNonInteractiveSession,
              fallbackModel,
              onStreamInterrupted: () => {
                interruptedProviderToolStream = true
                streamingToolExecutor?.stopUnstartedTools('stream_interrupted')
              },
              onStreamingFallback: () => {
                if (!toolUseContext.agentId && toolUseContext.turnHandoff?.requested) {
                  toolUseContext.turnHandoff.invalidate()
                  throw new Error('Response stream failed during workspace handoff')
                }
                if (attemptOutputEscaped) {
                  streamingToolExecutor?.stopUnstartedTools('stream_interrupted')
                  throw new Error('The response stopped after work began. Check the results before continuing.')
                }
                pendingStreamingFallback = didStreamingFallback = true
              },
              querySource,
              agents: toolUseContext.options.agentDefinitions.activeAgents,
              allowedAgentTypes:
                toolUseContext.options.agentDefinitions.allowedAgentTypes,
              hasAppendSystemPrompt:
                !!toolUseContext.options.appendSystemPrompt,
              maxOutputTokensOverride,
              fetchOverride: dumpPromptsFetch,
              mcpTools: appState.mcp.tools,
              hasPendingMcpServers: toolUseContext.options.mcpClients?.some(
                c => c.type === 'pending',
              ),
              queryTracking,
              effortValue: appState.effortValue,
              codexEffortUpdates: !toolUseContext.agentId && isMainThread,
              compactFromMain: !!params.compactFromMain,
              persistentStep,
              advisorModel: appState.advisorModel,
              skipCacheWrite,
              outputFormat,
              agentId: toolUseContext.agentId,
              workerConversation: toolUseContext.agentId !== undefined,
              addNotification: toolUseContext.addNotification,
              onCodexAccountSwitch: toolUseContext.onChangeAPIKey,
              ...(params.taskBudget && {
                taskBudget: {
                  total: params.taskBudget.total,
                  ...(taskBudgetRemaining !== undefined && {
                    remaining: taskBudgetRemaining,
                  }),
                },
              }),
            },
          })) {
            if (message.type === 'assistant' ||
                (message.type === 'stream_event' &&
                  ((message.event as { type?: string }).type === 'content_block_start' ||
                   (message.event as { type?: string }).type === 'content_block_delta'))) {
              attemptOutputEscaped = true
            }
            // We won't use the tool_calls from the first attempt
            // We could.. but then we'd have to merge assistant messages
            // with different ids and double up on full the tool_results
            if (pendingStreamingFallback) {
              pendingStreamingFallback = false
              // Yield tombstones for orphaned messages so they're removed from UI and transcript.
              // These partial messages (especially thinking blocks) have invalid signatures
              // that would cause "thinking blocks cannot be modified" API errors.
              for (const msg of assistantMessages) {
                yield { type: 'tombstone' as const, message: msg }
              }
              logEvent('tengu_orphaned_messages_tombstoned', {
                orphanedMessageCount: assistantMessages.length,
                queryChainId: queryChainIdForAnalytics,
                queryDepth: queryTracking.depth,
              })

              assistantMessages.length = 0
              toolResults.length = 0
              virtualCalls.clear()
              shouldPreventContinuation = false
              toolUseBlocks.length = 0
              needsFollowUp = false
              providerStopReason = undefined
              providerCompletedResponse = false
              codexToolCallIssue = undefined
              interruptedProviderToolStream = false
              withheldProviderToolStreamError = undefined
              pendingProviderOutputLimit = undefined

              // Discard pending results from the failed streaming attempt and create
              // a fresh executor. This prevents orphan tool_results (with old tool_use_ids)
              // from being yielded after the fallback response arrives.
              streamingToolExecutor?.discard()
              streamingToolExecutor = streamingAdmission === 'legacy'
                ? new StreamingToolExecutor(toolUseContext.options.tools, canUseTool, toolUseContext)
                : null
            }
            // Backfill tool_use inputs on a cloned message before yield so
            // SDK stream output and transcript serialization see legacy/derived
            // fields. The original `message` is left untouched for
            // assistantMessages.push below — it flows back to the API and
            // mutating it would break prompt caching (byte mismatch).
            let yieldMessage: typeof message = message
            if (message.type === 'assistant') {
              if (params.onProviderInterruptible && message.message.content.some(block => block.type === 'tool_use')) {
                params.onProviderInterruptible(false)
              }
              let clonedContent: typeof message.message.content | undefined
              for (let i = 0; i < message.message.content.length; i++) {
                const block = message.message.content[i]!
                if (
                  block.type === 'tool_use' &&
                  typeof block.input === 'object' &&
                  block.input !== null
                ) {
                  const tool = findToolByName(
                    toolUseContext.options.tools,
                    block.name,
                  )
                  if (tool?.backfillObservableInput) {
                    const originalInput = block.input as Record<string, unknown>
                    const inputCopy = { ...originalInput }
                    tool.backfillObservableInput(inputCopy)
                    // Only yield a clone when backfill ADDED fields; skip if
                    // it only OVERWROTE existing ones (e.g. file tools
                    // expanding file_path). Overwrites change the serialized
                    // transcript and break VCR fixture hashes on resume,
                    // while adding nothing the SDK stream needs — hooks get
                    // the expanded path via toolExecution.ts separately.
                    const addedFields = Object.keys(inputCopy).some(
                      k => !(k in originalInput),
                    )
                    if (addedFields) {
                      clonedContent ??= [...message.message.content]
                      clonedContent[i] = { ...block, input: inputCopy }
                    }
                  }
                }
              }
              if (clonedContent) {
                yieldMessage = {
                  ...message,
                  message: { ...message.message, content: clonedContent },
                }
              }
            }
            // Withhold recoverable errors (prompt-too-long, max-output-tokens)
            // until we know whether recovery (collapse drain / reactive
            // compact / truncation retry) can succeed. Still pushed to
            // assistantMessages so the recovery checks below find them.
            // Either subsystem's withhold is sufficient — they're
            // independent so turning one off doesn't break the other's
            // recovery path.
            //
            // feature() only works in if/ternary conditions (bun:bundle
            // tree-shaking constraint), so the collapse check is nested
            // rather than composed.
            let withheld = false
            if (feature('CONTEXT_COLLAPSE')) {
              if (
                contextCollapse?.isWithheldPromptTooLong(
                  message,
                  isPromptTooLongMessage,
                  querySource,
                )
              ) {
                withheld = true
              }
            }
            if (reactiveCompact?.isWithheldPromptTooLong(message)) {
              withheld = true
            }
            if (
              mediaRecoveryEnabled &&
              reactiveCompact?.isWithheldMediaSizeError(message)
            ) {
              withheld = true
            }
            if (isWithheldMaxOutputTokens(message)) {
              withheld = true
            }
            // Withheld only while a continuation is still affordable. Once the
            // budget is spent the error is the outcome, so it surfaces on the
            // normal path instead of being held for a recovery that cannot run.
            if (
              codexPartialStreamAffordsContinuation &&
              getEligibleCodexPartialStreamFailure(message)
            ) {
              withheld = true
            }
            if (!withheld) {
              if (state.workerAnswerPrefix && yieldMessage.type === 'assistant') {
                workerAnswerPrefixes.set(yieldMessage, state.workerAnswerPrefix)
              }
              yield yieldMessage
            }
            const streamEvent = message.type === 'stream_event'
              ? message.event as BetaRawMessageStreamEvent
              : undefined
            if (streamEvent?.type === 'message_start') {
              providerStopReason = null
              providerCompletedResponse = false
              codexToolCallIssue = undefined
            } else if (streamEvent?.type === 'message_delta' && streamEvent.delta.stop_reason) {
              providerStopReason = streamEvent.delta.stop_reason
              codexToolCallIssue = (streamEvent as typeof streamEvent & { codex_tool_call_issue?: unknown }).codex_tool_call_issue
            } else if (streamEvent?.type === 'message_stop') {
              providerCompletedResponse = true
            }
            if (!backgroundOutputsSeen && (
              (message.type === 'assistant' && !message.isApiErrorMessage) ||
              (typeof streamEvent === 'object' && streamEvent !== null && 'type' in streamEvent && streamEvent.type === 'message_start')
            )) {
              backgroundOutputsSeen = true
              codeModeHost?.markBackgroundModelOutputsSeen(messagesForQuery)
              codeModeHost?.markModelContextDelivered(messagesForQuery)
            }
            if (message.type === 'assistant') {
              const assistant = message as AssistantMessage
              assistantMessages.push(assistant)
              if (
                streamingAdmission === 'independent_reads' &&
                currentProvider !== 'openai' &&
                isWithheldMaxOutputTokens(assistant)
              ) {
                // Anthropic emits the limit notice before the closing stream events.
                pendingProviderOutputLimit = assistant
              } else if (assistant.isApiErrorMessage) {
                interruptedProviderToolStream = true
                if (withheld) withheldProviderToolStreamError = assistant
                streamingToolExecutor?.stopUnstartedTools('stream_interrupted')
              }

              // Compact forks keep tool declarations for the cached prefix.
              // Never admit a call to the executor, including early reads and hooks.
              const msgToolUseBlocks = querySource === 'compact' ? [] : assistant.message.content.filter(
                content => content.type === 'tool_use',
              ) as ToolUseBlock[]
              for (const toolBlock of msgToolUseBlocks) {
                const startEarly = !toolUseBlocks.length && !streamingToolExecutor &&
                  !interruptedProviderToolStream && !pendingProviderOutputLimit && !modelSignal.aborted &&
                  StreamingToolExecutor.isEarlyRead(toolUseContext, toolBlock)
                if (startEarly) {
                  streamingToolExecutor = new StreamingToolExecutor(
                    toolUseContext.options.tools, canUseTool, toolUseContext, streamingAdmission,
                  )
                }
                needsFollowUp = true
                toolUseBlocks.push(toolBlock)
                if (streamingAdmission === 'independent_reads' || !toolUseContext.abortController.signal.aborted) {
                  if (toolUseContext.abortController.signal.aborted) {
                    streamingToolExecutor?.stopUnstartedTools('stream_interrupted')
                  }
                  streamingToolExecutor?.addTool(toolBlock, assistant, startEarly)
                }
              }
            }

            if (
              streamingAdmission === 'legacy' &&
              streamingToolExecutor &&
              !toolUseContext.abortController.signal.aborted
            ) {
              for (const result of streamingToolExecutor.getCompletedResults()) {
                if (result.message) {
                  retainToolOutput(result.message)
                  yield result.message
                }
              }
            }
          }
          providerStreamReturned = true
          if (streamingAdmission === 'independent_reads') {
            if (pendingProviderOutputLimit && needsFollowUp) {
              if (
                !interruptedProviderToolStream && !modelSignal.aborted &&
                providerCompletedResponse &&
                (providerStopReason === 'max_tokens' ||
                  providerStopReason === 'model_context_window_exceeded')
              ) {
                // Continue from the completed calls and their results. The synthetic
                // notice is for recovery when there is no tool round to continue from.
                assistantMessages.splice(assistantMessages.indexOf(pendingProviderOutputLimit), 1)
              } else {
                interruptedProviderToolStream = true
                withheldProviderToolStreamError ??= pendingProviderOutputLimit
              }
            }
            if (interruptedProviderToolStream || modelSignal.aborted) {
              streamingToolExecutor?.stopUnstartedTools('stream_interrupted')
            }
            streamingToolExecutor?.finishStream()
          }
          params.onProviderInterruptible?.(false)
          finishModelRequest()
          queryCheckpoint('query_api_streaming_end')
          const completedAssistantMessage = assistantMessages.at(-1)
          if (
            toolUseContext.agentId &&
            submittedLocalAgentMessageIds.length > 0 &&
            !confirmedLocalAgentMessageIds &&
            completedAssistantMessage &&
            !completedAssistantMessage.isApiErrorMessage &&
            (!isCompletedCodexToolResponse() || needsFollowUp) &&
            !urgentRequestCut &&
            !didStreamingFallback &&
            !toolUseContext.abortController.signal.aborted
          ) {
            settleAgentMessageDeliveries(
              toolUseContext.agentId,
              submittedLocalAgentMessageIds,
              toolUseContext.agentRunId,
              'delivered',
              'The provider returned a valid response.',
              toolUseContext.setAppStateForTasks ??
                toolUseContext.setAppState,
            )
            await toolUseContext.onLocalAgentMessagesDelivered?.(
              submittedLocalAgentMessageIds,
            )
            confirmedLocalAgentMessageIds = true
            codexCorrectionReceiptIds = undefined
          }

          // Yield deferred microcompact boundary message using actual API-reported
          // token deletion count instead of client-side estimates.
          // Entire block gated behind feature() so the excluded string
          // is eliminated from external builds.
          if (feature('CACHED_MICROCOMPACT') && pendingCacheEdits) {
            const lastAssistant = assistantMessages.at(-1)
            // The API field is cumulative/sticky across requests, so we
            // subtract the baseline captured before this request to get the delta.
            const usage = lastAssistant?.message.usage
            const cumulativeDeleted = usage
              ? ((usage as unknown as Record<string, number>)
                  .cache_deleted_input_tokens ?? 0)
              : 0
            const deletedTokens = Math.max(
              0,
              cumulativeDeleted - pendingCacheEdits.baselineCacheDeletedTokens,
            )
            if (deletedTokens > 0) {
              yield createMicrocompactBoundaryMessage(
                pendingCacheEdits.trigger,
                0,
                deletedTokens,
                pendingCacheEdits.deletedToolIds,
                [],
              )
            }
          }
        } catch (innerError) {
          params.onProviderInterruptible?.(false)
          if (urgentRequestCut) break
          if (!toolUseContext.agentId && toolUseContext.turnHandoff?.requested) {
            toolUseContext.turnHandoff.invalidate()
            throw innerError
          }
          if (innerError instanceof FallbackTriggeredError && fallbackModel && !attemptOutputEscaped) {
            // Fallback was triggered - switch model and retry
            currentModel = fallbackModel
            currentProvider = resolveRequestProvider(
              fallbackModel,
              toolUseContext.options.mainLoopProvider,
            )
            attemptWithFallback = true

            // Clear assistant messages since we'll retry the entire request
            yield* yieldMissingToolResultBlocks(
              assistantMessages,
              'Model fallback triggered',
            )
            assistantMessages.length = 0
            toolResults.length = 0
            virtualCalls.clear()
            shouldPreventContinuation = false
            toolUseBlocks.length = 0
            needsFollowUp = false
            providerStopReason = undefined
            providerCompletedResponse = false
            codexToolCallIssue = undefined
            interruptedProviderToolStream = false
            withheldProviderToolStreamError = undefined
            pendingProviderOutputLimit = undefined

            streamingToolExecutor?.discard()
            streamingToolExecutor = null

            // Update tool use context with new model
            baseToolUseContext.options.mainLoopModel = fallbackModel

            // Thinking signatures are model-bound: replaying a protected-thinking
            // block (e.g. capybara) to an unprotected fallback (e.g. opus) 400s.
            // Strip before retry so the fallback model gets clean history.
            if (process.env.USER_TYPE === 'ant') {
              messagesForQuery = stripSignatureBlocks(messagesForQuery)
            }

            // Log the fallback event
            logEvent('tengu_model_fallback_triggered', {
              original_model:
                innerError.originalModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              fallback_model:
                fallbackModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              entrypoint:
                'cli' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              queryChainId: queryChainIdForAnalytics,
              queryDepth: queryTracking.depth,
            })

            // Yield system message about fallback — use 'warning' level so
            // users see the notification without needing verbose mode
            yield createSystemMessage(
              `Switched to ${renderModelName(innerError.fallbackModel)} due to high demand for ${renderModelName(innerError.originalModel)}`,
              'warning',
            )

            continue
          }
          throw innerError
        } finally {
          if (streamingAdmission === 'independent_reads' && !providerStreamReturned) {
            streamingToolExecutor?.stopUnstartedTools('stream_interrupted')
          }
          params.onProviderInterruptible?.(false)
          finishModelRequest()
        }
      }
    } catch (error) {
      if (!toolUseContext.agentId && toolUseContext.turnHandoff?.requested) {
        toolUseContext.turnHandoff.invalidate()
        if (streamingToolExecutor) {
          streamingToolExecutor.stopUnstartedTools('stream_interrupted')
          const settled = yield* settleInterruptedTools(
            streamingToolExecutor.getRemainingResults(), interruptedTools,
            toolUseContext.abortController.signal,
            () => toolUseContext.abortController.abort('Interrupted tools cancelled'),
          )
          if (!settled) yield createAssistantAPIErrorMessage({ content: UNRESOLVED_TOOL_MESSAGE })
        }
        return { reason: 'handoff_failed' }
      }
      if (toolUseContext.agentId) {
        settleAgentMessagesForRun(
          toolUseContext.agentId,
          toolUseContext.agentRunId,
          'undelivered',
          submittedLocalAgentMessageIds.length > 0
            ? 'The request failed after submission.'
            : 'The request could not be prepared.',
          toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
        )
      }
      logError(error)
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      logEvent('tengu_query_error', {
        assistantMessages: assistantMessages.length,
        toolUses: assistantMessages.flatMap(_ =>
          _.message.content.filter(content => content.type === 'tool_use'),
        ).length,

        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })

      // Handle image size/resize errors with user-friendly messages
      if (
        error instanceof ImageSizeError ||
        error instanceof ImageResizeError
      ) {
        yield createAssistantAPIErrorMessage({
          content: error.message,
        })
        return { reason: 'image_error' }
      }

      // Generally queryModelWithStreaming should not throw errors but instead
      // yield them as synthetic assistant messages. However if it does throw
      // due to a bug, we may end up in a state where we have already emitted
      // a tool_use block but will stop before emitting the tool_result.
      // Show the provider failure before waiting for effects to settle. The
      // effects stay owned if the foreground settlement deadline expires.
      yield createAssistantAPIErrorMessage({ content: errorMessage })
      if (streamingToolExecutor) {
        streamingToolExecutor.stopUnstartedTools('stream_interrupted')
        const settled = yield* settleInterruptedTools(
          streamingToolExecutor.getRemainingResults(), interruptedTools,
          toolUseContext.abortController.signal,
          () => toolUseContext.abortController.abort('Interrupted tools cancelled'),
        )
        if (!settled) {
          yield createAssistantAPIErrorMessage({ content: UNRESOLVED_TOOL_MESSAGE })
        }
      } else {
        yield* yieldMissingToolResultBlocks(assistantMessages, errorMessage)
      }

      // To help track down bugs, log loudly for ants
      logAntError('Query error', error)
      return { reason: 'model_error', error }
    }

    if (urgentRequestCut) {
      let continuedContext = toolUseContext
      if (streamingToolExecutor) {
        streamingToolExecutor.stopUnstartedTools()
        for await (const update of streamingToolExecutor.getRemainingResults()) {
          if (update.message) {
            retainToolOutput(update.message)
            yield update.message
          }
          if (update.newContext) continuedContext = update.newContext
        }
      } else {
        for (const result of yieldMissingToolResultBlocks(
          assistantMessages, 'Not run: an urgent message changed the next step.',
        )) {
          yield result
          toolResults.push(result)
        }
      }
      // TaskStop owns the run signal even when its abort follows the request cut.
      if (!toolUseContext.abortController.signal.aborted) {
        state = {
          ...state,
          messages: [...messagesForQuery, ...assistantMessages, ...toolResults],
          toolUseContext: continuedContext,
          autoCompactTracking: tracking,
          transition: { reason: 'urgent_message' },
        }
        continue
      }
    }

    // Execute post-sampling hooks after model response is complete
    if (assistantMessages.length > 0 && instructionAssembly) {
      void executePostSamplingHooks(
        [...messagesForQuery, ...assistantMessages],
        systemPrompt,
        userContext,
        systemContext,
        toolUseContext,
        querySource,
        instructionAssembly.openAIInstructionAssembly,
      )
    }

    // We need to handle a streaming abort before anything else.
    // Settle an accepted streamed exchange before any recovery/auxiliary call.
    if (!toolUseContext.agentId && toolUseContext.turnHandoff?.requested) {
      if (streamingToolExecutor) {
        for await (const update of streamingToolExecutor.getRemainingResults()) {
          if (update.message) {
            retainToolOutput(update.message)
            yield update.message
          }
        }
      }
      if (getAcceptedHandoff(toolUseContext) || !toolUseContext.turnHandoff.isValid) {
        if (assistantMessages.some(m => m.isApiErrorMessage)) toolUseContext.turnHandoff.invalidate()
        return { reason: toolUseContext.turnHandoff.isValid ? 'handoff' : 'handoff_failed' }
      }
    }

    // When using streamingToolExecutor, we must consume getRemainingResults() so the
    // executor can generate synthetic tool_result blocks for queued/in-progress tools.
    // Without this, tool_use blocks would lack matching tool_result blocks.
    if (toolUseContext.abortController.signal.aborted) {
      if (streamingToolExecutor) {
        if (toolUseContext.abortController.signal.reason === 'terminal_handoff') {
          for await (const update of streamingToolExecutor.getRemainingResults()) {
            if (update.message) yield update.message
          }
        } else {
          streamingToolExecutor.stopUnstartedTools('stream_interrupted')
          const settled = yield* settleInterruptedTools(
            streamingToolExecutor.getRemainingResults(), interruptedTools,
            toolUseContext.abortController.signal,
            () => toolUseContext.abortController.abort('Interrupted tools cancelled'),
          )
          if (!settled) yield createAssistantAPIErrorMessage({ content: UNRESOLVED_TOOL_MESSAGE })
        }
      } else {
        yield* yieldMissingToolResultBlocks(
          assistantMessages,
          'Interrupted by user',
          'cancelled',
        )
      }
      // chicago MCP: auto-unhide + lock release on interrupt. Same cleanup
      // as the natural turn-end path in stopHooks.ts. Main thread only —
      // see stopHooks.ts for the subagent-releasing-main's-lock rationale.
      if (feature('CHICAGO_MCP') && !toolUseContext.agentId) {
        const disarmStallWatch = watchPostTurnStall('computer_use_cleanup', {
          turnCount,
          querySource,
        })
        try {
          const { cleanupComputerUseAfterTurn } = await import(
            './utils/computerUse/cleanup.js'
          )
          await cleanupComputerUseAfterTurn(toolUseContext)
        } catch {
          // Failures are silent — this is dogfooding cleanup, not critical path
        } finally {
          disarmStallWatch()
        }
      }

      // Skip the interruption message for submit-interrupts — the queued
      // user message that follows provides sufficient context.
      if (toolUseContext.abortController.signal.reason !== 'interrupt') {
        const interruption = createUserInterruptionMessage({
          toolUse: false,
        })
        yield interruption
        // Runs after the consumer has taken the marker, so `messages` below is
        // the conversation as it will be persisted.
        captureInterruptedTurnForAbort(
          messages,
          assistantMessages,
          interruption,
          toolUseContext,
        )
      }
      return { reason: 'aborted_streaming' }
    }

    if (streamingAdmission === 'independent_reads' && interruptedProviderToolStream && needsFollowUp) {
      if (withheldProviderToolStreamError) yield withheldProviderToolStreamError
      if (streamingToolExecutor) {
        const settled = yield* settleInterruptedTools(
          streamingToolExecutor.getRemainingResults(), interruptedTools,
          toolUseContext.abortController.signal,
          () => toolUseContext.abortController.abort('Interrupted tools cancelled'),
        )
        if (!settled) yield createAssistantAPIErrorMessage({ content: UNRESOLVED_TOOL_MESSAGE })
      } else {
        yield* yieldMissingToolResultBlocks(assistantMessages, 'Not run: the response stream was interrupted.')
      }
      return { reason: 'completed' }
    }

    if (querySource === 'compact' && hasCompactToolUse(assistantMessages)) {
      // The caller rejects the entire summary. No stop hooks or continuations.
      return { reason: 'completed' }
    }

    const lastProviderMessage = assistantMessages.at(-1)?.message
    const completedCodexToolResponse = isCompletedCodexToolResponse()
    if (completedCodexToolResponse && providerStopReason === undefined) {
      codexToolCallIssue = (lastProviderMessage as typeof lastProviderMessage & {
        codex_tool_call_issue?: unknown
      }).codex_tool_call_issue
    }

    if (compactPreparation && providerCompletedResponse &&
        (!completedCodexToolResponse || needsFollowUp) &&
        (providerStopReason === 'end_turn' || providerStopReason === 'tool_use') &&
        currentModel === compactionToolUseContext.options.mainLoopModel &&
        currentProvider === compactionToolUseContext.options.mainLoopProvider &&
        !assistantMessages.some(message => message.isApiErrorMessage)) {
      compactPreparation.consider({
        params: { ...compactionInput, userContext, forkContextMessages: messagesForQuery },
        requestState: appState,
        response: assistantMessages,
        requestSystemPrompt,
        tools: requestTools,
      })
    }

    // Yield tool use summary from previous turn — haiku (~1s) resolved during model streaming (5-30s)
    //
    // When it does NOT resolve, this await is the last thing between the final
    // assistant message and result emission, and it has no timeout on purpose:
    // the watch reports the stall and lets the turn keep hanging so the live
    // stack is still sampleable. See query/postTurnStall.ts.
    if (pendingToolUseSummary) {
      const disarmStallWatch = watchPostTurnStall('tool_use_summary', {
        turnCount,
        querySource,
        agentId: toolUseContext.agentId,
      })
      let summary: ToolUseSummaryMessage | null
      try {
        summary = await pendingToolUseSummary
      } finally {
        disarmStallWatch()
      }
      if (summary) {
        yield summary
      }
    }

    if (!needsFollowUp) {
      const lastMessage = assistantMessages.at(-1)

      if (completedCodexToolResponse) {
        const hostedWork = codexToolCallIssue === 'after_hosted_work' || assistantMessages.some(message =>
          message.message.content.some(block => block.type === 'server_tool_use' || block.type === 'web_search_tool_result'))
        if (querySource !== 'compact' && !attemptedCodexMalformedToolRecovery && !hostedWork) {
          attemptedCodexMalformedToolRecovery = true
          if (submittedLocalAgentMessageIds.length > 0 && !confirmedLocalAgentMessageIds) {
            codexCorrectionReceiptIds = new Set(submittedLocalAgentMessageIds)
          }
          logEvent('tengu_codex_malformed_tool_use_retry', {})
          state = {
            ...state,
            messages: [...messagesForQuery, ...assistantMessages, createUserMessage({
              content: 'Your last response did not contain a complete, valid tool call. No call from that response was run. If a tool is still needed, issue a complete call with valid arguments. Otherwise, continue without a tool. Do not repeat any earlier work whose results are already in the conversation.',
              isMeta: true,
            })],
            toolUseContext,
            autoCompactTracking: tracking,
            pendingToolUseSummary: undefined,
            workerAnswerPrefix: continuedWorkerAnswer(),
          }
          continue
        }
        const error = new Error(hostedWork
          ? 'Codex returned an incomplete or malformed tool call after starting a hosted tool. The response was not retried.'
          : querySource === 'compact'
            ? 'Codex returned an incomplete or malformed tool call while summarizing the conversation.'
            : 'Codex did not produce a complete, valid tool call after one correction attempt.')
        logError(error)
        if (toolUseContext.agentId) {
          settleAgentMessagesForTerminal(
            toolUseContext.agentId,
            toolUseContext.agentRunId,
            'The provider did not return a valid response to the instruction.',
            toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
          )
        }
        const failure = createAssistantAPIErrorMessage({ content: error.message })
        yield failure
        void executeStopFailureHooks(failure, toolUseContext)
        return { reason: 'model_error', error }
      }

      // Prompt-too-long recovery: the streaming loop withheld the error
      // (see withheldByCollapse / withheldByReactive above). Try collapse
      // drain first (cheap, keeps granular context), then reactive compact
      // (full summary). Single-shot on each — if a retry still 413's,
      // the next stage handles it or the error surfaces.
      const isWithheld413 =
        lastMessage?.type === 'assistant' &&
        lastMessage.isApiErrorMessage &&
        isPromptTooLongMessage(lastMessage)
      // Media-size rejections (image/PDF/many-image) are recoverable via
      // reactive compact's strip-retry. Unlike PTL, media errors skip the
      // collapse drain — collapse doesn't strip images. mediaRecoveryEnabled
      // is the hoisted gate from before the stream loop (same value as the
      // withholding check — these two must agree or a withheld message is
      // lost). If the oversized media is in the preserved tail, the
      // post-compact turn will media-error again; hasAttemptedReactiveCompact
      // prevents a spiral and the error surfaces.
      const isWithheldMedia =
        mediaRecoveryEnabled &&
        reactiveCompact?.isWithheldMediaSizeError(lastMessage)
      if (isWithheld413) {
        // First: drain all staged context-collapses. Gated on the PREVIOUS
        // transition not being collapse_drain_retry — if we already drained
        // and the retry still 413'd, fall through to reactive compact.
        if (
          feature('CONTEXT_COLLAPSE') &&
          contextCollapse &&
          state.transition?.reason !== 'collapse_drain_retry'
        ) {
          const drained = contextCollapse.recoverFromOverflow(
            messagesForQuery,
            querySource,
          )
          if (drained.committed > 0) {
            const next: State = {
              messages: drained.messages,
              toolUseContext,
              autoCompactTracking: tracking,
              maxOutputTokensRecoveryCount,
              codexPartialStreamContinuationCount,
              hasAttemptedReactiveCompact,
              maxOutputTokensOverride: undefined,
              pendingToolUseSummary: undefined,
              stopHookActive: undefined,
              turnCount,
              workerAnswerPrefix: state.workerAnswerPrefix,
              transition: {
                reason: 'collapse_drain_retry',
                committed: drained.committed,
              },
            }
            state = next
            continue
          }
        }
      }
      if ((isWithheld413 || isWithheldMedia) && reactiveCompact) {
        // A preparatory cut can leave the offending media in the suffix.
        // Use the normal media-aware split and stripping retry instead.
        if (isWithheldMedia) compactPreparation?.discard('media_rejection')
        const rapidRefillScopeId = toolUseContext.rapidRefillScopeId ?? toolUseContext.agentId
        const rapidRefill = getRapidRefillDecision(messagesForRefillTracking, rapidRefillScopeId)
        if (rapidRefill.blocked && !hasAttemptedReactiveCompact &&
            !toolUseContext.abortController.signal.aborted &&
            querySource !== 'compact' && querySource !== 'session_memory' &&
            reactiveCompact.isReactiveCompactEnabled()) {
          const error = createAssistantAPIErrorMessage({ content: RAPID_REFILL_MESSAGE, error: 'invalid_request' })
          yield error
          void executeStopFailureHooks(error, toolUseContext)
          return { reason: 'blocking_limit' }
        }
        const disarmStallWatch = watchPostTurnStall('reactive_compact', {
          turnCount,
          querySource,
          agentId: toolUseContext.agentId,
        })
        let compacted: Awaited<
          ReturnType<typeof reactiveCompact.tryReactiveCompact>
        >
        try {
          compacted = await reactiveCompact.tryReactiveCompact({
            hasAttempted: hasAttemptedReactiveCompact,
            querySource,
            aborted: toolUseContext.abortController.signal.aborted,
            messages: messagesForQuery,
            rejectedInputTokens:
              isWithheld413 && typeof lastMessage.errorDetails === 'string'
                ? parsePromptTooLongTokenCounts(lastMessage.errorDetails)
                : undefined,
            cacheSafeParams: {
              systemPrompt,
              userContext,
              systemContext,
              compactPreparation,
              persistentTools: !!toolUseContext.persistentClock,
              toolUseContext: {
                ...toolUseContext,
                options: {
                  ...toolUseContext.options,
                  mainLoopModel: currentModel,
                  mainLoopProvider: currentProvider,
                  compactModelIsResolved: true,
                },
              },
              forkContextMessages: messagesForQuery,
            },
          })
        } finally {
          disarmStallWatch()
        }

        if (compacted) {
          compactPreparation?.discard('compacted')
          // task_budget: same carryover as the proactive path above.
          // messagesForQuery still holds the pre-compact array here (the
          // 413-failed attempt's input).
          if (params.taskBudget) {
            const preCompactContext =
              finalContextTokensFromLastResponse(messagesForQuery)
            taskBudgetRemaining = Math.max(
              0,
              (taskBudgetRemaining ?? params.taskBudget.total) -
                preCompactContext,
            )
          }

          const postCompactMessages = buildPostCompactMessages(recordRapidRefillCompaction(
            compacted,
            rapidRefill.consecutiveRefills,
            rapidRefillScopeId,
          ))
          for (const msg of postCompactMessages) {
            yield msg
          }
          const next: State = {
            messages: postCompactMessages,
            toolUseContext,
            autoCompactTracking: undefined,
            maxOutputTokensRecoveryCount,
            codexPartialStreamContinuationCount,
            hasAttemptedReactiveCompact: true,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            workerAnswerPrefix: state.workerAnswerPrefix,
            transition: { reason: 'reactive_compact_retry' },
          }
          setPersistedAutoCompactConsecutiveFailures(toolUseContext, 0)
          state = next
          continue
        }

        // No recovery — surface the withheld error and exit. Do NOT fall
        // through to stop hooks: the model never produced a valid response,
        // so hooks have nothing meaningful to evaluate. Running stop hooks
        // on prompt-too-long creates a death spiral: error → hook blocking
        // → retry → error → … (the hook injects more tokens each cycle).
        yield lastMessage
        void executeStopFailureHooks(lastMessage, toolUseContext)
        return { reason: isWithheldMedia ? 'image_error' : 'prompt_too_long' }
      } else if (feature('CONTEXT_COLLAPSE') && isWithheld413) {
        // reactiveCompact compiled out but contextCollapse withheld and
        // couldn't recover (staged queue empty/stale). Surface. Same
        // early-return rationale — don't fall through to stop hooks.
        yield lastMessage
        void executeStopFailureHooks(lastMessage, toolUseContext)
        return { reason: 'prompt_too_long' }
      }

      // Check for max_output_tokens and inject recovery message. The error
      // was withheld from the stream above; only surface it if recovery
      // exhausts.
      if (isWithheldMaxOutputTokens(lastMessage)) {
        const isCompactSummary = querySource === 'compact'
        // Escalating retry: if we used the capped 8k default and hit the
        // limit, retry the SAME request at 64k — no meta message, no
        // multi-turn dance. This fires once per turn (guarded by the
        // override check), then falls through to multi-turn recovery if
        // 64k also hits the cap.
        // 3P default: false (not validated on Bedrock/Vertex)
        const capEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
          'tengu_otk_slot_v1',
          false,
        )
        if (
          !isCompactSummary &&
          capEnabled &&
          currentProvider !== 'openai' &&
          maxOutputTokensOverride === undefined &&
          !process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
        ) {
          logEvent('tengu_max_tokens_escalate', {
            escalatedTo: ESCALATED_MAX_TOKENS,
          })
          const next: State = {
            messages: messagesForQuery,
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount,
            codexPartialStreamContinuationCount,
            hasAttemptedReactiveCompact,
            maxOutputTokensOverride: ESCALATED_MAX_TOKENS,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            workerAnswerPrefix: state.workerAnswerPrefix,
            transition: { reason: 'max_output_tokens_escalate' },
          }
          state = next
          continue
        }

        const canContinueOutput = isCompactSummary
          ? getCompactLimitStopReason(lastMessage) === 'max_tokens' &&
            maxOutputTokensRecoveryCount < COMPACT_OUTPUT_CUTOFF_ATTEMPT_LIMIT - 1
          : maxOutputTokensRecoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT
        if (canContinueOutput) {
          const recoveryMessage = createUserMessage({
            content: isCompactSummary
              ? COMPACT_OUTPUT_CONTINUATION_PROMPT
              : `Output token limit hit. Resume directly — no apology, no recap of what you were doing. ` +
                `Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.`,
            isMeta: true,
          })

          // The internal fork needs to know that a continuation spent part of
          // its budget, even when a cutoff contained no assistant text.
          if (isCompactSummary) yield lastMessage

          const next: State = {
            messages: [
              ...messagesForQuery,
              ...(isCompactSummary
                ? assistantMessages.filter(message => message !== lastMessage)
                : assistantMessages),
              recoveryMessage,
            ],
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount: maxOutputTokensRecoveryCount + 1,
            codexPartialStreamContinuationCount,
            hasAttemptedReactiveCompact,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            workerAnswerPrefix: continuedWorkerAnswer(),
            transition: {
              reason: 'max_output_tokens_recovery',
              attempt: maxOutputTokensRecoveryCount + 1,
            },
          }
          state = next
          continue
        }

        // Recovery exhausted — surface the withheld error now.
        yield lastMessage
      }

      // A Codex stream that broke after partial output. The request is never
      // replayed; what this decides is whether the same turn continues over
      // the transport the adapter has already fallen back to, or ends as an
      // honest failure. Stop hooks deliberately do not run in between: the
      // turn has not finished.
      const partialStreamFailure =
        getEligibleCodexPartialStreamFailure(lastMessage)
      if (partialStreamFailure && lastMessage) {
        if (
          toolUseContext.agentId &&
          submittedLocalAgentMessageIds.length > 0 &&
          !confirmedLocalAgentMessageIds
        ) {
          settleAgentMessageDeliveries(
            toolUseContext.agentId,
            submittedLocalAgentMessageIds,
            toolUseContext.agentRunId,
            'uncertain',
            'The provider stream ended ambiguously after submission.',
            toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
          )
          confirmedLocalAgentMessageIds = true
        }
        const abortSignal = toolUseContext.abortController.signal
        // The marker reports what the provider stream showed. This reports
        // what the engine actually materialized. They should agree, and a
        // disagreement is precisely the ambiguity that has to stop recovery:
        // a tool call can begin in the provider stream before a complete
        // assistant block ever reaches here.
        const materializedToolUse = assistantMessages.some(
          assistantMessage =>
            assistantMessage.message.content.some(
              block => block.type === 'tool_use',
            ),
        )
        const refusalReason = abortSignal.aborted
          ? 'aborted'
          : materializedToolUse
            ? 'tool_use_materialized'
            : partialStreamFailure.hadClientToolCall
              ? 'client_tool_call'
              : !codexPartialStreamAffordsContinuation
                ? 'budget_exhausted'
                : null

        const attempt = codexPartialStreamContinuationCount + 1
        // The second continuation waits a beat. A transport that has now
        // failed twice inside one turn mostly re-fails on an immediate
        // re-dial, and the wait is abort-responsive, so cancelling still wins
        // and is re-checked below.
        if (refusalReason === null && attempt > 1) {
          await sleep(250 + Math.floor(Math.random() * 250), abortSignal)
        }

        if (refusalReason === null && !abortSignal.aborted) {
          logEvent('tengu_codex_partial_stream_continuation_started', {
            attempt,
            sealed_partial_text: partialStreamFailure.sealedPartialText,
            websocket: partialStreamFailure.transport === 'websocket',
          })
          yield createSystemTransportRecoveryMessage(
            'Connection interrupted. Continuing automatically.',
            attempt,
            CODEX_PARTIAL_STREAM_CONTINUATION_LIMIT,
          )
          const next: State = {
            messages: [
              ...messagesForQuery,
              // The synthetic transport error is bookkeeping, not something
              // the model should read back as its own turn. Everything else
              // the stream produced — the sealed partial text, any completed
              // signed reasoning — is context the continuation needs.
              ...assistantMessages.filter(
                assistantMessage => assistantMessage !== lastMessage,
              ),
              createUserMessage({
                content: CODEX_PARTIAL_STREAM_RECOVERY_PROMPT,
                isMeta: true,
              }),
            ],
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount,
            codexPartialStreamContinuationCount: attempt,
            hasAttemptedReactiveCompact,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            workerAnswerPrefix: continuedWorkerAnswer(),
            transition: {
              reason: 'codex_partial_stream_continuation',
              attempt,
            },
          }
          state = next
          continue
        }

        logEvent('tengu_codex_partial_stream_continuation_refused', {
          aborted: abortSignal.aborted,
          tool_use_materialized: materializedToolUse,
          client_tool_call: partialStreamFailure.hadClientToolCall,
          budget_exhausted: !codexPartialStreamAffordsContinuation,
        })
        // Surface it once. When the budget was already spent the stream loop
        // did not withhold it, so it has been yielded and must not be again.
        if (codexPartialStreamAffordsContinuation) {
          yield lastMessage
        }
      }

      if (
        toolUseContext.agentId &&
        submittedLocalAgentMessageIds.length > 0 &&
        !confirmedLocalAgentMessageIds
      ) {
        settleAgentMessageDeliveries(
          toolUseContext.agentId,
          submittedLocalAgentMessageIds,
          toolUseContext.agentRunId,
          'uncertain',
          'The request ended without a valid provider response.',
          toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
        )
        confirmedLocalAgentMessageIds = true
      }

      // Skip stop hooks when the last message is an API error (rate limit,
      // prompt-too-long, auth failure, etc.). The model never produced a
      // real response — hooks evaluating it create a death spiral:
      // error → hook blocking → retry → error → …
      if (lastMessage?.isApiErrorMessage) {
        if (toolUseContext.agentId) {
          settleAgentMessagesForTerminal(
            toolUseContext.agentId,
            toolUseContext.agentRunId,
            'The provider returned an error before accepting the instruction.',
            toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
          )
        }
        void executeStopFailureHooks(lastMessage, toolUseContext)
        return { reason: 'completed' }
      }

      // Codex completed this response with end_turn=false. Keep the emitted
      // answer as history and request its continuation before running stop hooks.
      if (
        currentProvider === 'openai' &&
        (providerStopReason === undefined
          ? lastMessage?.message.stop_reason === 'pause_turn'
          : providerCompletedResponse && providerStopReason === 'pause_turn')
      ) {
        const nextTurnCount = turnCount + 1
        if (maxTurns && nextTurnCount > maxTurns) {
          yield createAttachmentMessage({
            type: 'max_turns_reached',
            maxTurns,
            turnCount: nextTurnCount,
          })
          return { reason: 'max_turns', turnCount: nextTurnCount }
        }
        const queuedInput: Message[] = []
        yield* drainQueuedAttachments(toolUseContext, [...messagesForQuery, ...assistantMessages], queuedInput, nextTurnCount, false, true)
        if (toolUseContext.abortController.signal.aborted) return { reason: 'aborted_streaming' }
        state = {
          ...state,
          messages: [...messagesForQuery, ...assistantMessages, ...queuedInput],
          toolUseContext,
          autoCompactTracking: tracking,
          pendingToolUseSummary: undefined,
          turnCount: nextTurnCount,
          workerAnswerPrefix: continuedWorkerAnswer(),
          transition: { reason: 'next_turn' },
        }
        continue
      }

      const disarmStopHookStallWatch = watchPostTurnStall('stop_hooks', {
        turnCount,
        querySource,
        agentId: toolUseContext.agentId,
      })
      let stopHookResult: StopHookResult
      try {
        stopHookResult = yield* handleStopHooks(
          messagesForQuery,
          assistantMessages,
          systemPrompt,
          userContext,
          systemContext,
          toolUseContext,
          querySource,
          stopHookActive,
        )
      } finally {
        disarmStopHookStallWatch()
      }

      if (stopHookResult.preventContinuation) {
        if (toolUseContext.agentId) {
          settleAgentMessagesForTerminal(
            toolUseContext.agentId,
            toolUseContext.agentRunId,
            'The worker stopped before accepting the instruction.',
            toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
          )
        }
        return { reason: 'stop_hook_prevented' }
      }

      if (stopHookResult.blockingErrors.length > 0) {
        const next: State = {
          messages: [
            ...messagesForQuery,
            ...assistantMessages,
            ...stopHookResult.blockingErrors,
          ],
          toolUseContext,
          autoCompactTracking: tracking,
          maxOutputTokensRecoveryCount: 0,
          // The transport-continuation budget is NOT reset here, or by any
          // other per-round reset in this loop: it is scoped to the user's
          // turn, and a flapping connection would otherwise recover forever.
          codexPartialStreamContinuationCount,
          // Preserve the reactive compact guard — if compact already ran and
          // couldn't recover from prompt-too-long, retrying after a stop-hook
          // blocking error will produce the same result. Resetting to false
          // here caused an infinite loop: compact → still too long → error →
          // stop hook blocking → compact → … burning thousands of API calls.
          hasAttemptedReactiveCompact,
          maxOutputTokensOverride: undefined,
          pendingToolUseSummary: undefined,
          stopHookActive: true,
          turnCount,
          transition: { reason: 'stop_hook_blocking' },
        }
        state = next
        continue
      }

      if (feature('TOKEN_BUDGET')) {
        const decision = checkTokenBudget(
          budgetTracker!,
          toolUseContext.agentId,
          getCurrentTurnTokenBudget(),
          getTurnOutputTokens(),
        )

        if (decision.action === 'continue') {
          incrementBudgetContinuationCount()
          logForDebugging(
            `Token budget continuation #${decision.continuationCount}: ${decision.pct}% (${decision.turnTokens.toLocaleString()} / ${decision.budget.toLocaleString()})`,
          )
          const localContinuationMessages = toolUseContext.agentId
            ? claimPendingMessagesForRequest(
                toolUseContext.agentId,
                toolUseContext.agentRunId,
                toolUseContext.setAppStateForTasks ??
                  toolUseContext.setAppState,
              )
            : []
          const localContinuationAttachments =
            localContinuationMessages.map(message =>
              createAttachmentMessage(
                createAgentPendingMessageAttachment(message),
              ),
            )
          state = {
            messages: [
              ...messagesForQuery,
              ...assistantMessages,
              ...localContinuationAttachments,
              createUserMessage({
                content: decision.nudgeMessage,
                isMeta: true,
              }),
            ],
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount: 0,
            codexPartialStreamContinuationCount,
            hasAttemptedReactiveCompact: false,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            transition: { reason: 'token_budget_continuation' },
          }
          continue
        }

        if (decision.completionEvent) {
          if (decision.completionEvent.diminishingReturns) {
            logForDebugging(
              `Token budget early stop: diminishing returns at ${decision.completionEvent.pct}%`,
            )
          }
          logEvent('tengu_token_budget_completed', {
            ...decision.completionEvent,
            queryChainId: queryChainIdForAnalytics,
            queryDepth: queryTracking.depth,
          })
          if (toolUseContext.agentId) {
            const localCompletion = claimPendingMessagesOrClose(
              toolUseContext.agentId,
              toolUseContext.agentRunId,
              toolUseContext.setAppStateForTasks ??
                toolUseContext.setAppState,
            )
            if (localCompletion.kind === 'claimed') {
              settleAgentMessagesForTerminal(
                toolUseContext.agentId,
                toolUseContext.agentRunId,
                'The token budget ended before the instruction was submitted.',
                toolUseContext.setAppStateForTasks ??
                  toolUseContext.setAppState,
              )
            }
          }
        }
      }

      if (toolUseContext.agentId) {
        const targetedNotifications = getCommandsByMaxPriority('later').filter(
          cmd =>
            cmd.mode === 'task-notification' &&
            cmd.agentId === toolUseContext.agentId,
        )
        if (targetedNotifications.length > 0) {
          const notificationAttachments: AttachmentMessage[] = []
          for await (const attachment of getAttachmentMessages(
            null,
            toolUseContext,
            null,
            targetedNotifications,
            [...messagesForQuery, ...assistantMessages],
            querySource,
          )) {
            notificationAttachments.push(attachment)
          }
          removeFromQueue(targetedNotifications)
          state = {
            messages: [
              ...messagesForQuery,
              ...assistantMessages,
              ...notificationAttachments,
            ],
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount: 0,
            codexPartialStreamContinuationCount,
            hasAttemptedReactiveCompact: false,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount,
            transition: { reason: 'next_turn' },
          }
          continue
        }
        const localContinuation = claimPendingMessagesOrClose(
          toolUseContext.agentId,
          toolUseContext.agentRunId,
          toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
        )
        if (localContinuation.kind === 'claimed') {
          const nextTurnCount = turnCount + 1
          const continuationAttachments = localContinuation.messages.map(
            message =>
              createAttachmentMessage(
                createAgentPendingMessageAttachment(message),
              ),
          )
          if (maxTurns && nextTurnCount > maxTurns) {
            settleAgentMessagesForTerminal(
              toolUseContext.agentId,
              toolUseContext.agentRunId,
              'The turn budget was exhausted before the instruction was submitted.',
              toolUseContext.setAppStateForTasks ??
                toolUseContext.setAppState,
            )
            yield createAttachmentMessage({
              type: 'max_turns_reached',
              maxTurns,
              turnCount: nextTurnCount,
            })
            return { reason: 'max_turns', turnCount: nextTurnCount }
          }
          for (const attachment of continuationAttachments) {
            yield attachment
          }
          state = {
            messages: [
              ...messagesForQuery,
              ...assistantMessages,
              ...continuationAttachments,
            ],
            toolUseContext,
            autoCompactTracking: tracking,
            maxOutputTokensRecoveryCount: 0,
            codexPartialStreamContinuationCount,
            hasAttemptedReactiveCompact,
            maxOutputTokensOverride: undefined,
            pendingToolUseSummary: undefined,
            stopHookActive: undefined,
            turnCount: nextTurnCount,
            transition: { reason: 'next_turn' },
          }
          continue
        }
      }

      return { reason: 'completed' }
    }

    let updatedToolUseContext = toolUseContext

    queryCheckpoint('query_tool_execution_start')


    if (streamingToolExecutor) {
      logEvent('tengu_streaming_tool_execution_used', {
        tool_count: toolUseBlocks.length,
        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })
    } else {
      logEvent('tengu_streaming_tool_execution_not_used', {
        tool_count: toolUseBlocks.length,
        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })
    }

    const streamingUpdates = async function* () {
      const executor = streamingToolExecutor!
      const settled = yield* toolUpdatesUntilAbort(
        executor.getRemainingResults(), interruptedTools,
        toolUseContext.abortController.signal,
        () => executor.stopUnstartedTools('stream_interrupted'),
      )
      if (!settled) yield { message: createAssistantAPIErrorMessage({ content: UNRESOLVED_TOOL_MESSAGE }), newContext: undefined }
    }
    const toolUpdates = streamingToolExecutor
      ? streamingUpdates()
      : (async function* () {
          const settled = yield* toolUpdatesUntilAbort(
            runTools(toolUseBlocks, assistantMessages, canUseTool, toolUseContext),
            interruptedTools,
            toolUseContext.abortController.signal,
            // runToolUse checks this same signal before every unstarted effect.
            () => {},
          )
          if (!settled) yield { message: createAssistantAPIErrorMessage({ content: UNRESOLVED_TOOL_MESSAGE }), newContext: undefined }
        })()

    for await (const update of toolUpdates) {
      if (update.message) {
        retainToolOutput(update.message)
        yield update.message
      }
      if (update.newContext) {
        updatedToolUseContext = {
          ...update.newContext,
          queryTracking,
        }
      }
    }
    queryCheckpoint('query_tool_execution_end')

    if (isHandoffExecutionFenced(updatedToolUseContext)) {
      return { reason: updatedToolUseContext.turnHandoff!.isValid ? 'handoff' : 'handoff_failed' }
    }

    // Generate tool use summary after tool batch completes — passed to next recursive call
    let nextPendingToolUseSummary:
      | Promise<ToolUseSummaryMessage | null>
      | undefined
    if (
      config.gates.emitToolUseSummaries &&
      toolUseBlocks.length > 0 &&
      !toolUseContext.abortController.signal.aborted &&
      !toolUseContext.agentId // subagents don't surface in mobile UI — skip the Haiku call
    ) {
      // Extract the last assistant text block for context
      const lastAssistantMessage = assistantMessages.at(-1)
      let lastAssistantText: string | undefined
      if (lastAssistantMessage) {
        const textBlocks = lastAssistantMessage.message.content.filter(
          block => block.type === 'text',
        )
        if (textBlocks.length > 0) {
          const lastTextBlock = textBlocks.at(-1)
          if (lastTextBlock && 'text' in lastTextBlock) {
            lastAssistantText = lastTextBlock.text
          }
        }
      }

      // Collect tool info for summary generation
      const toolUseIds = toolUseBlocks.map(block => block.id)
      const toolInfoForSummary = toolUseBlocks.map(block => {
        // Find the corresponding tool result
        const toolResult = toolResults.find(
          result =>
            result.type === 'user' &&
            Array.isArray(result.message.content) &&
            result.message.content.some(
              content =>
                content.type === 'tool_result' &&
                content.tool_use_id === block.id,
            ),
        )
        const resultContent =
          toolResult?.type === 'user' &&
          Array.isArray(toolResult.message.content)
            ? toolResult.message.content.find(
                (c): c is ToolResultBlockParam =>
                  c.type === 'tool_result' && c.tool_use_id === block.id,
              )
            : undefined
        return {
          name: block.name,
          input: block.input,
          output:
            resultContent && 'content' in resultContent
              ? resultContent.content
              : null,
        }
      })

      // Fire off summary generation without blocking the next API call
      nextPendingToolUseSummary = generateToolUseSummary({
        tools: toolInfoForSummary,
        signal: toolUseContext.abortController.signal,
        isNonInteractiveSession: toolUseContext.options.isNonInteractiveSession,
        lastAssistantText,
      })
        .then(summary => {
          if (summary) {
            return createToolUseSummaryMessage(summary, toolUseIds)
          }
          return null
        })
        .catch(() => null)
    }

    // We were aborted during tool calls
    if (toolUseContext.abortController.signal.aborted) {
      // chicago MCP: auto-unhide + lock release when aborted mid-tool-call.
      // This is the most likely Ctrl+C path for CU (e.g. slow screenshot).
      // Main thread only — see stopHooks.ts for the subagent rationale.
      if (feature('CHICAGO_MCP') && !toolUseContext.agentId) {
        const disarmStallWatch = watchPostTurnStall('computer_use_cleanup', {
          turnCount,
          querySource,
        })
        try {
          const { cleanupComputerUseAfterTurn } = await import(
            './utils/computerUse/cleanup.js'
          )
          await cleanupComputerUseAfterTurn(toolUseContext)
        } catch {
          // Failures are silent — this is dogfooding cleanup, not critical path
        } finally {
          disarmStallWatch()
        }
      }
      // Skip the interruption message for submit-interrupts — the queued
      // user message that follows provides sufficient context.
      if (toolUseContext.abortController.signal.reason !== 'interrupt') {
        const interruption = createUserInterruptionMessage({
          toolUse: true,
        })
        yield interruption
        captureInterruptedTurnForAbort(
          messages,
          assistantMessages,
          interruption,
          toolUseContext,
        )
      }
      // Check maxTurns before returning when aborted
      const nextTurnCountOnAbort = turnCount + 1
      if (maxTurns && nextTurnCountOnAbort > maxTurns) {
        yield createAttachmentMessage({
          type: 'max_turns_reached',
          maxTurns,
          turnCount: nextTurnCountOnAbort,
        })
      }
      return { reason: 'aborted_tools' }
    }

    // If a hook indicated to prevent continuation, stop here
    if (shouldPreventContinuation) {
      return { reason: 'hook_stopped' }
    }

    if (tracking?.compacted) {
      tracking.turnCounter++
      logEvent('tengu_post_autocompact_turn', {
        turnId:
          tracking.turnId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        turnCounter: tracking.turnCounter,

        queryChainId: queryChainIdForAnalytics,
        queryDepth: queryTracking.depth,
      })
    }

    // Be careful to do this after tool calls are done, because the API
    // will error if we interleave tool_result messages with regular user messages.

    // Instrumentation: Track message count before attachments
    logEvent('tengu_query_before_attachments', {
      messagesForQueryCount: messagesForQuery.length,
      assistantMessagesCount: assistantMessages.length,
      toolResultsCount: toolResults.length,
      queryChainId: queryChainIdForAnalytics,
      queryDepth: queryTracking.depth,
    })

    const nextTurnCount = turnCount + 1
    const sleepRan = toolUseBlocks.some(block => block.name === SLEEP_TOOL_NAME || block.name === CLOCK_SLEEP ||
      (block.name === POLL_TOOL_NAME && toolUseContext.codeModePoll))
    yield* drainQueuedAttachments(updatedToolUseContext, [...messagesForQuery, ...assistantMessages], toolResults, nextTurnCount, sleepRan)

    // Memory prefetch consume: only if settled and not already consumed on
    // an earlier iteration. If not settled yet, skip (zero-wait) and retry
    // next iteration — the prefetch gets as many chances as there are loop
    // iterations before the turn ends. readFileState (cumulative across
    // iterations) filters out memories the model already Read/Wrote/Edited
    // — including in earlier iterations, which the per-iteration
    // toolUseBlocks array would miss.
    if (
      pendingMemoryPrefetch &&
      pendingMemoryPrefetch.settledAt !== null &&
      pendingMemoryPrefetch.consumedOnIteration === -1
    ) {
      const memoryAttachments = filterDuplicateMemoryAttachments(
        await pendingMemoryPrefetch.promise,
        toolUseContext.readFileState,
      )
      for (const memAttachment of memoryAttachments) {
        const msg = createAttachmentMessage(memAttachment)
        yield msg
        toolResults.push(msg)
      }
      pendingMemoryPrefetch.consumedOnIteration = turnCount - 1
    }


    // Inject prefetched skill discovery. collectSkillDiscoveryPrefetch emits
    // hidden_by_main_turn — true when the prefetch resolved before this point
    // (should be >98% at AKI@250ms / Haiku@573ms vs turn durations of 2-30s).
    if (skillPrefetch && pendingSkillPrefetch) {
      const skillAttachments =
        await skillPrefetch.collectSkillDiscoveryPrefetch(pendingSkillPrefetch)
      for (const att of skillAttachments) {
        const msg = createAttachmentMessage(att)
        yield msg
        toolResults.push(msg)
      }
    }

    // Instrumentation: Track file change attachments after they're added
    const fileChangeAttachmentCount = count(
      toolResults,
      tr =>
        tr.type === 'attachment' && tr.attachment.type === 'edited_text_file',
    )

    logEvent('tengu_query_after_attachments', {
      totalToolResultsCount: toolResults.length,
      fileChangeAttachmentCount,
      queryChainId: queryChainIdForAnalytics,
      queryDepth: queryTracking.depth,
    })

    // Refresh runtime inputs between turns so newly-connected MCP servers
    // become available. refreshMcpRuntime replaces the tools-only seam when a
    // caller supplies it: tools, commands, clients, and resources all have to
    // come from one MCP generation, because tool execution and subagent setup
    // read clients and resources off options while the model sees tools.
    if (updatedToolUseContext.options.refreshMcpRuntime) {
      const refreshed = updatedToolUseContext.options.refreshMcpRuntime()
      updatedToolUseContext = {
        ...updatedToolUseContext,
        options: {
          ...updatedToolUseContext.options,
          tools: refreshed.tools,
          commands: refreshed.commands,
          mcpClients: refreshed.mcpClients,
          mcpResources: refreshed.mcpResources,
        },
      }
    } else if (updatedToolUseContext.options.refreshTools) {
      const refreshedTools = updatedToolUseContext.options.refreshTools()
      if (refreshedTools !== updatedToolUseContext.options.tools) {
        updatedToolUseContext = {
          ...updatedToolUseContext,
          options: {
            ...updatedToolUseContext.options,
            tools: refreshedTools,
          },
        }
      }
    }

    const toolUseContextWithQueryTracking = {
      ...updatedToolUseContext,
      queryTracking,
    }

    // Periodic task summary for `claude ps` — fires mid-turn so a
    // long-running agent still refreshes what it's working on. Gated
    // only on !agentId so every top-level conversation (REPL, SDK, HFI,
    // remote) generates summaries; subagents/forks don't.
    if (feature('BG_SESSIONS')) {
      if (
        !toolUseContext.agentId &&
        taskSummaryModule!.shouldGenerateTaskSummary()
      ) {
        taskSummaryModule!.maybeGenerateTaskSummary({
          systemPrompt,
          userContext,
          systemContext,
          toolUseContext,
          forkContextMessages: [
            ...messagesForQuery,
            ...assistantMessages,
            ...toolResults,
          ],
        })
      }
    }

    // Check if we've reached the max turns limit
    if (maxTurns && nextTurnCount > maxTurns) {
      if (toolUseContext.agentId) {
        settleAgentMessagesForRun(
          toolUseContext.agentId,
          toolUseContext.agentRunId,
          'undelivered',
          'The turn budget was exhausted before the instruction was submitted.',
          toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
        )
        settleAgentMessagesForTerminal(
          toolUseContext.agentId,
          toolUseContext.agentRunId,
          'The worker reached its turn limit before accepting another instruction.',
          toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
        )
      }
      yield createAttachmentMessage({
        type: 'max_turns_reached',
        maxTurns,
        turnCount: nextTurnCount,
      })
      return { reason: 'max_turns', turnCount: nextTurnCount }
    }

    // Circuit-breaker: if every tool result this turn was an unknown-tool error
    // for the same name, increment the counter. Abort after 2 consecutive turns
    // so the user sees an error instead of a silent infinite retry loop.
    const resultBlocks = toolResults.flatMap(r => r.type === 'user' && Array.isArray(r.message.content)
      ? r.message.content.filter(c => c.type === 'tool_result') : [])
    const unknownToolErrors = resultBlocks.filter(
        (c): c is { type: 'tool_result'; content: string; is_error: boolean; tool_use_id: string } =>
          c.type === 'tool_result' &&
          c.is_error === true &&
          typeof c.content === 'string' &&
          c.content.includes('No such tool available:'),
      )
    if (unknownToolErrors.length > 0 && unknownToolErrors.length === resultBlocks.length) {
      const names = [...new Set(unknownToolErrors.map(e => {
        const m = e.content.match(/No such tool available: (\S+)/)
        return m ? m[1] : '(unknown)'
      }))]
      for (const name of names) {
        unknownToolConsecutiveCounts.set(name, (unknownToolConsecutiveCounts.get(name) ?? 0) + 1)
      }
      const blocked = names.find(n => (unknownToolConsecutiveCounts.get(n) ?? 0) >= 2)
      if (blocked) {
        yield createAssistantAPIErrorMessage({
          content: `Model attempted to call unknown tool '${blocked}' repeatedly. Aborting to prevent an infinite loop.`,
        })
        return { reason: 'completed' }
      }
    } else {
      unknownToolConsecutiveCounts.clear()
    }

    queryCheckpoint('query_recursive_call')
    if (completedCodexToolResponse && (codexToolCallIssue === 'rejected' || codexToolCallIssue === 'after_hosted_work')) {
      toolResults.push(createUserMessage({
        content: 'Some tool-call data was incomplete or malformed. Continue from the results you received. Do not repeat calls that already ran.',
        isMeta: true,
      }))
    }
    const next: State = {
      messages: [...messagesForQuery, ...assistantMessages, ...toolResults],
      toolUseContext: toolUseContextWithQueryTracking,
      autoCompactTracking: tracking,
      turnCount: nextTurnCount,
      maxOutputTokensRecoveryCount: 0,
      codexPartialStreamContinuationCount,
      hasAttemptedReactiveCompact: false,
      pendingToolUseSummary: nextPendingToolUseSummary,
      maxOutputTokensOverride: undefined,
      stopHookActive,
      transition: { reason: 'next_turn' },
    }
    state = next
    } // while (true)
  } finally {
    if (registeredMainCodexLease) {
      releaseCodexLease('main-thread')
    }
  }
}
