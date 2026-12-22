import { shouldRestoreSkill } from '../../utils/skillRestoration.js'
import type { ThreadGoal } from '../../utils/threadGoal.js'
import { feature } from 'bun:bundle'
import { randomUUID, type UUID } from 'crypto'
import uniqBy from 'lodash-es/uniqBy.js'
import { getPostCompactTaskAttachments } from './taskRestoration.js'
import { compactCodeModeReceipts } from './codeModeReceipts.js'
import { positionPermissionDecisionContexts } from '../../utils/permissions/permissionDecisionContext.js'
import { activeCompactionProposalPair } from '../../utils/permissions/contextualAuthority.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const sessionTranscriptModule = feature('KAIROS')
  ? (require('../sessionTranscript/sessionTranscript.js') as typeof import('../sessionTranscript/sessionTranscript.js'))
  : null

import { APIUserAbortError } from '@anthropic-ai/sdk'
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { markPostCompaction } from 'src/bootstrap/state.js'
import { getInvokedSkillsForAgent } from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { PostCompactRuntimeSnapshot, Tool, ToolUseContext } from '../../Tool.js'
import type { LocalAgentTaskState } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { isLocalShellTask, type LocalShellTaskState } from '../../tasks/LocalShellTask/guards.js'
import { FileReadTool } from '../../tools/FileReadTool/FileReadTool.js'
import { ToolSearchTool } from '../../tools/ToolSearchTool/ToolSearchTool.js'
import type { AgentId } from '../../types/ids.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  PartialCompactDirection,
  SystemCompactBoundaryMessage,
  SystemMessage,
  UserMessage,
} from '../../types/message.js'
import {
  createAttachmentMessage,
  generateFileAttachment,
  getAgentListingDeltaAttachment,
  getDeferredToolsDeltaAttachment,
  getMcpInstructionsDeltaAttachment,
  getPostCompactSkillListingAttachment,
  reconcilePostCompactSkillListingState,
  type Attachment,
} from '../../utils/attachments.js'
import { getMemoryPath } from '../../utils/config.js'
import { COMPACT_MAX_OUTPUT_TOKENS } from '../../utils/context.js'
import {
  analyzeContext,
  tokenStatsToStatsigMetrics,
} from '../../utils/contextAnalysis.js'
import { logForDebugging } from '../../utils/debug.js'
import { hasExactErrorMessage } from '../../utils/errors.js'
import { stripLineNumberPrefix } from '../../utils/file.js'
import { cacheToObject, type FileState } from '../../utils/fileStateCache.js'
import {
  type CacheSafeParams,
  runForkedAgent,
} from '../../utils/forkedAgent.js'
import {
  executePostCompactHooks,
  executePreCompactHooks,
} from '../../utils/hooks.js'
import { logError } from '../../utils/log.js'
import { MEMORY_TYPE_VALUES } from '../../utils/memory/types.js'
import { isVirtualConversationMessage } from '../../utils/messagePredicates.js'
import {
  createCompactBoundaryMessage,
  createUserMessage,
  getAssistantMessageText,
  getLastAssistantMessage,
  getMessagesAfterCompactBoundary,
  isCompactBoundaryMessage,
  isSystemLocalCommandMessage,
  normalizeMessagesForAPI,
} from '../../utils/messages.js'
import { deliveredRead, successfulFileToolResults } from '../../utils/fileToolTranscript.js'
import { expandPath } from '../../utils/path.js'
import { getPlan, getPlanFilePath } from '../../utils/plans.js'
import {
  isSessionActivityTrackingActive,
  sendSessionActivitySignal,
} from '../../utils/sessionActivity.js'
import { processSessionStartHooks } from '../../utils/sessionStart.js'
import {
  cleanMessagesForLogging,
  getAgentTranscriptPath,
  getTranscriptPath,
  reAppendSessionMetadata,
} from '../../utils/sessionStorage.js'
import { sleep } from '../../utils/sleep.js'
import { jsonStringify } from '../../utils/slowOperations.js'
/* eslint-enable @typescript-eslint/no-require-imports */
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { getTaskOutputPath } from '../../utils/task/diskOutput.js'
import {
  getTokenUsage,
  tokenCountFromLastAPIResponse,
  tokenCountWithEstimation,
} from '../../utils/tokens.js'
import {
  extractDiscoveredToolNames,
  isToolSearchEnabled,
} from '../../utils/toolSearch.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  getMaxOutputTokensForModel,
  queryModelWithStreaming,
} from '../api/claude.js'
import { buildProviderInstructionAssembly } from '../api/instructionAssembly.js'
import { clearWebSocketSession } from '../api/codex-websocket-transport.js'
import { resolveRequestProvider } from '../../utils/model/providers.js'
import {
  getPromptTooLongTokenGap,
  PROMPT_TOO_LONG_ERROR_MESSAGE,
  startsWithApiErrorPrefix,
} from '../api/errors.js'
import { notifyCompaction } from '../api/promptCacheBreakDetection.js'
import { getRetryDelay } from '../api/withRetry.js'
import { logPermissionContextForAnts } from '../internalLogging.js'
import {
  roughTokenCountEstimation,
  roughTokenCountEstimationForMessages,
} from '../tokenEstimation.js'
import { groupMessagesByApiRound } from './grouping.js'
import {
  COMPACT_OUTPUT_CONTINUATION_PROMPT,
  COMPACT_OUTPUT_CUTOFF_ATTEMPT_LIMIT,
  getCompactLimitStopReason,
  hasCompactToolUse,
} from './outputCutoff.js'
import { summarizedRelayedInput } from './relayProvenance.js'
import {
  getCompactPrompt,
  getCompactUserSummaryMessage,
  getPartialCompactPrompt,
} from './prompt.js'

export const POST_COMPACT_MAX_FILES_TO_RESTORE = 5
export const POST_COMPACT_TOKEN_BUDGET = 50_000
export const POST_COMPACT_MAX_TOKENS_PER_FILE = 5_000
// Skills can be large (verify=18.7KB, claude-api=20.1KB). Previously re-injected
// unbounded on every compact → 5-10K tok/compact. Per-skill truncation beats
// dropping — instructions at the top of a skill file are usually the critical
// part. Budget sized to hold ~5 skills at the per-skill cap.
export const POST_COMPACT_MAX_TOKENS_PER_SKILL = 5_000
export const POST_COMPACT_SKILLS_TOKEN_BUDGET = 25_000
/**
 * Reserved room for an optional runtime attachment when session-memory
 * compaction checks whether its candidate fits under the active threshold.
 * Runtime providers must keep their output bounded to this small budget.
 */
export const POST_COMPACT_RUNTIME_ATTACHMENT_TOKEN_BUDGET = 2_000
export const POST_COMPACT_SHELL_TASK_TOKEN_BUDGET = 1_000
const POST_COMPACT_MAX_SHELL_TASKS = 8
const MAX_COMPACT_STREAMING_RETRIES = 2

/**
 * Strip image blocks from user messages before sending for compaction.
 * Images are not needed for generating a conversation summary and can
 * cause the compaction API call itself to hit the prompt-too-long limit,
 * especially in CCD sessions where users frequently attach images.
 * Replaces image blocks with a text marker so the summary still notes
 * that an image was shared.
 *
 * Note: Only user messages contain images (either directly attached or within
 * tool_result content from tools). Assistant messages contain text, tool_use,
 * and thinking blocks but not images.
 */
export function stripImagesFromMessages(messages: Message[]): Message[] {
  return messages.map(message => {
    if (message.type !== 'user') {
      return message
    }

    const content = message.message.content
    if (!Array.isArray(content)) {
      return message
    }

    let hasMediaBlock = false
    const newContent = content.flatMap(block => {
      if (block.type === 'image') {
        hasMediaBlock = true
        return [{ type: 'text' as const, text: '[image]' }]
      }
      if (block.type === 'document') {
        hasMediaBlock = true
        return [{ type: 'text' as const, text: '[document]' }]
      }
      // Also strip images/documents nested inside tool_result content arrays
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        let toolHasMedia = false
        const newToolContent = block.content.map(item => {
          if (item.type === 'image') {
            toolHasMedia = true
            return { type: 'text' as const, text: '[image]' }
          }
          if (item.type === 'document') {
            toolHasMedia = true
            return { type: 'text' as const, text: '[document]' }
          }
          return item
        })
        if (toolHasMedia) {
          hasMediaBlock = true
          return [{ ...block, content: newToolContent }]
        }
      }
      return [block]
    })

    if (!hasMediaBlock) {
      return message
    }

    return {
      ...message,
      message: {
        ...message.message,
        content: newContent,
      },
    } as typeof message
  })
}

/**
 * Strip skill reminders when experimental search can surface relevant
 * skills again. Catalog entries lost during compaction can be restored
 * from the current listing without asking the summarizer to carry them.
 *
 * No-op when EXPERIMENTAL_SKILL_SEARCH is off (the attachment types
 * don't exist on external builds).
 */
export function stripReinjectedAttachments(messages: Message[]): Message[] {
  if (feature('EXPERIMENTAL_SKILL_SEARCH')) {
    return messages.filter(
      m =>
        !(
          m.type === 'attachment' &&
          (m.attachment.type === 'skill_discovery' ||
            m.attachment.type === 'skill_listing')
        ),
    )
  }
  return messages
}

export const ERROR_MESSAGE_NOT_ENOUGH_MESSAGES =
  'Not enough messages to compact.'
