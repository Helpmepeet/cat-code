import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import {
  getInvokedSkillsForAgent,
  markPostCompaction,
} from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import type { PostCompactRuntimeSnapshot } from '../../Tool.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  StreamEvent,
} from '../../types/message.js'
import {
  type Attachment,
  createAttachmentMessage,
  getAgentListingDeltaAttachment,
  getDeferredToolsDeltaAttachment,
  getMcpInstructionsDeltaAttachment,
  reconcilePostCompactSkillListingState,
} from '../../utils/attachments.js'
import { MAX_OUTPUT_TOKENS_FOR_SUMMARY } from '../../utils/contextWindowPolicy.js'
import { logForDebugging } from '../../utils/debug.js'
import { cacheToObject, createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import {
  executePostCompactHooks,
  executePreCompactHooks,
} from '../../utils/hooks.js'
import { logError } from '../../utils/log.js'
import {
  createCompactBoundaryMessage,
  createUserMessage,
  getAssistantMessageText,
  getMessagesAfterCompactBoundary,
  isCompactBoundaryMessage,
} from '../../utils/messages.js'
import { resolveRequestProvider } from '../../utils/model/providers.js'
import { processSessionStartHooks } from '../../utils/sessionStart.js'
import {
  cleanMessagesForLogging,
  getAgentTranscriptPath,
  getTranscriptPath,
  reAppendSessionMetadata,
} from '../../utils/sessionStorage.js'
import {
  getTokenUsage,
  NON_MESSAGE_REQUEST_OVERHEAD_TOKENS,
  tokenCountFromLastAPIResponse,
  tokenCountWithEstimation,
} from '../../utils/tokens.js'
import { extractDiscoveredToolNames } from '../../utils/toolSearch.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  getPromptTooLongTokenGap,
  isMediaSizeErrorMessage,
  isPromptTooLongMessage,
  PROMPT_TOO_LONG_ERROR_MESSAGE,
  startsWithApiErrorPrefix,
} from '../api/errors.js'
import { notifyCompaction } from '../api/promptCacheBreakDetection.js'
import { setLastSummarizedMessageId } from '../SessionMemory/sessionMemoryUtils.js'
import { roughTokenCountEstimationForMessages } from '../tokenEstimation.js'
import {
  getAutoCompactThreshold,
  isAutoCompactEnabled,
  measureNonMessageOverheadTokens,
} from './autoCompact.js'
import {
  annotateBoundaryWithPreservedSegment,
  appendPostCompactRuntimeAttachments,
  type CompactionResult,
  compactConversation,
  createAsyncAgentAttachmentsIfNeeded,
  createPlanAttachmentIfNeeded,
  createPlanModeAttachmentIfNeeded,
  createPostCompactFileAttachments,
  createSkillAttachmentIfNeeded,
  ERROR_MESSAGE_USER_ABORT,
  mergeHookInstructions,
  POST_COMPACT_MAX_FILES_TO_RESTORE,
  POST_COMPACT_RUNTIME_ATTACHMENT_TOKEN_BUDGET,
  POST_COMPACT_SHELL_TASK_TOKEN_BUDGET,
  POST_COMPACT_SKILLS_TOKEN_BUDGET,
  POST_COMPACT_TOKEN_BUDGET,
  streamCompactSummary,
  stripImagesFromMessages,
} from './compact.js'
import { suppressCompactWarning } from './compactWarningState.js'
import { groupMessagesByApiRound } from './grouping.js'
import { isVirtualConversationMessage } from '../../utils/messagePredicates.js'
import { runPostCompactCleanup } from './postCompactCleanup.js'
import { summarizedRelayedInput } from './relayProvenance.js'
import {
  getCompactPrompt,
  getCompactUserSummaryMessage,
} from './prompt.js'
import { adjustIndexToPreserveAPIInvariants } from './sessionMemoryCompact.js'
import { POST_COMPACT_TASK_TOKEN_BUDGET } from './taskRestoration.js'