const MAX_PTL_RETRIES = 3
const PTL_RETRY_MARKER = '[earlier conversation truncated for compaction retry]'

/**
 * Drops the oldest API-round groups from messages until tokenGap is covered.
 * Falls back to dropping 20% of groups when the gap is unparseable (some
 * Vertex/Bedrock error formats). Returns null when nothing can be dropped
 * without leaving an empty summarize set.
 *
 * This is the last-resort escape hatch for CC-1180 — when the compact request
 * itself hits prompt-too-long, the user is otherwise stuck. Dropping the
 * oldest context is lossy but unblocks them. The reactive-compact path
 * (compactMessages.ts) has the proper retry loop that peels from the tail;
 * this helper is the dumb-but-safe fallback for the proactive/manual path
 * that wasn't migrated in bfdb472f's unification.
 */
export function truncateHeadForPTLRetry(
  messages: Message[],
  ptlResponse: AssistantMessage,
): Message[] | null {
  // Strip our own synthetic marker from a previous retry before grouping.
  // Otherwise it becomes its own group 0 and the 20% fallback stalls
  // (drops only the marker, re-adds it, zero progress on retry 2+).
  const input =
    messages[0]?.type === 'user' &&
    messages[0].isMeta &&
    messages[0].message.content === PTL_RETRY_MARKER
      ? messages.slice(1)
      : messages

  const groups = groupMessagesByApiRound(input)
  if (groups.length < 2) return null

  const tokenGap = getPromptTooLongTokenGap(ptlResponse)
  let dropCount: number
  if (tokenGap !== undefined) {
    let acc = 0
    dropCount = 0
    for (const g of groups) {
      acc += roughTokenCountEstimationForMessages(g)
      dropCount++
      if (acc >= tokenGap) break
    }
  } else {
    dropCount = Math.max(1, Math.floor(groups.length * 0.2))
  }

  // Keep at least one group so there's something to summarize.
  dropCount = Math.min(dropCount, groups.length - 1)
  if (dropCount < 1) return null

  const sliced = groups.slice(dropCount).flat()
  // groupMessagesByApiRound puts the preamble in group 0 and starts every
  // subsequent group with an assistant message. Dropping group 0 leaves an
  // assistant-first sequence which the API rejects (first message must be
  // role=user). Prepend a synthetic user marker — ensureToolResultPairing
  // already handles any orphaned tool_results this creates.
  if (sliced[0]?.type === 'assistant') {
    return [
      createUserMessage({ content: PTL_RETRY_MARKER, isMeta: true }),
      ...sliced,
    ]
  }
  return sliced
}

function didCompactRetryOmitHistory(
  original: readonly Message[],
  summaryInput: readonly Message[],
  retained: readonly Message[] = [],
): boolean {
  const available = new Set(summaryInput.map(message => message.uuid))
  for (const message of retained) available.add(message.uuid)
  return original.some(message =>
    !available.has(message.uuid) &&
    !isVirtualConversationMessage(message) &&
    (message.type === 'user' ||
      (message.type === 'assistant' && !message.isApiErrorMessage) ||
      message.type === 'attachment' ||
      isSystemLocalCommandMessage(message)),
  )
}

export const ERROR_MESSAGE_PROMPT_TOO_LONG =
  'Conversation too long. Press esc twice to go up a few messages and try again.'
export const ERROR_MESSAGE_USER_ABORT = 'API Error: Request was aborted.'
export const ERROR_MESSAGE_INCOMPLETE_RESPONSE =
  'Compaction interrupted · This may be due to network issues — please try again.'

export interface CompactionResult {
  boundaryMarker: SystemMessage
  summaryMessages: UserMessage[]
  attachments: AttachmentMessage[]
  hookResults: Awaited<ReturnType<typeof processSessionStartHooks>>
  messagesToKeep?: Message[]
  userDisplayMessage?: string
  preCompactTokenCount?: number
  postCompactTokenCount?: number
  truePostCompactTokenCount?: number
  compactionUsage?: ReturnType<typeof getTokenUsage>
}

/**
 * Diagnosis context passed from autoCompactIfNeeded into compactConversation.
 * Lets the tengu_compact event disambiguate same-chain loops (H2) from
 * cross-agent (H1/H5) and manual-vs-auto (H3) compactions without joins.
 */
export type RecompactionInfo = {
  isRecompactionInChain: boolean
  turnsSincePreviousCompact: number
  previousCompactTurnId?: string
  autoCompactThreshold: number
  querySource?: QuerySource
}

/**
 * Build the base post-compact messages array from a CompactionResult.
 * This ensures consistent ordering across all compaction paths.
 * Order: boundaryMarker, summaryMessages, messagesToKeep, attachments, hookResults
 */
export function buildPostCompactMessages(result: CompactionResult): Message[] {
  return [
    result.boundaryMarker,
    ...result.summaryMessages,
    ...(result.messagesToKeep ?? []),
    ...result.attachments,
    ...result.hookResults,
  ]
}

export function getPostCompactShellTasks(context: ToolUseContext) {
  return Object.values(context.getAppState().tasks ?? {})
    .filter((task): task is LocalShellTaskState =>
      isLocalShellTask(task) &&
      task.isBackgrounded &&
      task.status === 'running' &&
      task.shellCommand != null &&
      task.agentId === context.agentId,
    )
    .slice(-POST_COMPACT_MAX_SHELL_TASKS)
}

/**
 * Stage a reusable host snapshot while validating a prepared summary. Ordinary
 * compactions commit discovery state immediately once the strategy is selected.
 */
export async function appendPostCompactRuntimeAttachments(
  result: CompactionResult,
  context: ToolUseContext,
  messages: Message[] = context.messages,
  stage?: { snapshot?: PostCompactRuntimeSnapshot },
): Promise<CompactionResult> {
  const kept = result.messagesToKeep ?? []
  const keptUuids = new Set(kept.map(message => message.uuid))
  const boundary = result.boundaryMarker
  if (feature('AUTO_MODE_CONTEXTUAL_REVIEW') && context.agentId === undefined &&
      isCompactBoundaryMessage(boundary) && boundary.compactMetadata.trigger === 'auto' &&
      context.getAppState().toolPermissionContext.mode === 'auto') {
    const anchor = result.summaryMessages.at(-1)?.uuid
    const active = getMessagesAfterCompactBoundary(messages)
    const extra = activeCompactionProposalPair(active).filter(message => !keptUuids.has(message.uuid))
    if (anchor && extra.length) {
      const messagesToKeep = [...extra, ...kept]
      const boundaryMarker = annotateBoundaryWithPreservedSegment(boundary, anchor as UUID, messagesToKeep, active)
      // Legacy archival display still uses the original contiguous suffix.
      const segment = boundary.compactMetadata.preservedSegment
      if (segment) boundaryMarker.compactMetadata.preservedSegment = segment
      result = { ...result, boundaryMarker, messagesToKeep,
        ...(result.truePostCompactTokenCount !== undefined && { truePostCompactTokenCount:
          result.truePostCompactTokenCount + roughTokenCountEstimationForMessages(extra) }),
      }
      for (const message of extra) keptUuids.add(message.uuid)
    }
  }
  const permissionDecisions = [...positionPermissionDecisionContexts(messages)]
    .filter(([message]) => !keptUuids.has(message.uuid))
    .flatMap(([, records]) => records)
  if (permissionDecisions.length > 0 || result.boundaryMarker.permissionDecisions !== undefined) {
    result = {
      ...result,
      boundaryMarker: { ...result.boundaryMarker, permissionDecisions },
    }
  }
  const provider = context.getPostCompactRuntimeAttachments
  let attachments: Attachment[] = []
  if (provider) {
    try {
      const runtime = await provider({
        preservedMessages: result.messagesToKeep ?? [],
        sourceMessages: messages,
        agentId: context.agentId,
        ...(stage && { saveSnapshot: (snapshot: PostCompactRuntimeSnapshot) => { stage.snapshot = snapshot } }),
      })
      if (Array.isArray(runtime)) attachments = [...runtime]
    } catch (error) {
      // Runtime state is advisory. A host outage must not fail compaction.
      logError(error)
    }
    if (stage && !stage.snapshot) {
      // A static provider needs no reprojection. Cache a failed lookup too.
      const captured = [...attachments]
      stage.snapshot = () => captured
    }
  }
  const restoredMessages = [...(result.messagesToKeep ?? []), ...result.attachments]
  attachments.push(...compactCodeModeReceipts(messages, restoredMessages))
  try {
    const listing = await getPostCompactSkillListingAttachment(
      context, getMessagesAfterCompactBoundary(messages), restoredMessages,
    )
    if (listing) attachments.push(listing)
  } catch (error) {
    logError(error)
  }
  try {
    attachments.push(...await getPostCompactTaskAttachments(
      messages, restoredMessages, context,
    ))
  } catch (error) {
    logError(error)
  }
  // The launch receipt may have been compacted away while the command is still running.
  for (const task of getPostCompactShellTasks(context)) {
    attachments.push({
      type: 'task_status',
      taskId: task.id,
      taskType: 'local_bash',
      status: 'running',
      description: task.description.replace(/\s+/g, ' ').trim().slice(0, 120),
      deltaSummary: null,
    })
  }

  const runtimeMessages = attachments.map(createAttachmentMessage)
  if (!stage) reconcilePostCompactSkillListingState(context, messages, [...restoredMessages, ...runtimeMessages])
  if (attachments.length === 0) return result

  const nextResult: CompactionResult = {
    ...result,
    attachments: [
      ...result.attachments,
      ...runtimeMessages,
    ],
  }

  if (result.truePostCompactTokenCount !== undefined || attachments.some(a =>
    (a.type === 'todo_reminder' || a.type === 'task_reminder') && a.compactState)) {
    nextResult.truePostCompactTokenCount =
      roughTokenCountEstimationForMessages(
        buildPostCompactMessages(nextResult),
      )
  }

  return nextResult
}

/**
 * Annotate a compact boundary with relink metadata for messagesToKeep.
 * Preserved messages keep their original parentUuids on disk (dedup-skipped);
 * the loader uses this to patch head→anchor and anchor's-other-children→tail.
 *
 * `anchorUuid` = what sits immediately before the preserved head in the desired
 * chain:
 *   - suffix-preserving (reactive/session-memory): last summary message
 *   - prefix-preserving (partial compact): the boundary itself
 *
 * Endpoints are the first and last DURABLE messages, not keep[0]/keep.at(-1).
 * A non-persisted head never reaches the transcript, so naming it breaks the
 * resume walk and costs the whole preserved suffix.
 */
export function annotateBoundaryWithPreservedSegment(
  boundary: SystemCompactBoundaryMessage,
  anchorUuid: UUID,
  messagesToKeep: readonly Message[] | undefined,
  allMessages: readonly Message[] = messagesToKeep ?? [],
): SystemCompactBoundaryMessage {
  const keep = messagesToKeep ?? []
  if (keep.length === 0) return boundary

  const durable = cleanMessagesForLogging([...keep], allMessages)
  // Nothing survives to disk, so there is no chain for resume to rebuild.
  if (durable.length === 0) return boundary

  const durableUuids = durable.map(message => message.uuid)
  const liveUuids = keep.map(message => message.uuid)

  return {
    ...boundary,
    compactMetadata: {
      ...boundary.compactMetadata,
      preservedSegment: {
        headUuid: durableUuids[0]!,
        anchorUuid,
        tailUuid: durableUuids.at(-1)!,
      },
      preservedMessages: {
        anchorUuid,
        durableUuids,
        ...(liveUuids.length !== durableUuids.length && { liveUuids }),
      },
    },
  }
}

/**
 * Merges user-supplied custom instructions with hook-provided instructions.
 * User instructions come first; hook instructions are appended.
 * Empty strings normalize to undefined.
 */
export function mergeHookInstructions(
  userInstructions: string | undefined,
  hookInstructions: string | undefined,
): string | undefined {
  if (!hookInstructions) return userInstructions || undefined
  if (!userInstructions) return hookInstructions
  return `${userInstructions}\n\n${hookInstructions}`
}

/**
 * Creates a compact version of a conversation by summarizing older messages
 * and preserving recent conversation history.
 */