/**
 * Reactive prefix compaction: summarize an older prefix, keep the newest
 * complete API rounds verbatim, and hand the caller a CompactionResult it can
 * feed straight back into the interrupted turn.
 *
 * This is the NORMAL path for all three triggers: the autocompact threshold
 * (autoCompact.ts), manual /compact, and recovery after the API has already
 * rejected a request (prompt-too-long or media-size). Traditional full
 * compaction (compactConversation) is the fallback, taken only when this
 * module reports that a prefix split is impossible ('too_few_groups' — a
 * single round cannot be halved, and full compaction has no such requirement).
 *
 * Two properties are load-bearing and easy to break:
 *   - The summary fork keeps the parent's ENTIRE tool set. The prompt-cache key
 *     is system+tools+model+prefix, so shrinking the request by dropping tools
 *     destroys the cache reuse it depends on. streamCompactSummary owns that;
 *     do not route around it. Only tool EXECUTION is blocked
 *     (createCompactCanUseTool).
 *   - Every preserved message must be reachable from the boundary metadata
 *     annotateBoundaryWithPreservedSegment writes. Live usage walks skip that
 *     range (tokens.ts getUsageWalkBounds) and resume relinks and zeroes it
 *     (sessionStorage.ts applyPreservedSegmentRelinks). Preserving messages the
 *     boundary does not name sends the next turn straight back into autocompact.
 */

// Each retry is a real API call against a conversation that already exceeds the
// window, so the ladder is short: one initial attempt plus three widenings of
// the preserved suffix. Mirrors MAX_PTL_RETRIES on the proactive path.
const MAX_REACTIVE_SUMMARY_ATTEMPTS = 4

export type ReactiveCompactFailureReason =
  | 'too_few_groups'
  | 'aborted'
  | 'exhausted'
  | 'error'
  | 'media_unstrippable'

/**
 * Deliberately ONE object rather than an `ok: true | false` discriminated
 * union. The root tsconfig sets `strict: false`, and without strictNullChecks
 * TypeScript does not narrow a union by a boolean discriminant, so the /compact
 * call site's `if (!outcome.ok) { switch (outcome.reason) … }` followed by
 * `outcome.result` would not compile against a union. `result` is present iff
 * `ok`; `reason` is present iff not.
 */
export type ReactiveCompactOutcome = {
  ok: boolean
  result?: CompactionResult
  reason?: ReactiveCompactFailureReason
  error?: unknown
}

/**
 * Remote kill-switch for prefix compaction as a whole (default ON), not an
 * opt-in: the module only exists in builds that compiled REACTIVE_COMPACT in.
 * Flipping it off returns every path to full replacement.
 */
function isPrefixCompactionKillSwitchOn(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_reactive_compact', true)
}

/**
 * Is reactive compaction allowed to act on an AUTOMATIC trigger — the
 * threshold in autoCompactIfNeeded, and 413/media recovery in the query loop?
 *
 * Consults isAutoCompactEnabled directly rather than shouldAutoCompact: the
 * suppression gates layered into shouldAutoCompact (context collapse) exist to
 * hand the headroom problem to a recovery path, so reading them here would
 * switch this path off exactly when it is the last one left. DISABLE_COMPACT /
 * DISABLE_AUTO_COMPACT / the user's autoCompactEnabled setting all still win,
 * because a user who asked for no automatic compaction gets none.
 */
export function isReactiveCompactEnabled(): boolean {
  if (!isAutoCompactEnabled()) {
    return false
  }
  return isPrefixCompactionKillSwitchOn()
}

/**
 * Is prefix compaction the algorithm for a MANUAL /compact?
 *
 * Deliberately does NOT consult isAutoCompactEnabled. That setting decides
 * whether compaction happens on its own, not how an explicitly requested
 * compaction summarizes, and the users most likely to turn automatic
 * compaction off are the ones who run /compact by hand — tying the two would
 * hand exactly them the full-replacement path. DISABLE_COMPACT still wins: it
 * removes the command (commands/compact/index.ts isEnabled).
 */
export function isReactiveManualCompactEnabled(): boolean {
  return isPrefixCompactionKillSwitchOn()
}