export async function compactConversation(
  messages: Message[],
  context: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  suppressFollowUpQuestions: boolean,
  customInstructions?: string,
  isAutoCompact: boolean = false,
  recompactionInfo?: RecompactionInfo,
): Promise<CompactionResult> {
  try {
    if (messages.length === 0) {
      throw new Error(ERROR_MESSAGE_NOT_ENOUGH_MESSAGES)
    }

    const __timeSpan = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      return await fn()
    }

    const preCompactTokenCount = tokenCountWithEstimation(messages)

    const appState = context.getAppState()
    void logPermissionContextForAnts(appState.toolPermissionContext, 'summary')

    context.onCompactProgress?.({
      type: 'hooks_start',
      hookType: 'pre_compact',
    })

    // Execute PreCompact hooks
    context.setSDKStatus?.('compacting')
    const hookResult = await __timeSpan('pre_compact_hooks', () =>
      executePreCompactHooks(
        {
          trigger: isAutoCompact ? 'auto' : 'manual',
          customInstructions: customInstructions ?? null,
        },
        context.abortController.signal,
      ),
    )
    customInstructions = mergeHookInstructions(
      customInstructions,
      hookResult.newCustomInstructions,
    )
    const userDisplayMessage = hookResult.userDisplayMessage

    // Show requesting mode with up arrow and custom message
    context.setStreamMode?.('requesting')
    context.setResponseLength?.(() => 0)
    context.onCompactProgress?.({ type: 'compact_start' })

    // 3P default: true — forked-agent path reuses main conversation's prompt cache.
    // Experiment (Jan 2026) confirmed: false path is 98% cache miss, costs ~0.76% of
    // fleet cache_creation (~38B tok/day), concentrated in ephemeral envs (CCR/GHA/SDK)
    // with cold GB cache and 3P providers where GB is disabled. GB gate kept as kill-switch.
    const promptCacheSharingEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_compact_cache_prefix',
      true,
    )

    const compactPrompt = getCompactPrompt(
      customInstructions,
      resolveRequestProvider(
        context.options.mainLoopModel,
        context.options.mainLoopProvider,
      ),
    )
    const summaryRequest = createUserMessage({
      content: compactPrompt,
    })

    let messagesToSummarize = messages
    let retryCacheSafeParams = cacheSafeParams
    let summaryResponse: AssistantMessage
    let summary: string | null
    let ptlAttempts = 0
    for (;;) {
      const __streamLabel = `stream_summary_attempt_${ptlAttempts + 1}`
      summaryResponse = await __timeSpan(__streamLabel, () =>
        streamCompactSummary({
          messages: messagesToSummarize,
          summaryRequest,
          appState,
          context,
          preCompactTokenCount,
          cacheSafeParams: retryCacheSafeParams,
        }),
      )
      summary = getAssistantMessageText(summaryResponse)
      if (getCompactLimitStopReason(summaryResponse) !== 'model_context_window_exceeded' &&
          !summary?.startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE)) break

      // CC-1180: compact request itself hit prompt-too-long. Truncate the
      // oldest API-round groups and retry rather than leaving the user stuck.
      ptlAttempts++
      const truncated =
        ptlAttempts <= MAX_PTL_RETRIES
          ? truncateHeadForPTLRetry(messagesToSummarize, summaryResponse)
          : null
      if (!truncated) {
        logEvent('tengu_compact_failed', {
          reason:
            'prompt_too_long' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          preCompactTokenCount,
          promptCacheSharingEnabled,
          ptlAttempts,
        })
        throw new Error(ERROR_MESSAGE_PROMPT_TOO_LONG)
      }
      logEvent('tengu_compact_ptl_retry', {
        attempt: ptlAttempts,
        droppedMessages: messagesToSummarize.length - truncated.length,
        remainingMessages: truncated.length,
      })
      messagesToSummarize = truncated
      // The forked-agent path reads from cacheSafeParams.forkContextMessages,
      // not the messages param — thread the truncated set through both paths.
      retryCacheSafeParams = {
        ...retryCacheSafeParams,
        forkContextMessages: truncated,
      }
    }

    if (!summary) {
      logForDebugging(
        `Compact failed: no summary text in response. Response: ${jsonStringify(summaryResponse)}`,
        { level: 'error' },
      )
      logEvent('tengu_compact_failed', {
        reason:
          'no_summary' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        preCompactTokenCount,
        promptCacheSharingEnabled,
      })
      throw new Error(
        `Failed to generate conversation summary - response did not contain valid text content`,
      )
    } else if (
      summaryResponse.isApiErrorMessage ||
      startsWithApiErrorPrefix(summary)
    ) {
      logEvent('tengu_compact_failed', {
        reason:
          'api_error' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        preCompactTokenCount,
        promptCacheSharingEnabled,
      })
      throw new Error(summary)
    }

    // Store the current file state before clearing
    const preCompactReadFileState = cacheToObject(context.readFileState)

    // Clear the cache
    context.readFileState.clear()
    context.loadedNestedMemoryPaths?.clear()

    // Skill listing dedup stays intact. The selected result restores lost
    // discoveries through appendPostCompactRuntimeAttachments.

    // Run async attachment generation in parallel
    const [fileAttachments, asyncAgentAttachments] = await __timeSpan(
      'post_compact_file_attachments',
      () =>
        Promise.all([
          createPostCompactFileAttachments(
            preCompactReadFileState,
            context,
            POST_COMPACT_MAX_FILES_TO_RESTORE,
          ),
          createAsyncAgentAttachmentsIfNeeded(context),
        ]),
    )

    const postCompactFileAttachments: AttachmentMessage[] = [
      ...fileAttachments,
      ...asyncAgentAttachments,
    ]
    const planAttachment = createPlanAttachmentIfNeeded(context.agentId)
    if (planAttachment) {
      postCompactFileAttachments.push(planAttachment)
    }

    // Add plan mode instructions if currently in plan mode, so the model
    // continues operating in plan mode after compaction
    const planModeAttachment = await __timeSpan('plan_mode_attachment', () =>
      createPlanModeAttachmentIfNeeded(context),
    )
    if (planModeAttachment) {
      postCompactFileAttachments.push(planModeAttachment)
    }

    // Add skill attachment if skills were invoked in this session
    const skillAttachment = createSkillAttachmentIfNeeded(context.agentId, context.getAppState().threadGoal)
    if (skillAttachment) {
      postCompactFileAttachments.push(skillAttachment)
    }

    // Compaction ate prior delta attachments. Re-announce from the current
    // state so the model has tool/instruction context on the first
    // post-compact turn. Empty message history → diff against nothing →
    // announces the full set.
    for (const att of getDeferredToolsDeltaAttachment(
      context.options.tools,
      context.options.mainLoopModel,
      [],
      { callSite: 'compact_full' },
      context.options.mainLoopProvider,
    )) {
      postCompactFileAttachments.push(createAttachmentMessage(att))
    }
    for (const att of getAgentListingDeltaAttachment(context, [])) {
      postCompactFileAttachments.push(createAttachmentMessage(att))
    }
    for (const att of getMcpInstructionsDeltaAttachment(
      context.options.mcpClients,
      context.options.tools,
      context.options.mainLoopModel,
      [],
      messages,
    )) {
      postCompactFileAttachments.push(createAttachmentMessage(att))
    }

    context.onCompactProgress?.({
      type: 'hooks_start',
      hookType: 'session_start',
    })
    // Execute SessionStart hooks after successful compaction
    const hookMessages = await __timeSpan('session_start_hooks', () =>
      processSessionStartHooks('compact', {
        model: context.options.mainLoopModel,
      }),
    )

    // Create the compact boundary marker and summary messages before the
    // event so we can compute the true resulting-context size.
    const boundaryMarker = createCompactBoundaryMessage(
      isAutoCompact ? 'auto' : 'manual',
      preCompactTokenCount ?? 0,
      messages.at(-1)?.uuid,
    )
    // Carry loaded-tool state — the summary doesn't preserve tool_reference
    // blocks, so the post-compact schema filter needs this to keep sending
    // already-loaded deferred tool schemas to the API.
    const preCompactDiscovered = extractDiscoveredToolNames(messages)
    if (preCompactDiscovered.size > 0) {
      boundaryMarker.compactMetadata.preCompactDiscoveredTools = [
        ...preCompactDiscovered,
      ].sort()
    }

    const transcriptPath = context.agentId
      ? getAgentTranscriptPath(context.agentId)
      : getTranscriptPath()
    const summaryMessages: UserMessage[] = [
      createUserMessage({
        content: getCompactUserSummaryMessage(summary, {
          trigger: isAutoCompact && suppressFollowUpQuestions ? 'auto' : 'manual',
          transcriptPath,
          historyOmitted:
            ptlAttempts > 0 && didCompactRetryOmitHistory(messages, messagesToSummarize),
        }),
        isCompactSummary: true,
        summarizedRelayedInput: summarizedRelayedInput(messages),
        isVisibleInTranscriptOnly: true,
      }),
    ]

    // Previously "postCompactTokenCount" — renamed because this is the
    // compact API call's total usage (input_tokens ≈ preCompactTokenCount),
    // NOT the size of the resulting context. Kept for event-field continuity.
    const compactionCallTotalTokens = tokenCountFromLastAPIResponse([
      summaryResponse,
    ])

    // Message-payload estimate of the resulting context. The next iteration's
    // shouldAutoCompact will see this PLUS ~20-40K for system prompt + tools +
    // userContext (via API usage.input_tokens). So `willRetriggerNextTurn: true`
    // is a strong signal; `false` may still retrigger when this is close to threshold.
    const truePostCompactTokenCount = roughTokenCountEstimationForMessages([
      boundaryMarker,
      ...summaryMessages,
      ...postCompactFileAttachments,
      ...hookMessages,
    ])

    // Extract compaction API usage metrics
    const compactionUsage = getTokenUsage(summaryResponse)

    const querySourceForEvent =
      recompactionInfo?.querySource ?? context.options.querySource ?? 'unknown'

    logEvent('tengu_compact', {
      preCompactTokenCount,
      // Kept for continuity — semantically the compact API call's total usage
      postCompactTokenCount: compactionCallTotalTokens,
      truePostCompactTokenCount,
      autoCompactThreshold: recompactionInfo?.autoCompactThreshold ?? -1,
      willRetriggerNextTurn:
        recompactionInfo !== undefined &&
        truePostCompactTokenCount >= recompactionInfo.autoCompactThreshold,
      isAutoCompact,
      querySource:
        querySourceForEvent as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryChainId: (context.queryTracking?.chainId ??
        '') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: context.queryTracking?.depth ?? -1,
      isRecompactionInChain: recompactionInfo?.isRecompactionInChain ?? false,
      turnsSincePreviousCompact:
        recompactionInfo?.turnsSincePreviousCompact ?? -1,
      previousCompactTurnId: (recompactionInfo?.previousCompactTurnId ??
        '') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      compactionInputTokens: compactionUsage?.input_tokens,
      compactionOutputTokens: compactionUsage?.output_tokens,
      compactionCacheReadTokens: compactionUsage?.cache_read_input_tokens ?? 0,
      compactionCacheCreationTokens:
        compactionUsage?.cache_creation_input_tokens ?? 0,
      compactionTotalTokens: compactionUsage
        ? compactionUsage.input_tokens +
          (compactionUsage.cache_creation_input_tokens ?? 0) +
          (compactionUsage.cache_read_input_tokens ?? 0) +
          compactionUsage.output_tokens
        : 0,
      promptCacheSharingEnabled,
      // analyzeContext walks every content block (~11ms on a 4.5K-message
      // session) purely for this telemetry breakdown. Computed here, past
      // the compaction-API await, so the sync walk doesn't starve the
      // render loop before compaction even starts. Same deferral pattern
      // as reactiveCompact.ts.
      ...(() => {
        try {
          return tokenStatsToStatsigMetrics(analyzeContext(messages))
        } catch (error) {
          logError(error as Error)
          return {}
        }
      })(),
    })

    // Reset cache read baseline so the post-compact drop isn't flagged as a break
    if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
      notifyCompaction(
        context.options.querySource ?? 'compact',
        context.agentId,
      )
    }
    markPostCompaction()

    // Re-append session metadata (custom title, tag) so it stays within
    // the 16KB tail window that readLiteMetadata reads for --resume display.
    // Without this, enough post-compaction messages push the metadata entry
    // out of the window, causing --resume to show the auto-generated title
    // instead of the user-set session name.
    reAppendSessionMetadata()

    // Write a reduced transcript segment for the pre-compaction messages
    // (assistant mode only). Fire-and-forget — errors are logged internally.
    if (feature('KAIROS')) {
      void sessionTranscriptModule?.writeSessionTranscriptSegment(messages)
    }

    context.onCompactProgress?.({
      type: 'hooks_start',
      hookType: 'post_compact',
    })
    const postCompactHookResult = await __timeSpan('post_compact_hooks', () =>
      executePostCompactHooks(
        {
          trigger: isAutoCompact ? 'auto' : 'manual',
          compactSummary: summary,
        },
        context.abortController.signal,
      ),
    )

    const combinedUserDisplayMessage = [
      userDisplayMessage,
      postCompactHookResult.userDisplayMessage,
    ]
      .filter(Boolean)
      .join('\n')

    return {
      boundaryMarker,
      summaryMessages,
      attachments: postCompactFileAttachments,
      hookResults: hookMessages,
      userDisplayMessage: combinedUserDisplayMessage || undefined,
      preCompactTokenCount,
      postCompactTokenCount: compactionCallTotalTokens,
      truePostCompactTokenCount,
      compactionUsage,
    }
  } catch (error) {
    // Only show the error notification for manual /compact.
    // Auto-compact failures are retried on the next turn and the
    // notification is confusing when compaction eventually succeeds.
    if (!isAutoCompact) {
      addErrorNotificationIfNeeded(error, context)
    }
    throw error
  } finally {
    context.setStreamMode?.('requesting')
    context.setResponseLength?.(() => 0)
    context.onCompactProgress?.({ type: 'compact_end' })
    context.setSDKStatus?.(null)
  }
}

/**
 * Performs a partial compaction around the selected message index.
 * Direction 'from': summarizes messages after the index, keeps earlier ones.
 *   Prompt cache for kept (earlier) messages is preserved.
 * Direction 'up_to': summarizes messages before the index, keeps later ones.
 *   Prompt cache is invalidated since the summary precedes the kept messages.
 */
export async function partialCompactConversation(
  allMessages: Message[],
  pivotIndex: number,
  context: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  userFeedback?: string,
  direction: PartialCompactDirection = 'from',
): Promise<CompactionResult> {
  try {
    const messagesToSummarize =
      direction === 'up_to'
        ? allMessages.slice(0, pivotIndex)
        : allMessages.slice(pivotIndex)
    // 'up_to' must strip old compact boundaries/summaries: for 'up_to',
    // summary_B sits BEFORE kept, so a stale boundary_A in kept wins
    // findLastCompactBoundaryIndex's backward scan and drops summary_B.
    // 'from' keeps them: summary_B sits AFTER kept (backward scan still
    // works), and removing an old summary would lose its covered history.
    const messagesToKeep =
      direction === 'up_to'
        ? allMessages
            .slice(pivotIndex)
            .filter(
              m =>
                m.type !== 'progress' &&
                !isCompactBoundaryMessage(m) &&
                !(m.type === 'user' && m.isCompactSummary),
            )
        : allMessages.slice(0, pivotIndex).filter(m => m.type !== 'progress')

    if (messagesToSummarize.length === 0) {
      throw new Error(
        direction === 'up_to'
          ? 'Nothing to summarize before the selected message.'
          : 'Nothing to summarize after the selected message.',
      )
    }

    const preCompactTokenCount = tokenCountWithEstimation(allMessages)
    context.onCompactProgress?.({
      type: 'hooks_start',
      hookType: 'pre_compact',
    })

    context.setSDKStatus?.('compacting')
    const hookResult = await executePreCompactHooks(
      {
        trigger: 'manual',
        customInstructions: null,
      },
      context.abortController.signal,
    )

    // Merge hook instructions with user feedback
    let customInstructions: string | undefined
    if (hookResult.newCustomInstructions && userFeedback) {
      customInstructions = `${hookResult.newCustomInstructions}\n\nUser context: ${userFeedback}`
    } else if (hookResult.newCustomInstructions) {
      customInstructions = hookResult.newCustomInstructions
    } else if (userFeedback) {
      customInstructions = `User context: ${userFeedback}`
    }

    context.setStreamMode?.('requesting')
    context.setResponseLength?.(() => 0)
    context.onCompactProgress?.({ type: 'compact_start' })

    const compactPrompt = getPartialCompactPrompt(
      customInstructions,
      direction,
      resolveRequestProvider(
        context.options.mainLoopModel,
        context.options.mainLoopProvider,
      ),
    )
    const summaryRequest = createUserMessage({
      content: compactPrompt,
    })

    const failureMetadata = {
      preCompactTokenCount,
      direction:
        direction as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      messagesSummarized: messagesToSummarize.length,
    }

    // 'up_to' prefix hits cache directly; 'from' sends all (tail wouldn't cache).
    // PTL retry breaks the cache prefix but unblocks the user (CC-1180).
    let apiMessages = direction === 'up_to' ? messagesToSummarize : allMessages
    let retryCacheSafeParams =
      direction === 'up_to'
        ? { ...cacheSafeParams, forkContextMessages: messagesToSummarize }
        : cacheSafeParams
    let summaryResponse: AssistantMessage
    let summary: string | null
    let ptlAttempts = 0
    for (;;) {
      summaryResponse = await streamCompactSummary({
        messages: apiMessages,
        summaryRequest,
        appState: context.getAppState(),
        context,
        preCompactTokenCount,
        cacheSafeParams: retryCacheSafeParams,
      })
      summary = getAssistantMessageText(summaryResponse)
      if (getCompactLimitStopReason(summaryResponse) !== 'model_context_window_exceeded' &&
          !summary?.startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE)) break

      ptlAttempts++
      const truncated =
        ptlAttempts <= MAX_PTL_RETRIES
          ? truncateHeadForPTLRetry(apiMessages, summaryResponse)
          : null
      if (!truncated) {
        logEvent('tengu_partial_compact_failed', {
          reason:
            'prompt_too_long' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          ...failureMetadata,
          ptlAttempts,
        })
        throw new Error(ERROR_MESSAGE_PROMPT_TOO_LONG)
      }
      logEvent('tengu_compact_ptl_retry', {
        attempt: ptlAttempts,
        droppedMessages: apiMessages.length - truncated.length,
        remainingMessages: truncated.length,
        path: 'partial' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      apiMessages = truncated
      retryCacheSafeParams = {
        ...retryCacheSafeParams,
        forkContextMessages: truncated,
      }
    }
    if (!summary) {
      logEvent('tengu_partial_compact_failed', {
        reason:
          'no_summary' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...failureMetadata,
      })
      throw new Error(
        'Failed to generate conversation summary - response did not contain valid text content',
      )
    } else if (
      summaryResponse.isApiErrorMessage ||
      startsWithApiErrorPrefix(summary)
    ) {
      logEvent('tengu_partial_compact_failed', {
        reason:
          'api_error' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...failureMetadata,
      })
      throw new Error(summary)
    }

    // Store the current file state before clearing
    const preCompactReadFileState = cacheToObject(context.readFileState)
    context.readFileState.clear()
    context.loadedNestedMemoryPaths?.clear()
    // Skill listing dedup stays intact across partial compaction as well.

    const [fileAttachments, asyncAgentAttachments] = await Promise.all([
      createPostCompactFileAttachments(
        preCompactReadFileState,
        context,
        POST_COMPACT_MAX_FILES_TO_RESTORE,
        messagesToKeep,
      ),
      createAsyncAgentAttachmentsIfNeeded(context),
    ])

    const postCompactFileAttachments: AttachmentMessage[] = [
      ...fileAttachments,
      ...asyncAgentAttachments,
    ]
    const planAttachment = createPlanAttachmentIfNeeded(context.agentId)
    if (planAttachment) {
      postCompactFileAttachments.push(planAttachment)
    }

    // Add plan mode instructions if currently in plan mode
    const planModeAttachment = await createPlanModeAttachmentIfNeeded(context)
    if (planModeAttachment) {
      postCompactFileAttachments.push(planModeAttachment)
    }

    const skillAttachment = createSkillAttachmentIfNeeded(context.agentId, context.getAppState().threadGoal)
    if (skillAttachment) {
      postCompactFileAttachments.push(skillAttachment)
    }

    // Re-announce only what was in the summarized portion — messagesToKeep
    // is scanned, so anything already announced there is skipped.
    for (const att of getDeferredToolsDeltaAttachment(
      context.options.tools,
      context.options.mainLoopModel,
      messagesToKeep,
      { callSite: 'compact_partial' },
      context.options.mainLoopProvider,
    )) {
      postCompactFileAttachments.push(createAttachmentMessage(att))
    }
    for (const att of getAgentListingDeltaAttachment(context, messagesToKeep)) {
      postCompactFileAttachments.push(createAttachmentMessage(att))
    }
    for (const att of getMcpInstructionsDeltaAttachment(
      context.options.mcpClients,
      context.options.tools,
      context.options.mainLoopModel,
      messagesToKeep,
      messagesToSummarize,
    )) {
      postCompactFileAttachments.push(createAttachmentMessage(att))
    }

    context.onCompactProgress?.({
      type: 'hooks_start',
      hookType: 'session_start',
    })
    const hookMessages = await processSessionStartHooks('compact', {
      model: context.options.mainLoopModel,
    })

    const postCompactTokenCount = tokenCountFromLastAPIResponse([
      summaryResponse,
    ])
    const compactionUsage = getTokenUsage(summaryResponse)

    logEvent('tengu_partial_compact', {
      preCompactTokenCount,
      postCompactTokenCount,
      messagesKept: messagesToKeep.length,
      messagesSummarized: messagesToSummarize.length,
      direction:
        direction as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      hasUserFeedback: !!userFeedback,
      trigger:
        'message_selector' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      compactionInputTokens: compactionUsage?.input_tokens,
      compactionOutputTokens: compactionUsage?.output_tokens,
      compactionCacheReadTokens: compactionUsage?.cache_read_input_tokens ?? 0,
      compactionCacheCreationTokens:
        compactionUsage?.cache_creation_input_tokens ?? 0,
    })

    // Progress messages aren't loggable, so forkSessionImpl would null out
    // a logicalParentUuid pointing at one. Both directions skip them.
    const lastPreCompactUuid =
      direction === 'up_to'
        ? allMessages.slice(0, pivotIndex).findLast(m => m.type !== 'progress')
            ?.uuid
        : messagesToKeep.at(-1)?.uuid
    const boundaryMarker = createCompactBoundaryMessage(
      'manual',
      preCompactTokenCount ?? 0,
      lastPreCompactUuid,
      userFeedback,
      messagesToSummarize.length,
    )
    // allMessages not just messagesToSummarize — set union is idempotent,
    // simpler than tracking which half each tool lived in.
    const preCompactDiscovered = extractDiscoveredToolNames(allMessages)
    if (preCompactDiscovered.size > 0) {
      boundaryMarker.compactMetadata.preCompactDiscoveredTools = [
        ...preCompactDiscovered,
      ].sort()
    }

    const transcriptPath = context.agentId
      ? getAgentTranscriptPath(context.agentId)
      : getTranscriptPath()
    const summaryMessages: UserMessage[] = [
      createUserMessage({
        content: getCompactUserSummaryMessage(summary, {
          trigger: 'manual',
          transcriptPath,
          retainedMessages: messagesToKeep.length > 0
            ? direction === 'from' ? 'before' : 'after'
            : undefined,
          historyOmitted: ptlAttempts > 0 &&
            didCompactRetryOmitHistory(messagesToSummarize, apiMessages, messagesToKeep),
        }),
        isCompactSummary: true,
        summarizedRelayedInput: summarizedRelayedInput(messagesToSummarize),
        ...(messagesToKeep.length > 0
          ? {
              summarizeMetadata: {
                messagesSummarized: messagesToSummarize.length,
                userContext: userFeedback,
                direction,
              },
            }
          : { isVisibleInTranscriptOnly: true as const }),
      }),
    ]

    if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
      notifyCompaction(
        context.options.querySource ?? 'compact',
        context.agentId,
      )
    }
    markPostCompaction()

    // Re-append session metadata (custom title, tag) so it stays within
    // the 16KB tail window that readLiteMetadata reads for --resume display.
    reAppendSessionMetadata()

    if (feature('KAIROS')) {
      void sessionTranscriptModule?.writeSessionTranscriptSegment(
        messagesToSummarize,
      )
    }

    context.onCompactProgress?.({
      type: 'hooks_start',
      hookType: 'post_compact',
    })
    const postCompactHookResult = await executePostCompactHooks(
      {
        trigger: 'manual',
        compactSummary: summary,
      },
      context.abortController.signal,
    )

    // 'from': prefix-preserving → boundary; 'up_to': suffix → last summary
    const anchorUuid =
      direction === 'up_to'
        ? (summaryMessages.at(-1)?.uuid ?? boundaryMarker.uuid)
        : boundaryMarker.uuid
    const result: CompactionResult = {
      boundaryMarker: annotateBoundaryWithPreservedSegment(
        boundaryMarker,
        anchorUuid,
        messagesToKeep,
        allMessages,
      ),
      summaryMessages,
      messagesToKeep,
      attachments: postCompactFileAttachments,
      hookResults: hookMessages,
      userDisplayMessage: postCompactHookResult.userDisplayMessage,
      preCompactTokenCount,
      postCompactTokenCount,
      compactionUsage,
    }
    return appendPostCompactRuntimeAttachments(result, context, allMessages)
  } catch (error) {
    addErrorNotificationIfNeeded(error, context)
    throw error
  } finally {
    context.setStreamMode?.('requesting')
    context.setResponseLength?.(() => 0)
    context.onCompactProgress?.({ type: 'compact_end' })
    context.setSDKStatus?.(null)
  }
}