/**
 * Withholding predicates. Both are PURE — no feature-flag read — because
 * query.ts decides withholding per streamed message and recovery once after
 * the stream. A predicate that consulted a CACHED_MAY_BE_STALE flag could
 * answer differently across those two points and either swallow the error or
 * yield it twice (query.ts recomputes the 413 case itself at :1171-1174).
 */
export function isWithheldPromptTooLong(
  msg: Message | StreamEvent | undefined,
): msg is AssistantMessage {
  return (
    msg?.type === 'assistant' &&
    msg.isApiErrorMessage === true &&
    // The Message union's assistant member is generic over its content blocks;
    // the predicates only read `type`/`text`, so the widened block type is not
    // a real mismatch.
    isPromptTooLongMessage(msg as AssistantMessage)
  )
}

export function isWithheldMediaSizeError(
  msg: Message | StreamEvent | undefined,
): msg is AssistantMessage {
  return (
    msg?.type === 'assistant' &&
    isMediaSizeErrorMessage(msg as AssistantMessage)
  )
}

/**
 * How many additional trailing groups to preserve after a prompt-too-long on
 * the summary request itself. Preserving a group removes it from the summarize
 * set, so closing a reported gap means peeling groups off the NEW end of that
 * set until their estimated size covers it. Without a parsed gap (Vertex and
 * Bedrock wordings) we advance one group at a time.
 */
function groupsToCloseGap(
  groups: Message[][],
  preservedGroups: number,
  tokenGap: number | undefined,
): number {
  if (tokenGap === undefined) {
    return 1
  }
  let accumulated = 0
  let advanced = 0
  for (let i = groups.length - preservedGroups - 1; i >= 0; i--) {
    accumulated += roughTokenCountEstimationForMessages(groups[i]!)
    advanced++
    if (accumulated >= tokenGap) {
      break
    }
  }
  return Math.max(1, advanced)
}

/**
 * Messages the post-compact array keeps verbatim. Old boundaries and old
 * summaries must go: this compaction's summary sits BEFORE the preserved tail,
 * so a stale boundary inside it wins findLastCompactBoundaryIndex's backward
 * scan and drops the new summary. Same rule partialCompactConversation applies
 * to its 'up_to' direction.
 */
function selectMessagesToKeep(active: Message[], pivot: number): Message[] {
  return active
    .slice(pivot)
    .filter(
      message =>
        message.type !== 'progress' &&
        !isCompactBoundaryMessage(message) &&
        !(message.type === 'user' && message.isCompactSummary),
    )
}

/**
 * Group 0 is whatever precedes the first assistant response, so it is a
 * preamble rather than a round. One round cannot be split into "summarize" and
 * "preserve" halves — preserving the only answer while summarizing away the
 * prompt that produced it is worse than a full compaction.
 */
function hasCompleteRoundsToSplit(groups: Message[][]): boolean {
  return groups.filter(group => group[0]?.type === 'assistant' && !isVirtualConversationMessage(group[0])).length >= 2
}

/**
 * Can this conversation be prefix-compacted at all?
 *
 * Both callers consult this BEFORE running PreCompact hooks or emitting
 * compaction progress, because the fallback they take when it answers false
 * (compactConversation) runs PreCompact hooks itself — and a user's PreCompact
 * hook must not fire twice for one compaction. Cheap and side-effect free: no
 * flag read, no API call, just the grouping.
 */
export function canPrefixCompact(messages: Message[]): boolean {
  return hasCompleteRoundsToSplit(
    groupMessagesByApiRound(getMessagesAfterCompactBoundary(messages)),
  )
}

/**
 * Split point for a given number of preserved trailing groups, expressed as an
 * index into `active`. Returns null when nothing would be left to summarize.
 *
 * The group boundary is already an API-safe split (a new assistant message.id
 * means the previous round's tool_uses were all resolved), but resumed or
 * truncated transcripts can carry a dangling tool_use, and thinking blocks from
 * one API response are split across several assistant records sharing one id.
 * adjustIndexToPreserveAPIInvariants only ever moves the pivot EARLIER, so it
 * can repair those without shrinking the preserved suffix.
 */