function addErrorNotificationIfNeeded(
  error: unknown,
  context: Pick<ToolUseContext, 'addNotification'>,
) {
  if (
    !hasExactErrorMessage(error, ERROR_MESSAGE_USER_ABORT) &&
    !hasExactErrorMessage(error, ERROR_MESSAGE_NOT_ENOUGH_MESSAGES)
  ) {
    context.addNotification?.({
      key: 'error-compacting-conversation',
      text: 'Error compacting conversation',
      priority: 'immediate',
      color: 'error',
    })
  }
}

export function createCompactCanUseTool(): CanUseToolFn {
  return async () => ({
    behavior: 'deny' as const,
    message: 'Tool use is not allowed during compaction',
    decisionReason: {
      type: 'other' as const,
      reason: 'compaction agent should only produce text summary',
    },
  })
}

function isCompleteCompactSummary(
  text: string,
  requireSummaryBlock = false,
): boolean {
  // Older/plain-text summaries remain valid, but tagged output must contain a
  // complete nonempty summary rather than a drafting block or continuation tail.
  if (!/<\/?(?:analysis|summary)>/.test(text)) {
    return !requireSummaryBlock && text.trim().length > 0
  }
  return /^(?:<analysis>[\s\S]*?<\/analysis>\s*)?<summary>\s*\S[\s\S]*<\/summary>\s*$/.test(
    text.trim(),
  )
}

function isCompactSummaryRecovery(message: Message): boolean {
  return (message.type === 'assistant' && message.isApiErrorMessage === true &&
    getCompactLimitStopReason(message) === 'max_tokens') ||
    (message.type === 'system' && message.subtype === 'transport_recovery') ||
    (message.type === 'user' && message.isMeta === true &&
      message.message.content === COMPACT_OUTPUT_CONTINUATION_PROMPT)
}

function compactSummaryText(messages: Message[]): string {
  return messages
    .flatMap(message => message.type === 'assistant' && !message.isApiErrorMessage
      ? message.message.content
      : [],
    )
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

export function assembleCompactSummaryResponse(
  messages: Message[],
  requireSummaryBlock = false,
): AssistantMessage | undefined {
  const response = getLastAssistantMessage(messages)
  // A failed continuation must not turn an earlier partial summary into success.
  if (!response || response.isApiErrorMessage) return response
  const lastTextBlock = response.message.content.findLast(
    block => block.type === 'text',
  )
  if (!lastTextBlock) return undefined

  const lastText = compactSummaryText([response])
  if (
    startsWithApiErrorPrefix(lastText.trim()) ||
    lastText.trim().startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE)
  ) {
    return response
  }
  // A replacement can itself hit the limit. Only a new provider attempt
  // may restart the wrapper; quoted tags inside one response are literal.
  let text = ''
  let start = 0
  for (let i = 0; i <= messages.length; i++) {
    if (i < messages.length && !isCompactSummaryRecovery(messages[i]!)) continue
    const fragment = compactSummaryText(messages.slice(start, i))
    if (/^\s*<(?:summary|analysis)>/.test(fragment)) text = ''
    text += fragment
    start = i + 1
  }
  if (!isCompleteCompactSummary(text, requireSummaryBlock)) return undefined

  // Query yields one message per content block, including sealed partial text
  // before a transport continuation. Keep those bytes, not just the final block.
  return {
    ...response,
    message: {
      ...response.message,
      content: [{ ...lastTextBlock, text }],
    },
  }
}

/**
 * Runs the summarizer fork for one candidate message set.
 *
 * Exported for reactiveCompact.ts, which drives its own retry ladder (widen the
 * preserved suffix) instead of this file's head-truncation one. Callers must
 * narrow BOTH `messages` and `cacheSafeParams.forkContextMessages` on a retry —
 * the cache-sharing path reads only the latter.
 */
export async function streamCompactSummary({
  messages,
  summaryRequest,
  appState,
  context,
  preCompactTokenCount,
  cacheSafeParams,
}: {
  messages: Message[]
  summaryRequest: UserMessage
  appState: Awaited<ReturnType<ToolUseContext['getAppState']>>
  context: ToolUseContext
  preCompactTokenCount: number
  cacheSafeParams: CacheSafeParams
}): Promise<AssistantMessage> {
  const signal = context.abortController.signal
  if (signal.aborted) {
    throw new APIUserAbortError()
  }
  const requestContent = summaryRequest.message.content
  const model = context.options.mainLoopModel
  const provider = resolveRequestProvider(model, context.options.mainLoopProvider)
  const requireSummaryBlock =
    typeof requestContent === 'string'
      ? requestContent.includes('<summary>')
      : requestContent.some(
          block => block.type === 'text' && block.text.includes('<summary>'),
        )
  let correctionRequested = false
  let shorterSummaryRequested = false
  let compactRetryTransport: 'http' | 'websocket' | undefined
  let outputCutoffCount = 0
  let fallbackConversationId: string | undefined
  const continuationMessages: Message[] = []
  const appendSummaryInstruction = (text: string) => {
    summaryRequest = createUserMessage({
      content: [
        ...(typeof requestContent === 'string'
          ? [{ type: 'text' as const, text: requestContent }]
          : requestContent),
        { type: 'text' as const, text },
      ],
    })
  }
  const requestSummaryCorrection = () => {
    correctionRequested = true
    logForDebugging(
      'Compact: missing or malformed summary; requesting one corrective retry',
    )
    appendSummaryInstruction(
      'Your previous response did not contain a complete, nonempty summary. Summarize the conversation provided above inside <summary></summary> tags. Do not answer the conversation’s latest request or continue its work. Return only the summary.',
    )
  }
  const requestShorterSummary = (cutoff: AssistantMessage) => {
    shorterSummaryRequested = true
    compactRetryTransport = cutoff.compactRetryTransport
    continuationMessages.length = 0
    const lengthTarget = provider === 'openai' ? '600 tokens' : '2,000 words'
    appendSummaryInstruction(
      `The previous summary repeatedly reached the output limit. Write a fresh, substantially shorter summary. Aim for at most ${lengthTarget} and use short bullets. Keep the latest requests and corrections, exact constraints and their attribution, decisions, current state, and pending work. Omit repetition and details that can be recovered. Return only a complete <summary></summary> block. Do not use tools, answer the conversation’s latest request, or continue its work.`,
    )
    logForDebugging(
      'Compact: output cutoff budget exhausted; requesting one shorter summary',
    )
  }
  // When prompt cache sharing is enabled, use forked agent to reuse the
  // main conversation's cached prefix (system prompt, tools, context messages).
  // Falls back to regular streaming path on failure.
  // 3P default: true — see comment at the other tengu_compact_cache_prefix read above.
  const promptCacheSharingEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_compact_cache_prefix',
    true,
  )
  // Send keep-alive signals during compaction to prevent remote session
  // WebSocket idle timeouts from dropping bridge connections. Compaction
  // API calls can take 5-10+ seconds, during which no other messages
  // flow through the transport — without keep-alives, the server may
  // close the WebSocket for inactivity.
  // Two signals: (1) PUT /worker heartbeat via sessionActivity, and
  // (2) re-emit 'compacting' status so the SDK event stream stays active
  // and the server doesn't consider the session stale.
  const activityInterval = isSessionActivityTrackingActive()
    ? setInterval(
        (statusSetter?: (status: 'compacting' | null) => void) => {
          sendSessionActivitySignal()
          statusSetter?.('compacting')
        },
        30_000,
        context.setSDKStatus,
      )
    : undefined

  try {
    if (promptCacheSharingEnabled) {
      let forkResult: Awaited<ReturnType<typeof runForkedAgent>> | undefined
      let forkRecovered = false
      try {
        // DO NOT set maxOutputTokens here. The fork piggybacks on the main thread's
        // prompt cache by sending identical cache-key params (system, tools, model,
        // messages prefix, thinking config). Setting maxOutputTokens would clamp
        // budget_tokens via Math.min(budget, maxOutputTokens-1) in claude.ts,
        // creating a thinking config mismatch that invalidates the cache.
        // The streaming fallback path (below) can safely set maxOutputTokensOverride
        // since it doesn't share cache with the main thread.
        forkResult = await runForkedAgent({
          promptMessages: [summaryRequest],
          cacheSafeParams,
          canUseTool: createCompactCanUseTool(),
          querySource: 'compact',
          forkLabel: 'compact',
          maxTurns: 1,
          skipCacheWrite: true,
          onMessage: message => {
            forkRecovered ||= isCompactSummaryRecovery(message)
          },
          // Pass the compact context's abortController so user Esc aborts the
          // fork — same signal the streaming fallback uses at
          // `signal: context.abortController.signal` below.
          overrides: { abortController: context.abortController },
        })
      } catch (error) {
        if (signal.aborted || error instanceof APIUserAbortError || forkRecovered) {
          throw error
        }
        logError(error)
        logEvent('tengu_compact_cache_sharing_fallback', {
          reason:
            'error' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          preCompactTokenCount,
        })
      }

      if (signal.aborted) throw new APIUserAbortError()
      if (forkResult) {
        const { messages: forkMessages, totalUsage } = forkResult
        const last = getLastAssistantMessage(forkMessages)
        const stopReason = getCompactLimitStopReason(last)
        if (hasCompactToolUse(forkMessages)) {
          throw new Error(ERROR_MESSAGE_INCOMPLETE_RESPONSE)
        }
        if (stopReason) {
          if (!last?.isApiErrorMessage) {
            throw new Error(ERROR_MESSAGE_INCOMPLETE_RESPONSE)
          }
          const cutoffs = forkMessages.filter(message =>
            message.type === 'assistant' && message.isApiErrorMessage &&
            getCompactLimitStopReason(message) === 'max_tokens',
          ).length
          if (
            stopReason !== 'max_tokens' ||
            cutoffs < COMPACT_OUTPUT_CUTOFF_ATTEMPT_LIMIT
          ) {
            return last
          }
          requestShorterSummary(last)
        } else {
          const assistantMsg = assembleCompactSummaryResponse(
            forkMessages,
            requireSummaryBlock,
          )
          const assistantText = assistantMsg
            ? getAssistantMessageText(assistantMsg)
            : null
          if (assistantMsg && assistantText?.startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE)) {
            return assistantMsg
          }
          if (assistantMsg && assistantText && !assistantMsg.isApiErrorMessage) {
            logEvent('tengu_compact_cache_sharing_success', {
              preCompactTokenCount,
              outputTokens: totalUsage.output_tokens,
              cacheReadInputTokens: totalUsage.cache_read_input_tokens,
              cacheCreationInputTokens: totalUsage.cache_creation_input_tokens,
              cacheHitRate:
                totalUsage.cache_read_input_tokens > 0
                  ? totalUsage.cache_read_input_tokens /
                    (totalUsage.cache_read_input_tokens +
                      totalUsage.cache_creation_input_tokens +
                      totalUsage.input_tokens)
                  : 0,
            })
            return assistantMsg
          }
          if (forkRecovered || forkMessages.some(isCompactSummaryRecovery)) {
            if (assistantMsg) return assistantMsg
            throw new Error(ERROR_MESSAGE_INCOMPLETE_RESPONSE)
          }
          if (!assistantMsg && requireSummaryBlock) {
            // The streaming fallback is the single corrective retry, not the
            // start of another malformed-summary retry ladder.
            requestSummaryCorrection()
          }
          logForDebugging(
            `Compact cache sharing: no text in response, falling back. Response: ${jsonStringify(assistantMsg)}`,
            { level: 'warn' },
          )
          logEvent('tengu_compact_cache_sharing_fallback', {
            reason:
              'no_text_response' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            preCompactTokenCount,
          })
        }
      }
    }

    // Regular streaming path (fallback when cache sharing fails or is disabled)
    // The fallback uses different instructions and tool declarations. Keep
    // it off the user's socket even when the triggering request had no agent.
    if (provider === 'openai') fallbackConversationId = `side/compact/${randomUUID()}`
    const retryEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_compact_streaming_retry',
      false,
    )
    for (let attempt = 1; ; attempt++) {
      if (signal.aborted) {
        throw new APIUserAbortError()
      }
      // Reset state for retry
      let hasStartedStreaming = false
      const responseMessages: AssistantMessage[] = []
      context.setResponseLength?.(() => 0)

      // Check if tool search is enabled using the main loop's tools list.
      // context.options.tools includes MCP tools merged via useMergedTools.
      const useToolSearch = !shorterSummaryRequested && await isToolSearchEnabled(
        context.options.mainLoopModel,
        context.options.tools,
        async () => appState.toolPermissionContext,
        context.options.agentDefinitions.activeAgents,
        'compact',
      )

      // When tool search is enabled, include ToolSearchTool and MCP tools. They get
      // defer_loading: true and don't count against context - the API filters them out
      // of system_prompt_tools before token counting (see api/token_count_api/counting.py:188
      // and api/public_api/messages/handler.py:324).
      // Filter MCP tools from context.options.tools (not appState.mcp.tools) so we
      // get the permission-filtered set from useMergedTools — same source used for
      // isToolSearchEnabled above and normalizeMessagesForAPI below.
      // Deduplicate by name to avoid API errors when MCP tools share names with built-in tools.
      const tools: Tool[] = shorterSummaryRequested
        ? []
        : useToolSearch
          ? uniqBy(
              [
                FileReadTool,
                ToolSearchTool,
                ...context.options.tools.filter(t => t.isMcp),
              ],
              'name',
            )
          : [FileReadTool]

      const compactMessages = normalizeMessagesForAPI(
        stripImagesFromMessages(
          stripReinjectedAttachments([
            ...getMessagesAfterCompactBoundary(messages),
            summaryRequest,
            ...continuationMessages,
          ]),
        ),
        context.options.tools,
        provider,
      )
      // Build a provider-native instruction assembly so the OpenAI/Codex path
      // (the default on the Codex fork, where mainLoopModel is a gpt-* model)
      // receives the payload translateToCodexBody requires; without it the
      // streaming fallback throws before sending. The forked-agent path above
      // builds its own assembly via the full pipeline; this covers the
      // fallback. No-op shape for Anthropic providers.
      const assembly = buildProviderInstructionAssembly({
        provider,
        messages: compactMessages,
        systemPrompt: asSystemPrompt([
          'You are a helpful AI assistant tasked with summarizing conversations.',
        ]),
        userContext: {},
        systemContext: {},
      })
      if (signal.aborted) throw new APIUserAbortError()
      const streamingGen = queryModelWithStreaming({
        messages: assembly.messages,
        systemPrompt: assembly.systemPrompt,
        openAIInstructionAssembly: assembly.openAIInstructionAssembly,
        thinkingConfig: { type: 'disabled' as const },
        tools,
        signal,
        options: {
          async getToolPermissionContext() {
            const appState = context.getAppState()
            return appState.toolPermissionContext
          },
          model,
          provider,
          toolChoice: undefined,
          isNonInteractiveSession: context.options.isNonInteractiveSession,
          hasAppendSystemPrompt: !!context.options.appendSystemPrompt,
          maxOutputTokensOverride: Math.min(
            COMPACT_MAX_OUTPUT_TOKENS,
            getMaxOutputTokensForModel(context.options.mainLoopModel),
          ),
          querySource: 'compact',
          singleAttempt: shorterSummaryRequested || undefined,
          compactRetryTransport,
          codexConversationIdOverride: fallbackConversationId,
          agents: context.options.agentDefinitions.activeAgents,
          mcpTools: [],
          effortValue: appState.effortValue,
          agentId: context.agentId,
        },
      })
      for await (const event of streamingGen) {
        const part = event.type === 'stream_event' ? event.event as BetaRawMessageStreamEvent : undefined
        if (
          !hasStartedStreaming &&
          part?.type === 'content_block_start' &&
          part.content_block.type === 'text'
        ) {
          hasStartedStreaming = true
          context.setStreamMode?.('responding')
        }

        if (
          part?.type === 'content_block_delta' &&
          part.delta.type === 'text_delta'
        ) {
          const charactersStreamed = part.delta.text.length
          context.setResponseLength?.(length => length + charactersStreamed)
        }

        if (event.type === 'assistant') {
          responseMessages.push(event as AssistantMessage)
        }
      }

      if (signal.aborted) throw new APIUserAbortError()
      if (hasCompactToolUse(responseMessages)) {
        throw new Error(ERROR_MESSAGE_INCOMPLETE_RESPONSE)
      }
      const last = responseMessages.at(-1)
      const stopReason = getCompactLimitStopReason(last)
      if (last && stopReason) {
        if (
          stopReason === 'max_tokens' &&
          !shorterSummaryRequested &&
          !promptCacheSharingEnabled &&
          !correctionRequested &&
          // A missing-text retry has already used the other recovery route.
          outputCutoffCount === attempt - 1
        ) {
          outputCutoffCount++
          if (outputCutoffCount === COMPACT_OUTPUT_CUTOFF_ATTEMPT_LIMIT) {
            requestShorterSummary(last)
          } else {
            continuationMessages.push(
              ...responseMessages.filter(message => !message.isApiErrorMessage),
              createUserMessage({
                content: COMPACT_OUTPUT_CONTINUATION_PROMPT,
                isMeta: true,
              }),
            )
          }
          continue
        }
        if (last.isApiErrorMessage) return last
        throw new Error(ERROR_MESSAGE_INCOMPLETE_RESPONSE)
      }

      const response = assembleCompactSummaryResponse(
        [...continuationMessages, ...responseMessages],
        requireSummaryBlock || shorterSummaryRequested,
      )
      if (response) {
        return response
      }

      const canRetryMalformed = !promptCacheSharingEnabled &&
        !shorterSummaryRequested && !correctionRequested &&
        outputCutoffCount === 0 && attempt < MAX_COMPACT_STREAMING_RETRIES
      if (canRetryMalformed && requireSummaryBlock) {
        requestSummaryCorrection()
        continue
      }

      if (canRetryMalformed && retryEnabled) {
        logEvent('tengu_compact_streaming_retry', {
          attempt,
          preCompactTokenCount,
          hasStartedStreaming,
        })
        await sleep(getRetryDelay(attempt), signal, {
          abortError: () => new APIUserAbortError(),
        })
        continue
      }

      logForDebugging(
        `Compact streaming failed after ${attempt} attempts. hasStartedStreaming=${hasStartedStreaming}`,
        { level: 'error' },
      )
      logEvent('tengu_compact_failed', {
        reason:
          'no_streaming_response' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        preCompactTokenCount,
        hasStartedStreaming,
        retryEnabled,
        attempts: attempt,
        promptCacheSharingEnabled,
      })
      throw new Error(ERROR_MESSAGE_INCOMPLETE_RESPONSE)
    }
  } finally {
    clearInterval(activityInterval)
    if (fallbackConversationId) clearWebSocketSession(fallbackConversationId)
  }
}