export function planReactiveSplit(
  active: Message[],
  groups: Message[][],
  preservedGroups: number,
): number | null {
  if (preservedGroups >= groups.length) {
    return null
  }
  let start = 0
  for (let i = 0; i < groups.length - preservedGroups; i++) {
    start += groups[i]!.length
  }
  const pivot = adjustIndexToPreserveAPIInvariants(active, start)
  return pivot > 0 ? pivot : null
}

type RejectedInputTokens = {
  actualTokens?: number
  limitTokens?: number
}

export function estimateRetainedTokens(active: Message[], pivot: number): number {
  return roughTokenCountEstimationForMessages(
    selectMessagesToKeep(active, pivot) as (Message & { attachment?: Attachment })[],
  )
}

async function planOverflowPreservedGroups(
  active: Message[],
  groups: Message[][],
  cacheSafeParams: CacheSafeParams,
  rejectedInputTokens: RejectedInputTokens,
): Promise<number> {
  const { actualTokens, limitTokens } = rejectedInputTokens
  if (
    !Number.isSafeInteger(actualTokens) ||
    !Number.isSafeInteger(limitTokens) ||
    limitTokens <= 0 ||
    actualTokens <= limitTokens
  ) {
    return 1
  }

  // The rejected request included the newest round. Credit it toward the gap
  // before considering any additional rounds to move out of the summary input.
  const gap = actualTokens - limitTokens
  const preservedGroups = groupsToCloseGap(groups, 0, gap)
  if (preservedGroups === 1) return 1
  const defaultPivot = planReactiveSplit(active, groups, 1)
  const pivot = planReactiveSplit(active, groups, preservedGroups)
  const firstRound = active.findIndex(
    message =>
      message.type === 'assistant' && !isVirtualConversationMessage(message),
  )
  if (
    defaultPivot === null || pivot === null ||
    pivot <= firstRound || pivot >= defaultPivot
  ) {
    return 1
  }

  // A repaired tool pair may already move enough history into the default tail.
  const tailTokens = estimateRetainedTokens(active, pivot)
  if (
    tailTokens < gap ||
    estimateRetainedTokens(active, defaultPivot) >= gap
  ) {
    return 1
  }

  const context = cacheSafeParams.toolUseContext
  const model = context.options.mainLoopModel
  const overhead = await measureNonMessageOverheadTokens({
    ...cacheSafeParams,
    model,
  })
  const restorationBudget =
    (context.readFileState.size > 0 ? POST_COMPACT_TOKEN_BUDGET : 0) +
    (getInvokedSkillsForAgent(context.agentId).size > 0 ? POST_COMPACT_SKILLS_TOKEN_BUDGET : 0) +
    (context.getPostCompactRuntimeAttachments ? POST_COMPACT_RUNTIME_ATTACHMENT_TOKEN_BUDGET : 0) +
    POST_COMPACT_SHELL_TASK_TOKEN_BUDGET + POST_COMPACT_TASK_TOKEN_BUDGET
  const resumedInputTokens =
    tailTokens + Math.max(NON_MESSAGE_REQUEST_OVERHEAD_TOKENS, overhead) +
    MAX_OUTPUT_TOKENS_FOR_SUMMARY +
    restorationBudget
  return resumedInputTokens < Math.min(limitTokens, getAutoCompactThreshold(model))
    ? preservedGroups
    : 1
}

export async function reactiveCompactOnPromptTooLong(
  messages: Message[],
  cacheSafeParams: CacheSafeParams,
  options: {
    customInstructions?: string
    trigger: 'manual' | 'auto'
    querySource?: QuerySource
    rejectedInputTokens?: RejectedInputTokens
  },
  preparedHooks?: CompactionResult['hookResults'],
): Promise<ReactiveCompactOutcome> {
  const context = cacheSafeParams.toolUseContext
  // Anything before the last boundary is already summarized, and preserving
  // across it would leave the resume walk a chain with a hole in it.
  const active = getMessagesAfterCompactBoundary(messages)
  const groups = groupMessagesByApiRound(active)
  // Callers pre-check this with canPrefixCompact so they can fall back before
  // running PreCompact hooks; repeated here so the function is safe on its own.
  if (!hasCompleteRoundsToSplit(groups)) {
    return { ok: false, reason: 'too_few_groups' }
  }

  const preCompactTokenCount = tokenCountWithEstimation(messages)
  const appState = context.getAppState()
  const provider = resolveRequestProvider(
    context.options.mainLoopModel,
    context.options.mainLoopProvider,
  )
  const summaryRequest = createUserMessage({
    content: getCompactPrompt(
      options.customInstructions,
      provider,
    ),
  })

  const preparation = cacheSafeParams.compactPreparation
  if (options.trigger !== 'auto' || options.customInstructions) {
    preparation?.discard('custom_instructions')
  }
  const inputLimit = Math.min(
    getAutoCompactThreshold(context.options.mainLoopModel),
    options.rejectedInputTokens?.limitTokens ?? Infinity,
  )
  // Don't wait on a prefix that would leave half a window or more behind.
  const prepared = await preparation?.take(cacheSafeParams, active, inputLimit / 2)
  let preservedGroups = prepared
    ? groupMessagesByApiRound(active.slice(prepared.pivot)).length
    : options.rejectedInputTokens
    ? await planOverflowPreservedGroups(
        active,
        groups,
        cacheSafeParams,
        options.rejectedInputTokens,
      )
    : 1
  let mediaStripped = false
  let pivot: number | null = prepared?.pivot ?? null
  let summary: string | null = prepared ? getAssistantMessageText(prepared.response) : null
  let summaryResponse: AssistantMessage | undefined = prepared?.response

  for (let attempt = 1; !prepared && attempt <= MAX_REACTIVE_SUMMARY_ATTEMPTS; attempt++) {
    if (context.abortController.signal.aborted) {
      return { ok: false, reason: 'aborted' }
    }
    pivot = planReactiveSplit(active, groups, preservedGroups)
    if (pivot === null) {
      return { ok: false, reason: 'exhausted' }
    }
    const prefix = active.slice(0, pivot)
    const toSummarize = mediaStripped ? stripImagesFromMessages(prefix) : prefix

    try {
      summaryResponse = await streamCompactSummary({
        messages: toSummarize,
        summaryRequest,
        appState,
        context,
        preCompactTokenCount,
        // The forked path reads forkContextMessages, not `messages` — a retry
        // that only narrowed one of them would send the old prefix.
        cacheSafeParams: {
          ...cacheSafeParams,
          forkContextMessages: toSummarize,
        },
      })
    } catch (error) {
      if (context.abortController.signal.aborted) {
        return { ok: false, reason: 'aborted' }
      }
      logError(error)
      return { ok: false, reason: 'error', error }
    }

    summary = getAssistantMessageText(summaryResponse)

    if (
      summaryResponse.message.stop_reason === 'model_context_window_exceeded' ||
      isPromptTooLongMessage(summaryResponse) ||
      summary?.startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE)
    ) {
      const advance = groupsToCloseGap(
        groups,
        preservedGroups,
        getPromptTooLongTokenGap(summaryResponse),
      )
      preservedGroups += advance
      summary = null
      logForDebugging(
        `reactive compact: summary request too long, preserving ${preservedGroups}/${groups.length} rounds (attempt ${attempt})`,
      )
      logEvent('tengu_reactive_compact_retry', {
        attempt,
        preservedGroups,
        totalGroups: groups.length,
        isMediaRetry: false,
      })
      continue
    }

    if (isMediaSizeErrorMessage(summaryResponse)) {
      // Media the summarizer cannot carry is worth one strip-and-retry; a
      // second failure means the rejection is not about images at all.
      if (mediaStripped) {
        return { ok: false, reason: 'media_unstrippable' }
      }
      mediaStripped = true
      summary = null
      logEvent('tengu_reactive_compact_retry', {
        attempt,
        preservedGroups,
        totalGroups: groups.length,
        isMediaRetry: true,
      })
      continue
    }

    break
  }

  if (!summaryResponse || !summary) {
    return {
      ok: false,
      reason: context.abortController.signal.aborted ? 'aborted' : 'exhausted',
    }
  }
  if (summaryResponse.isApiErrorMessage) {
    return {
      ok: false,
      reason: summary.startsWith(ERROR_MESSAGE_USER_ABORT) ? 'aborted' : 'error',
      error: new Error(summary),
    }
  }
  if (startsWithApiErrorPrefix(summary)) {
    return {
      ok: false,
      reason: summary.startsWith(ERROR_MESSAGE_USER_ABORT) ? 'aborted' : 'error',
    }
  }

  const messagesToKeep = selectMessagesToKeep(active, pivot!)
  const summarized = active.slice(0, pivot!)

  // Stage a prepared handoff until we know the live restoration fits. A
  // discarded candidate must leave the foreground reader's evidence intact.
  const preCompactReadFileState = cacheToObject(context.readFileState)
  const restoreContext = prepared ? {
    ...context,
    readFileState: createFileStateCacheWithSizeLimit(context.readFileState.max, context.readFileState.maxSize),
    loadedNestedMemoryPaths: new Set<string>(),
  } : context
  restoreContext.readFileState.clear()
  restoreContext.loadedNestedMemoryPaths?.clear()

  const [fileAttachments, asyncAgentAttachments] = await Promise.all([
    createPostCompactFileAttachments(
      preCompactReadFileState,
      restoreContext,
      POST_COMPACT_MAX_FILES_TO_RESTORE,
      messagesToKeep,
    ),
    createAsyncAgentAttachmentsIfNeeded(context),
  ])

  const attachments: AttachmentMessage[] = [
    ...fileAttachments,
    ...asyncAgentAttachments,
  ]
  const planAttachment = createPlanAttachmentIfNeeded(context.agentId)
  if (planAttachment) {
    attachments.push(planAttachment)
  }
  const planModeAttachment = await createPlanModeAttachmentIfNeeded(context)
  if (planModeAttachment) {
    attachments.push(planModeAttachment)
  }
  const skillAttachment = createSkillAttachmentIfNeeded(context.agentId, context.getAppState().threadGoal)
  if (skillAttachment) {
    attachments.push(skillAttachment)
  }

  // Re-announce only what the summarized prefix took away — the preserved tail
  // is scanned, so anything still visible there is skipped.
  for (const attachment of getDeferredToolsDeltaAttachment(
    context.options.tools,
    context.options.mainLoopModel,
    messagesToKeep,
    { callSite: 'reactive_compact', querySource: options.querySource },
    context.options.mainLoopProvider,
  )) {
    attachments.push(createAttachmentMessage(attachment))
  }
  for (const attachment of getAgentListingDeltaAttachment(
    context,
    messagesToKeep,
  )) {
    attachments.push(createAttachmentMessage(attachment))
  }
  for (const attachment of getMcpInstructionsDeltaAttachment(
    context.options.mcpClients,
    context.options.tools,
    context.options.mainLoopModel,
    messagesToKeep,
    summarized,
  )) {
    attachments.push(createAttachmentMessage(attachment))
  }

  if (!preparedHooks) context.onCompactProgress?.({
    type: 'hooks_start',
    hookType: 'session_start',
  })
  const hookResults = preparedHooks ?? await processSessionStartHooks('compact', {
    model: context.options.mainLoopModel,
  })

  // logicalParentUuid names the last persisted message of the summarized
  // prefix: that is what preceded the boundary in the on-disk chain.
  const lastPreCompactUuid = cleanMessagesForLogging(
    [...summarized],
    active,
  ).at(-1)?.uuid as UUID | undefined
  const boundaryMarker = createCompactBoundaryMessage(
    options.trigger,
    preCompactTokenCount,
    lastPreCompactUuid,
    undefined,
    summarized.length,
  )
  // The summary carries no tool_reference blocks, so already-loaded deferred
  // tool schemas would stop being sent without this.
  const preCompactDiscovered = extractDiscoveredToolNames(messages)
  if (preCompactDiscovered.size > 0) {
    boundaryMarker.compactMetadata.preCompactDiscoveredTools = [
      ...preCompactDiscovered,
    ].sort()
  }

  const summaryMessages = [
    createUserMessage({
      content: getCompactUserSummaryMessage(summary, {
        trigger: options.trigger,
        transcriptPath: context.agentId
          ? getAgentTranscriptPath(context.agentId)
          : getTranscriptPath(),
        retainedMessages: messagesToKeep.length > 0 ? 'after' : undefined,
      }),
      isCompactSummary: true,
      summarizedRelayedInput: summarizedRelayedInput(summarized),
      isVisibleInTranscriptOnly: true,
    }),
  ]
  const postCompactTokenCount = tokenCountFromLastAPIResponse([summaryResponse])
  const truePostCompactTokenCount = roughTokenCountEstimationForMessages([
    boundaryMarker,
    ...summaryMessages,
    ...messagesToKeep,
    ...attachments,
    ...hookResults,
  ])
  const compactionUsage = getTokenUsage(summaryResponse)

  let result: CompactionResult = {
    // Link the complete *current* suffix, including turns after preparation.
    boundaryMarker: annotateBoundaryWithPreservedSegment(
      boundaryMarker,
      summaryMessages.at(-1)!.uuid as UUID,
      messagesToKeep,
      active,
    ),
    summaryMessages, messagesToKeep, attachments, hookResults,
    preCompactTokenCount, postCompactTokenCount, truePostCompactTokenCount, compactionUsage,
  }
  if (prepared) {
    const overhead = await measureNonMessageOverheadTokens({
      ...cacheSafeParams, model: context.options.mainLoopModel,
    })
    const available = inputLimit - Math.max(NON_MESSAGE_REQUEST_OVERHEAD_TOKENS, overhead)
    const runtimeBudget = (context.getPostCompactRuntimeAttachments ? POST_COMPACT_RUNTIME_ATTACHMENT_TOKEN_BUDGET : 0) +
      POST_COMPACT_TASK_TOKEN_BUDGET + POST_COMPACT_SHELL_TASK_TOKEN_BUDGET
    // Reject an oversized or already invalid draft before making a host
    // request. A shorter foreground handoff can reuse the session-start hooks.
    if (context.abortController.signal.aborted) return { ok: false, reason: 'aborted' }
    const fits = truePostCompactTokenCount + runtimeBudget < available && prepared.valid()
    const stage: { snapshot?: PostCompactRuntimeSnapshot } = {}
    if (fits) {
      result = await appendPostCompactRuntimeAttachments(result, restoreContext, messages, stage)
    }
    if (context.abortController.signal.aborted) return { ok: false, reason: 'aborted' }
    if (!fits || !prepared.valid() || (result.truePostCompactTokenCount ?? truePostCompactTokenCount) >= available) {
      preparation?.discard('rejected_after_restore')
      const { snapshot } = stage
      const fallback: CacheSafeParams = { ...cacheSafeParams, compactPreparation: undefined }
      if (snapshot) fallback.toolUseContext = {
        ...context,
        getPostCompactRuntimeAttachments: async ({ preservedMessages }) => snapshot(preservedMessages),
      }
      return reactiveCompactOnPromptTooLong(
        messages, fallback, options, hookResults,
      )
    }
    preparation?.discard('adopted')
    reconcilePostCompactSkillListingState(context, messages, [...messagesToKeep, ...result.attachments])
    context.readFileState.load(restoreContext.readFileState.dump())
    context.loadedNestedMemoryPaths?.clear()
    for (const path of restoreContext.loadedNestedMemoryPaths ?? []) context.loadedNestedMemoryPaths?.add(path)
  } else if (options.trigger === 'auto') {
    result = await appendPostCompactRuntimeAttachments(result, context, messages)
  }

  if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
    notifyCompaction(
      options.querySource ?? context.options.querySource ?? 'compact',
      context.agentId,
    )
  }
  markPostCompaction()
  reAppendSessionMetadata()

  context.onCompactProgress?.({ type: 'hooks_start', hookType: 'post_compact' })
  const postCompactHookResult = await executePostCompactHooks(
    { trigger: options.trigger, compactSummary: summary },
    context.abortController.signal,
  )

  logEvent('tengu_reactive_compact', {
    preCompactTokenCount,
    messagesKept: messagesToKeep.length,
    messagesSummarized: summarized.length,
    preservedGroups,
    totalGroups: groups.length,
    mediaStripped,
    isAutoTrigger: options.trigger === 'auto',
  })

  return { ok: true, result: { ...result, userDisplayMessage: postCompactHookResult.userDisplayMessage } }
}