/**
 * Creates attachment messages for recently accessed files to restore them after compaction.
 * This prevents the model from having to re-read files that were recently accessed.
 * Re-reads files using FileReadTool to get fresh content with proper validation.
 * Files are selected based on recency, but constrained by both file count and token budget limits.
 *
 * Skip files whose current model Read still has a visible result in
 * preservedMessages. A newer Read or a mutation may supersede that result.
 *
 * @param readFileState The current file state tracking recently read files
 * @param toolUseContext The tool use context for calling FileReadTool
 * @param maxFiles Maximum number of files to restore (default: 5)
 * @param preservedMessages Messages kept post-compact; Read results here are skipped
 * @returns Array of attachment messages for the most recently accessed files that fit within token budget
 */
export async function createPostCompactFileAttachments(
  readFileState: Record<string, FileState>,
  toolUseContext: ToolUseContext,
  maxFiles: number,
  preservedMessages: Message[] = [],
): Promise<AttachmentMessage[]> {
  const preservedReads = collectPreservedReads(preservedMessages)
  const recentFiles = Object.entries(readFileState)
    .map(([filename, state]) => ({ filename, ...state }))
    .filter(file => {
      if (shouldExcludeFromPostCompactRestore(file.filename, toolUseContext.agentId)) return false
      const preserved = preservedReads.get(expandPath(file.filename))
      if (!file.isWriteAuthorizedRead || !preserved) return true
      if (!preserved.cacheableText || typeof preserved.content !== 'string') return false
      return preserved.content !== file.content &&
        preserved.content.split('\n').map(stripLineNumberPrefix).join('\n') !== file.content
    })
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, maxFiles)

  const results = await Promise.all(
    recentFiles.map(async file => {
      const attachment = await generateFileAttachment(
        file.filename,
        {
          ...toolUseContext,
          fileReadingLimits: {
            maxTokens: POST_COMPACT_MAX_TOKENS_PER_FILE,
          },
        },
        'tengu_post_compact_file_restore_success',
        'tengu_post_compact_file_restore_error',
        'compact',
      )
      return attachment ? createAttachmentMessage(attachment) : null
    }),
  )

  let usedTokens = 0
  return results.filter((result): result is AttachmentMessage => {
    if (result === null) {
      return false
    }
    const attachmentTokens = roughTokenCountEstimation(jsonStringify(result))
    if (usedTokens + attachmentTokens <= POST_COMPACT_TOKEN_BUDGET) {
      usedTokens += attachmentTokens
      return true
    }
    return false
  })
}

/**
 * Creates a plan file attachment if a plan file exists for the current session.
 * This ensures the plan is preserved after compaction.
 */
export function createPlanAttachmentIfNeeded(
  agentId?: AgentId,
): AttachmentMessage | null {
  const planContent = getPlan(agentId)

  if (!planContent) {
    return null
  }

  const planFilePath = getPlanFilePath(agentId)

  return createAttachmentMessage({
    type: 'plan_file_reference',
    planFilePath,
    planContent,
  })
}

/**
 * Creates an attachment for invoked skills to preserve their content across compaction.
 * Only includes skills scoped to the given agent (or main session when agentId is null/undefined).
 * This ensures skill guidelines remain available after the conversation is summarized
 * without leaking skills from other agent contexts.
 */
export function createSkillAttachmentIfNeeded(
  agentId?: string,
  currentGoal?: ThreadGoal | null,
): AttachmentMessage | null {
  const invokedSkills = getInvokedSkillsForAgent(agentId)

  if (invokedSkills.size === 0) {
    return null
  }

  // Sorted most-recent-first so budget pressure drops the least-relevant skills.
  // Per-skill truncation keeps the head of each file (where setup/usage
  // instructions typically live) rather than dropping whole skills.
  let usedTokens = 0
  const skills = Array.from(invokedSkills.values())
    .filter(skill => shouldRestoreSkill(skill, { currentGoal }))
    .sort((a, b) => b.invokedAt - a.invokedAt)
    .map(skill => ({
      name: skill.skillName,
      path: skill.skillPath,
      invokedAt: skill.invokedAt,
      ...(skill.scope && { scope: skill.scope }),
      ...(skill.sourceFile && { sourceFile: skill.sourceFile }),
      content: truncateToTokens(
        skill.content,
        POST_COMPACT_MAX_TOKENS_PER_SKILL,
      ),
    }))
    .filter(skill => {
      const tokens = roughTokenCountEstimation(skill.content)
      if (usedTokens + tokens > POST_COMPACT_SKILLS_TOKEN_BUDGET) {
        return false
      }
      usedTokens += tokens
      return true
    })

  if (skills.length === 0) {
    return null
  }

  return createAttachmentMessage({
    type: 'invoked_skills',
    skills,
  })
}

/**
 * Creates a plan_mode attachment if the user is currently in plan mode.
 * This ensures the model continues to operate in plan mode after compaction
 * (otherwise it would lose the plan mode instructions since those are
 * normally only injected on tool-use turns via getAttachmentMessages).
 */
export async function createPlanModeAttachmentIfNeeded(
  context: ToolUseContext,
): Promise<AttachmentMessage | null> {
  const appState = context.getAppState()
  if (appState.toolPermissionContext.mode !== 'plan') {
    return null
  }

  const planFilePath = getPlanFilePath(context.agentId)
  const planExists = getPlan(context.agentId) !== null

  return createAttachmentMessage({
    type: 'plan_mode',
    reminderType: 'full',
    isSubAgent: !!context.agentId,
    planFilePath,
    planExists,
  })
}

/**
 * Creates attachments for async agents so the model knows about them after
 * compaction. Covers both agents still running in the background (so the model
 * doesn't spawn a duplicate) and agents that have finished but whose results
 * haven't been retrieved yet.
 */
export async function createAsyncAgentAttachmentsIfNeeded(
  context: ToolUseContext,
): Promise<AttachmentMessage[]> {
  const appState = context.getAppState()
  const asyncAgents = Object.values(appState.tasks).filter(
    (task): task is LocalAgentTaskState => task.type === 'local_agent',
  )

  return asyncAgents.flatMap(agent => {
    if (
      agent.retrieved ||
      agent.status === 'pending' ||
      agent.agentId === context.agentId
    ) {
      return []
    }
    return [
      createAttachmentMessage({
        type: 'task_status',
        taskId: agent.agentId,
        taskType: 'local_agent',
        description: agent.description,
        status: agent.status,
        deltaSummary:
          agent.status === 'running'
            ? (agent.progress?.summary ?? null)
            : (agent.error ?? null),
        outputFilePath: getTaskOutputPath(agent.agentId),
      }),
    ]
  })
}

/**
 * Collect complete Reads whose delivered contents still reach the model.
 * A stub points to an earlier result that compaction may have removed, and
 * Script child records are filtered out of the model request.
 */
function collectPreservedReads(messages: Message[]) {
  const reads = new Map<string, NonNullable<ReturnType<typeof deliveredRead>>>()
  for (const result of successfulFileToolResults(messages)) {
    const read = deliveredRead(result)
    if (read?.complete) reads.set(read.path, read)
  }
  return reads
}

const SKILL_TRUNCATION_MARKER =
  '\n\n[... skill content truncated for compaction; use Read on the skill path if you need the full text]'

/**
 * Truncate content to roughly maxTokens, keeping the head. roughTokenCountEstimation
 * uses ~4 chars/token (its default bytesPerToken), so char budget = maxTokens * 4
 * minus the marker so the result stays within budget. Marker tells the model it
 * can Read the full file if needed.
 */
function truncateToTokens(content: string, maxTokens: number): string {
  if (roughTokenCountEstimation(content) <= maxTokens) {
    return content
  }
  const charBudget = maxTokens * 4 - SKILL_TRUNCATION_MARKER.length
  return content.slice(0, charBudget) + SKILL_TRUNCATION_MARKER
}

function shouldExcludeFromPostCompactRestore(
  filename: string,
  agentId?: AgentId,
): boolean {
  const normalizedFilename = expandPath(filename)
  // Exclude plan files
  try {
    const planFilePath = expandPath(getPlanFilePath(agentId))
    if (normalizedFilename === planFilePath) {
      return true
    }
  } catch {
    // If we can't get plan file path, continue with other checks
  }

  // Exclude all types of claude.md files
  // TODO: Refactor to use isMemoryFilePath() from claudemd.ts for consistency
  // and to also match child directory memory files (.claude/rules/*.md, etc.)
  try {
    const normalizedMemoryPaths = new Set(
      MEMORY_TYPE_VALUES.map(type => expandPath(getMemoryPath(type))),
    )

    if (normalizedMemoryPaths.has(normalizedFilename)) {
      return true
    }
  } catch {
    // If we can't get memory paths, continue
  }

  return false
}