/**
 * Query-loop entry point: the API rejected the request and the error is being
 * withheld. Returns a prefix result when the conversation can be split, a full
 * compaction result when it cannot, or null when recovery should stop.
 */
export async function tryReactiveCompact(params: {
  hasAttempted: boolean
  querySource: QuerySource
  aborted: boolean
  messages: Message[]
  rejectedInputTokens?: RejectedInputTokens
  cacheSafeParams: CacheSafeParams
}): Promise<CompactionResult | null> {
  const { hasAttempted, querySource, aborted, messages, cacheSafeParams } =
    params
  if (hasAttempted || aborted || !isReactiveCompactEnabled()) {
    return null
  }
  // compact and session_memory are forked agents running on the parent's
  // conversation. Compacting from inside one deadlocks it against itself.
  if (querySource === 'compact' || querySource === 'session_memory') {
    return null
  }

  const context = cacheSafeParams.toolUseContext
  if (!canPrefixCompact(messages)) {
    logForDebugging(
      'reactive compact: conversation too short to split — falling back to full compaction',
    )
    try {
      const result = await compactConversation(
        messages,
        context,
        cacheSafeParams,
        true,
        undefined,
        true,
      )
      return await appendPostCompactRuntimeAttachments(result, context, messages)
    } catch (error) {
      logError(error)
      return null
    }
  }

  context.setSDKStatus?.('compacting')
  context.onCompactProgress?.({ type: 'hooks_start', hookType: 'pre_compact' })
  try {
    const hookResult = await executePreCompactHooks(
      { trigger: 'auto', customInstructions: null },
      context.abortController.signal,
    )

    context.setStreamMode?.('requesting')
    context.setResponseLength?.(() => 0)
    context.onCompactProgress?.({ type: 'compact_start' })

    const outcome = await reactiveCompactOnPromptTooLong(
      messages,
      cacheSafeParams,
      {
        customInstructions: mergeHookInstructions(
          undefined,
          hookResult.newCustomInstructions,
        ),
        trigger: 'auto',
        querySource,
        rejectedInputTokens: params.rejectedInputTokens,
      },
    )

    if (!outcome.ok) {
      logForDebugging(
        `reactive compact: no recovery (${outcome.reason}) — surfacing the withheld error`,
        { level: 'warn' },
      )
      logEvent('tengu_reactive_compact_failed', {
        reason:
          outcome.reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return null
    }

    // The summary replaces messages the REPL still holds, so the id that
    // pointed into them is stale. runPostCompactCleanup owns the rest
    // (microcompact state, memory-file caches, per-turn permission caches).
    setLastSummarizedMessageId(undefined)
    runPostCompactCleanup(querySource)
    suppressCompactWarning()

    const userDisplayMessage =
      [hookResult.userDisplayMessage, outcome.result.userDisplayMessage]
        .filter(Boolean)
        .join('\n') || undefined

    return { ...outcome.result, userDisplayMessage }
  } catch (error) {
    logError(error)
    return null
  } finally {
    context.setStreamMode?.('requesting')
    context.setResponseLength?.(() => 0)
    context.onCompactProgress?.({ type: 'compact_end' })
    context.setSDKStatus?.(null)
  }
}
