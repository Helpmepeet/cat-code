import { createPersistentTurn, persistentProfile, persistentSelection, type PersistentTurnStatus } from './utils/persistentMode.js'
import { feature } from 'bun:bundle'
import { PendingQuestionRuntime } from './utils/pendingQuestionRuntime.js'
import { wrapCommandText } from './utils/messages.js'
import { capturePriorAssistantContext } from './utils/permissions/priorAssistantContext.js'
import { encodeInlineCommandResult, parseInlineCommandResult, type InlineCommandRun } from '../app/shared/inlineCommand.js'
import { resolveInlineCommandSource, runInlineCommand, type InlineCommandOperation } from './app-runtime/inlineCommand.js'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { randomUUID, type UUID } from 'crypto'
import last from 'lodash-es/last.js'
import {
  getSessionId,
  isSessionPersistenceDisabled,
} from 'src/bootstrap/state.js'
import type {
  PermissionMode,
  SDKCompactBoundaryMessage,
  SDKMessage,
  SDKResultHandoff,
  SDKStatus,
  SDKUserMessageReplay,
} from 'src/entrypoints/agentSdkTypes.js'
import { accumulateUsage, updateUsage } from 'src/services/api/claude.js'
import type { NonNullableUsage } from 'src/services/api/logging.js'
import { EMPTY_USAGE } from 'src/services/api/logging.js'
import stripAnsi from 'strip-ansi'
import type { Command } from './commands.js'
import { getSlashCommandToolSkills } from './commands.js'
import {
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
} from './constants/xml.js'
import {
  getModelUsage,
  getTotalAPIDuration,
  getTotalCost,
} from './cost-tracker.js'
import type { CanUseToolFn } from './hooks/useCanUseTool.js'
import { loadMemoryPrompt } from './memdir/memdir.js'
import { hasAutoMemPathOverride } from './memdir/paths.js'
import { query } from './query.js'
import { getInterruptedToolRun, UNRESOLVED_TOOL_MESSAGE } from './services/tools/interruptedToolRun.js'
import { assertToolReceiptSource, CodeModeHost, isDetachedCodeModeReceipt, retryFailedCodeModePublications } from './tools/REPLTool/codeModeHost.js'
import { CODE_MODE_CONVERSATION_CHANGE_PENDING, hasUndeliveredCodeModeTasks } from './tasks/CodeModeTask.js'
import { logError } from './utils/log.js'
import { restoreCodeModeHistory } from './tools/REPLTool/codeModeRestoration.js'
import { categorizeRetryableAPIError } from './services/api/errors.js'
import type {
  MCPServerConnection,
  ServerResource,
} from './services/mcp/types.js'
import type { AppState } from './state/AppState.js'
import {
  type McpRuntimeInputs,
  type McpRuntimeSnapshot,
  type Tools,
  type ToolUseContext,
  toolMatchesName,
} from './Tool.js'
import { alignProviderFileEditTool, assembleToolPool } from './tools.js'
import type { AgentDefinition } from './tools/AgentTool/loadAgentsDir.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from './tools/SyntheticOutputTool/SyntheticOutputTool.js'
import type { Message, MessageOrigin, SystemMessage, UserMessage } from './types/message.js'
import type { OrphanedPermission } from './types/textInputTypes.js'
import { createAbortController, createChildAbortController } from './utils/abortController.js'
import type { AttributionState } from './utils/commitAttribution.js'
import { getGlobalConfig } from './utils/config.js'
import { resolveSelectableUserMessageByProducerPrefix } from './utils/conversationRecovery.js'
import { getCwd } from './utils/cwd.js'
import { isBareMode, isEnvTruthy } from './utils/envUtils.js'
import { getFastModeState } from './utils/fastMode.js'
import {
  type FileHistoryState,
  fileHistoryEnabled,
  fileHistoryMakeSnapshot,
} from './utils/fileHistory.js'
import {
  cloneFileStateCache,
  type FileStateCache,
} from './utils/fileStateCache.js'
import { headlessProfilerCheckpoint } from './utils/headlessProfiler.js'
import { registerStructuredOutputEnforcement } from './utils/hooks/hookHelpers.js'
import { getInMemoryErrors } from './utils/log.js'
import {
  countToolCalls,
  createAssistantMessage,
  createUserMessage,
  INTERRUPT_MESSAGE,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  isInternalNoResponseSentinel,
  isSyntheticMessage,
  NO_RESPONSE_REQUESTED,
  SYNTHETIC_MESSAGES,
} from './utils/messages.js'
import {
  getMainLoopModel,
  parseUserSpecifiedModel,
} from './utils/model/model.js'
import { getAPIProvider, resolveRequestProvider } from './utils/model/providers.js'
import { loadAllPluginsCacheOnly } from './utils/plugins/pluginLoader.js'
import {
  type ProcessUserInputContext,
  processUserInput,
} from './utils/processUserInput/processUserInput.js'
import { fetchSystemPromptParts } from './utils/queryContext.js'
import { setCwd } from './utils/Shell.js'
import {
  flushCurrentTranscriptDurably,
  flushSessionStorage,
  markActiveConversationTip,
  recordTranscript,
  verifyHandoffTranscriptDurably,
  verifyActiveTranscriptTipDurably,
  findHandoffOutcomeInActiveTranscript,
  sealResumeCheckpoint,
  verifyResumeCheckpoint,
  getTranscriptPathForSession,
} from './utils/sessionStorage.js'
import { acceptTailRecoveryReview, readTailRecoveryState } from './utils/transcriptTailRecovery.js'
import { runDeferredResumeHooks } from './utils/deferredResumeHooks.js'
import { isAcceptedInputBatch } from './utils/queuedInputReceipts.js'
import { createHandoffSkippedResult } from './services/tools/handoffExecution.js'
import { TurnHandoff, handoffContinuationPrompt, handoffReconciliationPrompt, handoffTerminalPrompt, handoffOutcomeText, isHandoffOutcomeText, isHandoffTerminalPrompt, readHandoffOutcomeData, type HandoffTerminalOutcome, type HandoffTurnLifecycleOptions } from './app-runtime/handoff.js'
import { buildEffectiveSystemPrompt } from './utils/systemPrompt.js'
import { resolveThemeSetting } from './utils/systemTheme.js'
import {
  shouldEnableThinkingByDefault,
  type ThinkingConfig,
} from './utils/thinking.js'

// Lazy: MessageSelector.tsx pulls React/ink; only needed for message filtering at query time
/* eslint-disable @typescript-eslint/no-require-imports */
const messageSelector =
  (): typeof import('src/components/MessageSelector.js') =>
    require('src/components/MessageSelector.js')

import {
  localCommandOutputToSDKAssistantMessage,
  toSDKCompactMetadata,
  toSDKMessageOriginProp,
  toSDKRetryError,
  toSDKMessages,
} from './utils/messages/mappers.js'
import { isAgentOutcomeOrigin, queuedCommandOrigin } from './utils/taskNotification.js'
import {
  buildSystemInitMessage,
  sdkCompatToolName,
} from './utils/messages/systemInit.js'
import {
  getScratchpadDir,
  isScratchpadEnabled,
} from './utils/permissions/filesystem.js'
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  handleOrphanedPermission,
  isResultSuccessful,
  normalizeMessage,
} from './utils/queryHelpers.js'

// Dead code elimination: conditional import for coordinator mode
/* eslint-disable @typescript-eslint/no-require-imports */
const getCoordinatorUserContext: (
  mcpClients: ReadonlyArray<{ name: string }>,
  scratchpadDir?: string,
) => { [k: string]: string } = feature('COORDINATOR_MODE')
  ? require('./coordinator/coordinatorMode.js').getCoordinatorUserContext
  : () => ({})
/* eslint-enable @typescript-eslint/no-require-imports */

// Dead code elimination: conditional import for snip compaction
/* eslint-disable @typescript-eslint/no-require-imports */
const snipModule = feature('HISTORY_SNIP')
  ? (require('./services/compact/snipCompact.js') as typeof import('./services/compact/snipCompact.js'))
  : null
const snipProjection = feature('HISTORY_SNIP')
  ? (require('./services/compact/snipProjection.js') as typeof import('./services/compact/snipProjection.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

export type QueryEngineConfig = {
  /** The desktop keeps this engine alive across ordinary prompts. */
  ownsInteractiveSession?: boolean
  subscribeAppState?: (onChange: () => void) => () => void
  getPeerContext?: ToolUseContext['getPeerContext']
  getAdmittedGoalTurn?: () => { goalId: string; automatic: boolean } | undefined
  onGoalTurnMessage?: (message: Message) => void
  peerCreatorAppSessionId?: ToolUseContext['peerCreatorAppSessionId']
  pendingQuestionRuntime?: PendingQuestionRuntime
  /** A structured-input session owns its interpreter and restores history once. */
  codeModeHost?: CodeModeHost
  cwd: string
  /** A live desktop session can change its workspace without being recreated. */
  getWorkspaceCwd?: () => string
  tools: Tools
  commands: Command[]
  mcpClients: MCPServerConnection[]
  mcpResources?: Record<string, ServerResource[]>
  /**
   * Optional live MCP source. When supplied, `tools`, `commands`, and
   * `mcpClients` above stop being the runtime values, while `tools` and
   * `commands` become the static base the snapshot is layered onto: each turn
   * reads one snapshot and assembles the tool pool, command catalog, clients,
   * and resources from that single generation, and the query loop refreshes
   * all four together between iterations. Callers without this keep their
   * static values verbatim.
   */
  getMcpRuntimeSnapshot?: () => McpRuntimeSnapshot
  agents: AgentDefinition[]
  canUseTool: CanUseToolFn
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  initialMessages?: Message[]
  readFileCache: FileStateCache
  customSystemPrompt?: string
  appendSystemPrompt?: string
  initialRecoveryReviewRequired?: boolean
  /** Receiving runtime verifies the exact parked boundary and current claim. */
  verifyFreshHandoffAdmission?: (identity: import('../app/shared/workspaceHandoff.js').WorkspaceHandoffIdentity) => Promise<void>
  /** Trusted runtime metadata resolved after input persistence, before query. */
  getRuntimeSystemPromptAddendum?: (signal: AbortSignal) => Promise<string | undefined>
  userSpecifiedModel?: string
  fallbackModel?: string
  thinkingConfig?: ThinkingConfig
  maxTurns?: number
  maxBudgetUsd?: number
  taskBudget?: { total: number }
  jsonSchema?: Record<string, unknown>
  verbose?: boolean
  replayUserMessages?: boolean
  /** Handler for URL elicitations triggered by MCP tool -32042 errors. */
  handleElicitation?: ToolUseContext['handleElicitation']
  includePartialMessages?: boolean
  setSDKStatus?: (status: SDKStatus) => void
  publishSubagentFrame?: ToolUseContext['publishSubagentFrame']
  /** Receipts from interrupted tools can arrive after the foreground turn ends. */
  publishLateToolMessage?: (message: SDKMessage) => void | Promise<void>
  onInterruptedToolsSettled?: () => void
  getPostCompactRuntimeAttachments?: ToolUseContext['getPostCompactRuntimeAttachments']
  getTurnStartRuntimeAttachments?: ToolUseContext['getTurnStartRuntimeAttachments']
  abortController?: AbortController
  orphanedPermission?: OrphanedPermission
  /** Internal accepted-input gate for the deferred continuation runner. */
  deferredAttemptUuid?: string
  deferredJobId?: string
  /**
   * Transcript writers, defaulting to the real session-storage functions.
   * Injectable so the deferred durability barrier can be exercised with a
   * failing writer: bun installs `mock.module` during the import phase of every
   * file in a test invocation and never restores it, so stubbing
   * `sessionStorage.js` breaks the durable-barrier coverage in the sibling
   * deferred-continuation suites when they run together.
   */
  recordTranscript?: typeof recordTranscript
  flushCurrentTranscriptDurably?: typeof flushCurrentTranscriptDurably
  markActiveConversationTip?: typeof markActiveConversationTip
  /**
   * Snip-boundary handler: receives each yielded system message plus the
   * current mutableMessages store. Returns undefined if the message is not a
   * snip boundary; otherwise returns the replayed snip result. Injected by
   * ask() when HISTORY_SNIP is enabled so feature-gated strings stay inside
   * the gated module (keeps QueryEngine free of excluded strings and testable
   * despite feature() returning false under bun test). SDK-only: the REPL
   * keeps full history for UI scrollback and projects on demand via
   * projectSnippedView; QueryEngine truncates here to bound memory in long
   * headless sessions (no UI to preserve).
   */
  snipReplay?: (
    yieldedSystemMsg: Message,
    store: Message[],
  ) => { messages: Message[]; executed: boolean } | undefined
}

export type ConversationRewindResult = {
  prompt: UserMessage
  retainedMessages: Message[]
}

/**
 * QueryEngine owns the query lifecycle and session state for a conversation.
 * It extracts the core logic from ask() into a standalone class that can be
 * used by both the headless/SDK path and (in a future phase) the REPL.
 *
 * One QueryEngine per conversation. Each submitMessage() call starts a new
 * turn within the same conversation. State (messages, file cache, usage, etc.)
 * persists across turns.
 */
/**
 * Resolve the MCP-dependent runtime inputs for one use.
 *
 * Static callers get their construction-time values back unchanged. Live
 * callers get exactly one snapshot read, and every returned field is derived
 * from that read — never from a second one — so the tools the model sees can
 * never describe a server whose client or resources came from a different
 * generation.
 */
export function resolveMcpRuntimeInputs(
  config: Pick<
    QueryEngineConfig,
    | 'tools'
    | 'commands'
    | 'mcpClients'
    | 'mcpResources'
    | 'getMcpRuntimeSnapshot'
    | 'getAppState'
  >,
): McpRuntimeInputs {
  const {
    tools,
    commands,
    mcpClients,
    mcpResources,
    getMcpRuntimeSnapshot,
    getAppState,
  } = config
  const permissionContext = getAppState().toolPermissionContext
  if (!getMcpRuntimeSnapshot) {
    return {
      tools: alignProviderFileEditTool(tools, permissionContext),
      commands,
      mcpClients,
      mcpResources: mcpResources ?? {},
    }
  }
  const snapshot = getMcpRuntimeSnapshot()
  const liveMcpResources: Record<string, ServerResource[]> = {}
  for (const [server, resources] of Object.entries(snapshot.resources)) {
    liveMcpResources[server] = [...resources]
  }
  return {
    // config.tools is the base pool, not a discardable default: SDK harnesses
    // and tests inject tool sets that getTools() would not reproduce. Deny-rule
    // filtering and name dedup still apply to the MCP half.
    tools: assembleToolPool(
      permissionContext,
      snapshot.tools,
      alignProviderFileEditTool(tools, permissionContext),
    ),
    commands: [...commands, ...snapshot.commands],
    mcpClients: [...snapshot.clients],
    mcpResources: liveMcpResources,
  }
}

type QueuedToolReceipt = { message: Message; isCurrent: () => boolean; resolve: () => void; reject: (error: unknown) => void }

export class QueryEngine {
  private readonly toolOwnerSessionId = getSessionId()
  private readonly interruptedTools = getInterruptedToolRun(getSessionId())
  private readonly interruptedToolLease: { isCurrent: () => boolean; dispose: () => void }
  private readonly unsubscribeInterruptedTools: () => void
  readonly questionRuntime: PendingQuestionRuntime | undefined
  private config: QueryEngineConfig
  private mutableMessages: Message[]
  private abortController: AbortController
  private permissionDenials: SDKResultHandoff['permission_denials']
  private totalUsage: NonNullableUsage
  private readonly compactPreparation?: import('./services/compact/precompute.js').CompactPreparation
  private readonly cancelPreparation = () => this.compactPreparation?.discard('interrupted')
  private hasHandledOrphanedPermission = false
  private readFileState: FileStateCache
  // Turn-scoped skill discovery tracking (feeds was_discovered on
  // tengu_skill_tool_invocation). Must persist across the two
  // processUserInputContext rebuilds inside submitMessage, but is cleared
  // at the start of each submitMessage to avoid unbounded growth across
  // many turns in SDK mode.
  private discoveredSkillNames = new Set<string>()
  private loadedNestedMemoryPaths = new Set<string>()
  private transcriptLane: Promise<void> = Promise.resolve()
  private readonly toolReceipts: QueuedToolReceipt[] = []
  private readonly publishedToolReceipts = new WeakSet<Message>()
  private toolReceiptReady?: () => void
  private receiptCheckpoint?: (until: Promise<void>) => boolean
  private idleReceiptWriterScheduled = false
  private readonly codeModeHost: CodeModeHost
  private inlineExecutionOwner: InlineCommandOperation | null = null
  private inlineSettlements = 0
  private tailRecoveryHold = false
  private resumeHooksPending = false
  private tailRecoveryPath: string

  private async acquireTranscriptLane(): Promise<() => void> {
    const previous = this.transcriptLane
    let release!: () => void
    this.transcriptLane = new Promise<void>(resolve => { release = resolve })
    await previous
    return release
  }

  constructor(config: QueryEngineConfig) {
    this.config = config
    this.codeModeHost = config.codeModeHost ?? new CodeModeHost()
    this.codeModeHost.useTurnReceiptCheckpoints()
    const initialMessages = config.initialMessages ?? []
    this.mutableMessages = config.codeModeHost ? initialMessages : restoreCodeModeHistory(initialMessages, config.getAppState().tasks)
    this.interruptedToolLease = this.interruptedTools.attach((message, isCurrent) => new Promise<void>((resolve, reject) => {
      this.toolReceipts.push({ message, isCurrent, resolve, reject })
      this.toolReceiptReady?.()
      this.scheduleIdleReceiptWriter()
    }))
    const reference = new WeakRef(this)
    const unsubscribe = config.onInterruptedToolsSettled
      ? this.interruptedTools.subscribe(() => {
          const engine = reference.deref()
          if (!engine) { unsubscribe(); return }
          if (engine.interruptedToolLease.isCurrent() && !engine.interruptedTools.blocked) {
            engine.config.onInterruptedToolsSettled?.()
          }
        })
      : () => {}
    this.unsubscribeInterruptedTools = unsubscribe
    this.questionRuntime = feature('NONBLOCKING_ASK_USER_QUESTION') ? config.pendingQuestionRuntime ?? new PendingQuestionRuntime(() => this.mutableMessages) : undefined
    this.abortController = config.abortController ?? createAbortController()
    this.permissionDenials = []
    this.readFileState = config.readFileCache
    this.totalUsage = EMPTY_USAGE
    if (feature('REACTIVE_COMPACT') && config.ownsInteractiveSession &&
        config.maxBudgetUsd === undefined && config.taskBudget === undefined) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { CompactPreparation } = require('./services/compact/precompute.js') as typeof import('./services/compact/precompute.js')
      this.compactPreparation = new CompactPreparation(usage => {
        this.totalUsage = accumulateUsage(this.totalUsage, usage)
      }, config.subscribeAppState)
      config.abortController?.signal.addEventListener('abort', this.cancelPreparation, { once: true })
    }
    this.tailRecoveryPath = getTranscriptPathForSession(getSessionId())
    this.tailRecoveryHold = !!config.initialRecoveryReviewRequired ||
      (readTailRecoveryState(this.tailRecoveryPath, getSessionId(), config.initialMessages)?.reviewRequired ?? false)
    this.resumeHooksPending = this.tailRecoveryHold
  }

  private async appendToolReceipt(message: Message, isCurrent: () => boolean, turnMessages?: Message[]): Promise<void> {
    const assertOwner = () => {
      if (!isCurrent() || getSessionId() !== this.toolOwnerSessionId) throw new Error('Tool receipt owner changed')
    }
    assertOwner()
    if (this.publishedToolReceipts.has(message)) return
    await assertToolReceiptSource(message, this.mutableMessages)
    assertOwner()
    const history = turnMessages ?? this.mutableMessages
    const snapshot = history.some(row => row.uuid === message.uuid) ? history : [...history, message]
    if (!isSessionPersistenceDisabled()) {
      await (this.config.recordTranscript ?? recordTranscript)(snapshot)
      await (this.config.flushCurrentTranscriptDurably ?? flushCurrentTranscriptDurably)(message.uuid)
    }
    assertOwner()
    if (!history.some(row => row.uuid === message.uuid)) history.push(message)
    if (history !== this.mutableMessages && !this.mutableMessages.some(row => row.uuid === message.uuid)) {
      this.mutableMessages.push(message)
    }
    for (const frame of toSDKMessages([message])) {
      await this.config.publishLateToolMessage?.(frame)
      assertOwner()
    }
    this.publishedToolReceipts.add(message)
  }

  private scheduleIdleReceiptWriter(): void {
    if (this.receiptCheckpoint || this.idleReceiptWriterScheduled || !this.toolReceipts.length) return
    this.idleReceiptWriterScheduled = true
    void this.acquireTranscriptLane().then(async release => {
      try {
        for (let receipt; (receipt = this.toolReceipts.shift());) {
          try { await this.appendToolReceipt(receipt.message, receipt.isCurrent); receipt.resolve() }
          catch (error) { receipt.reject(error) }
        }
      } finally {
        this.idleReceiptWriterScheduled = false
        release()
      }
    })
  }

  requiresRecoveryReview(): boolean { return this.tailRecoveryHold }
  hasUnresolvedToolEffects(): boolean {
    return getSessionId() !== this.toolOwnerSessionId ||
      !this.interruptedToolLease.isCurrent() || this.interruptedTools.blocked
  }
  dispose(): void {
    this.config.abortController?.signal.removeEventListener('abort', this.cancelPreparation)
    this.compactPreparation?.discard('disposed')
    this.codeModeHost.dispose()
    if (this.interruptedToolLease.isCurrent()) this.interruptedTools.cancelPending()
    const release = () => {
      this.interruptedToolLease.dispose()
      this.unsubscribeInterruptedTools()
    }
    void this.codeModeHost.close().then(release).catch(error => {
      logError(error)
      void this.codeModeHost.whenBackgroundDelivered().then(release).catch(logError)
    })
  }
  retryInterruptedToolReceipts(): void {
    this.interruptedTools.retryDelivery()
    void retryFailedCodeModePublications(this.toolOwnerSessionId).catch(logError)
  }
  private assertToolEffectsSettled(): void {
    if (!this.hasUnresolvedToolEffects()) return
    this.interruptedTools.retryDelivery()
    throw new Error(UNRESOLVED_TOOL_MESSAGE)
  }
  async initializeQuestions(): Promise<void> {
    if (this.tailRecoveryHold) return
    await this.questionRuntime?.initialize()
    this.questionRuntime?.deliver()
  }
  getQuestionRegistry() { return this.questionRuntime?.registry }
  deliverQuestionReplies(): void { this.questionRuntime?.deliver() }

  async *executeInlineCommand(operation: InlineCommandOperation): AsyncGenerator<SDKMessage, void, unknown> {
    this.assertToolEffectsSettled()
    if (this.tailRecoveryHold) throw new Error('Review recovered history with a new user message before continuing')
    if (this.inlineExecutionOwner || this.inlineSettlements >= 8) throw new Error('An inline command is still active')
    this.inlineExecutionOwner = operation
    this.inlineSettlements++
    let settlementLane: Promise<() => void> | undefined
    try {
      const command = resolveInlineCommandSource(this.mutableMessages, getSessionId(), operation.source)
      const config = this.config
      const runtime = resolveMcpRuntimeInputs(config)
      const context: ToolUseContext = {
        messages: [...this.mutableMessages],
        options: {
          commands: runtime.commands, tools: runtime.tools, debug: false,
          verbose: config.verbose ?? false,
          mainLoopModel: config.userSpecifiedModel ? parseUserSpecifiedModel(config.userSpecifiedModel) : getMainLoopModel(),
          thinkingConfig: config.thinkingConfig ?? { type: 'disabled' },
          mcpClients: runtime.mcpClients, mcpResources: runtime.mcpResources,
          ...(config.getMcpRuntimeSnapshot ? {
            refreshMcpRuntime: () => resolveMcpRuntimeInputs(config),
            getMcpRuntimeSnapshot: config.getMcpRuntimeSnapshot,
          } : {}),
          isNonInteractiveSession: true,
          customSystemPrompt: config.customSystemPrompt, appendSystemPrompt: config.appendSystemPrompt,
          agentDefinitions: { activeAgents: config.agents ?? [], allAgents: [] },
          maxBudgetUsd: config.maxBudgetUsd,
        },
        getAppState: config.getAppState, setAppState: config.setAppState,
        // The operation signal is wired by runInlineCommand, never the main turn's signal.
        abortController: new AbortController(),
        readFileState: this.readFileState,
        nestedMemoryAttachmentTriggers: new Set(),
        loadedNestedMemoryPaths: new Set(this.loadedNestedMemoryPaths),
        dynamicSkillDirTriggers: new Set(), discoveredSkillNames: new Set(),
        setInProgressToolUseIDs: () => {}, setResponseLength: () => {},
        updateFileHistoryState: updater => config.setAppState(previous => ({
          ...previous, fileHistory: updater(previous.fileHistory),
        })),
        updateAttributionState: updater => config.setAppState(previous => ({
          ...previous, attribution: updater(previous.attribution),
        })),
        handleElicitation: config.handleElicitation,
        publishSubagentFrame: config.publishSubagentFrame,
      }
      const execution = await runInlineCommand({
        ...operation,
        onProgress: run => {
          if (run.status !== 'running') {
            settlementLane ??= this.acquireTranscriptLane()
            if (this.inlineExecutionOwner === operation) this.inlineExecutionOwner = null
          }
          operation.onProgress(run)
        },
      }, command, config.getWorkspaceCwd?.() ?? config.cwd, context, operation.canUseTool ?? config.canUseTool)
      // Reserve the next boundary only once execution has a result. Ordinary
      // turns remain free to run while the shell and its permission request wait.
      await (settlementLane ??= this.acquireTranscriptLane())
      const result = createUserMessage({ content: encodeInlineCommandResult(execution.run), isMeta: true })
      const messages = [...this.mutableMessages, result, ...execution.attachments]
      if (!isSessionPersistenceDisabled()) {
        await (config.recordTranscript ?? recordTranscript)(messages)
        await (config.flushCurrentTranscriptDurably ?? flushCurrentTranscriptDurably)()
      }
      this.mutableMessages = messages
      yield {
        type: 'user', message: result.message, session_id: getSessionId(),
        parent_tool_use_id: null, uuid: result.uuid, timestamp: result.timestamp,
        isReplay: true, isSynthetic: true,
      } as SDKUserMessageReplay
    } finally {
      if (settlementLane) (await settlementLane)()
      if (this.inlineExecutionOwner === operation) this.inlineExecutionOwner = null
      this.inlineSettlements--
    }
  }

  getInlineCommandRuns(): InlineCommandRun[] {
    return this.mutableMessages.flatMap(message => {
      if (message.type !== 'user' || !message.isMeta || typeof message.message.content !== 'string') return []
      const run = parseInlineCommandResult(message.message.content)
      return run ? [run] : []
    })
  }

  submitMessage(
    prompt: string | ContentBlockParam[],
    options?: {
      uuid?: string
      composer?: boolean
      onPersistentStatus?: (status: PersistentTurnStatus) => void
      isMeta?: boolean
      origin?: MessageOrigin
      priorAssistantContext?: import('./types/message.js').PriorAssistantContext | null
      onInputPersisted?: () => void | Promise<void>
      acceptedInputUuids?: string[]
      additionalQueuedInputs?: import('./app-runtime/AppSessionController.js').AppSessionSubmitOptions['additionalQueuedInputs']
      resumeHooksDeferred?: boolean
      onResumeHooksApplied?: () => void
      inlineCommand?: InlineCommandOperation
      /** Only used by continueHandoff; never populated from app.submit. */
      handoffContinuation?: { operationId: string }
      freshHandoffAdmission?: import('../app/shared/workspaceHandoff.js').WorkspaceHandoffIdentity
      /** Only the controller can request durable genuine-user reconciliation. */
      handoffReconciliationAdmission?: true
    } & HandoffTurnLifecycleOptions,
  ): AsyncGenerator<SDKMessage, void, unknown> {
    // This wrapper runs at acceptance, not at the generator's first next().
    // Queue delivery must supply its original binding, including explicit null.
    const uuid = options?.uuid ?? randomUUID()
    const commandText = typeof prompt === 'string' ? prompt : prompt.findLast(block => block.type === 'text')?.text
    if (commandText && /^\s*\/(?:compact|clear|reset)(?:\s|$)/.test(commandText)) {
      this.compactPreparation?.discard('manual')
    }
    let persistentTurn: ReturnType<typeof createPersistentTurn> | undefined
    if (options?.composer && !options.isMeta && !options.origin &&
        persistentSelection(this.config.getAppState().persistentMode)) {
      const model = this.config.userSpecifiedModel
        ? parseUserSpecifiedModel(this.config.userSpecifiedModel)
        : getMainLoopModel()
      if (persistentProfile(resolveRequestProvider(model), model)) {
        persistentTurn = createPersistentTurn({ sessionId: getSessionId(), turnId: uuid, started: Date.now() })
      }
    }
    return this.submitAcceptedMessage(prompt, {
      ...options,
      uuid,
      persistentTurn,
      priorAssistantContext: options?.priorAssistantContext === undefined
        ? capturePriorAssistantContext(this.mutableMessages)
        : options.priorAssistantContext,
    })
  }

  private async *submitAcceptedMessage(
    prompt: string | ContentBlockParam[],
    options: NonNullable<Parameters<QueryEngine['submitMessage']>[1]> & {
      persistentTurn?: ReturnType<typeof createPersistentTurn>
    },
  ): AsyncGenerator<SDKMessage, void, unknown> {
    this.assertToolEffectsSettled()
    let freshHandoffAdmitted = false
    if (options.freshHandoffAdmission && options.handoffContinuation &&
      options.freshHandoffAdmission.operationId === options.handoffContinuation.operationId &&
      this.config.verifyFreshHandoffAdmission) {
      // A fresh claim may explain an intact parked tail, never damaged bytes.
      if (readTailRecoveryState(this.tailRecoveryPath, getSessionId())?.reviewRequired) {
        throw new Error('Damaged history requires a genuine user message')
      }
      await this.config.verifyFreshHandoffAdmission(options.freshHandoffAdmission)
      freshHandoffAdmitted = true
    }
    if (this.tailRecoveryHold && !freshHandoffAdmitted && (options.isMeta || options.origin || options.handoffContinuation || options.inlineCommand)) {
      throw new Error('Recovered history requires a genuine user message')
    }
    await this.initializeQuestions()
    if (options.origin?.kind === 'question-reply') {
      if (options.origin.engineSessionId !== undefined && options.origin.engineSessionId !== getSessionId()) return
      const origin = options.origin
      prompt = typeof prompt === 'string' ? wrapCommandText(prompt, origin) : prompt.map(block =>
        block.type === 'text' ? { ...block, text: wrapCommandText(block.text, origin) } : block)
    }
    if (options?.inlineCommand) {
      yield* this.executeInlineCommand(options.inlineCommand)
      return
    }
    const releaseTranscriptLane = await this.acquireTranscriptLane()
    const pendingTranscriptWrites: Promise<unknown>[] = []
    this.questionRuntime?.registry.beginTurn()
    try {
    if (options?.handoffReconciliationAdmission &&
      (options.isMeta || options.origin || options.handoffContinuation)) {
      throw new Error('Workspace reconciliation requires genuine user input')
    }
    let executionClosed = false
    let providerEntered = false
    const closeExecution = (outcome: import('../app/shared/workspaceHandoff.js').WorkspaceHandoffExecutionOutcome) => {
      if (executionClosed) return
      executionClosed = true
      options?.onExecutionClosed?.(outcome)
    }
    try {
    const {
      cwd,
      getMcpRuntimeSnapshot,
      verbose = false,
      thinkingConfig,
      maxTurns,
      maxBudgetUsd,
      taskBudget,
      canUseTool,
      customSystemPrompt,
      appendSystemPrompt,
      getRuntimeSystemPromptAddendum,
      userSpecifiedModel,
      fallbackModel,
      jsonSchema,
      getAppState,
      setAppState,
      replayUserMessages = false,
      includePartialMessages = false,
      agents = [],
      setSDKStatus,
      publishSubagentFrame,
      getPostCompactRuntimeAttachments,
      getTurnStartRuntimeAttachments,
      orphanedPermission,
      deferredAttemptUuid,
      deferredJobId,
      recordTranscript: recordTranscriptFn = recordTranscript,
      flushCurrentTranscriptDurably:
        flushCurrentTranscriptDurablyFn = flushCurrentTranscriptDurably,
    } = this.config

    // One snapshot read for the whole turn. The query loop re-reads it
    // between iterations through refreshMcpRuntime below; nothing inside a
    // single iteration reads it twice.
    const turnRuntime = resolveMcpRuntimeInputs(this.config)
    const { tools, commands, mcpClients, mcpResources } = turnRuntime
    const mcpRuntimeOptions: Pick<
      ToolUseContext['options'],
      'refreshMcpRuntime' | 'getMcpRuntimeSnapshot'
    > = getMcpRuntimeSnapshot
      ? {
          refreshMcpRuntime: () => resolveMcpRuntimeInputs(this.config),
          getMcpRuntimeSnapshot,
        }
      : {}

    this.discoveredSkillNames.clear()
    setCwd(this.config.getWorkspaceCwd?.() ?? cwd)
    const persistSession = !isSessionPersistenceDisabled()
    const startTime = Date.now()
    const admittedGoal = this.config.getAdmittedGoalTurn?.()
    const billableTokens = () => this.totalUsage.input_tokens +
      (this.totalUsage.cache_creation_input_tokens ?? 0) + this.totalUsage.output_tokens
    const tokensBeforeTurn = billableTokens()
    const goalTurn = admittedGoal && {
      ...admittedGoal,
      readUsage: () => ({
        tokens: billableTokens() - tokensBeforeTurn,
        seconds: Math.max(0, Math.floor((Date.now() - startTime) / 1000)),
      }),
    }
    const turnHandoff = new TurnHandoff()
    let transcriptWriteFailure: unknown = null
    const recordTranscriptAsync = (snapshot: Message[]) => {
      // Snapshot the ordering, but keep message objects live until the writer's
      // lazy serialization sees the provider's usage/stop-reason mutations.
      const pending = recordTranscriptFn([...snapshot]).catch(error => {
        transcriptWriteFailure ??= error
      })
      pendingTranscriptWrites.push(pending)
    }
    const settleTranscriptWrites = async () => {
      await Promise.all(pendingTranscriptWrites)
      if (transcriptWriteFailure) throw transcriptWriteFailure
    }

    // Wrap canUseTool to track permission denials
    const wrappedCanUseTool: CanUseToolFn = async (
      tool,
      input,
      toolUseContext,
      assistantMessage,
      toolUseID,
      forceDecision,
      observation,
    ) => {
      const result = await canUseTool(
        tool,
        input,
        toolUseContext,
        assistantMessage,
        toolUseID,
        forceDecision,
        observation,
      )

      // Track denials for SDK reporting
      if (result.behavior !== 'allow') {
        this.permissionDenials.push({
          tool_name: sdkCompatToolName(tool.name),
          tool_use_id: toolUseID,
          tool_input: input,
        })
      }

      return result
    }

    const initialAppState = getAppState()
    const initialAPIProvider = getAPIProvider()
    const initialMainLoopModel = userSpecifiedModel
      ? parseUserSpecifiedModel(userSpecifiedModel)
      : getMainLoopModel()

    const initialThinkingConfig: ThinkingConfig = thinkingConfig
      ? thinkingConfig
      : shouldEnableThinkingByDefault() !== false
        ? { type: 'adaptive' }
        : { type: 'disabled' }

    headlessProfilerCheckpoint('before_getSystemPrompt')
    // Narrow once so TS tracks the type through the conditionals below.
    const customPrompt =
      typeof customSystemPrompt === 'string' ? customSystemPrompt : undefined
    let {
      defaultSystemPrompt,
      userContext: baseUserContext,
      systemContext,
    } = await fetchSystemPromptParts({
      tools,
      mainLoopModel: initialMainLoopModel,
      additionalWorkingDirectories: Array.from(
        initialAppState.toolPermissionContext.additionalWorkingDirectories.keys(),
      ),
      mcpClients,
      customSystemPrompt: customPrompt,
    })
    headlessProfilerCheckpoint('after_getSystemPrompt')
    let userContext = {
      ...baseUserContext,
      ...getCoordinatorUserContext(
        mcpClients,
        isScratchpadEnabled() ? getScratchpadDir() : undefined,
      ),
    }

    // When an SDK caller provides a custom system prompt AND has set
    // CLAUDE_COWORK_MEMORY_PATH_OVERRIDE, inject the memory-mechanics prompt.
    // The env var is an explicit opt-in signal — the caller has wired up
    // a memory directory and needs Claude to know how to use it (which
    // Write/Edit tools to call, MEMORY.md filename, loading semantics).
    // The caller can layer their own policy text via appendSystemPrompt.
    const memoryMechanicsPrompt =
      customPrompt !== undefined && hasAutoMemPathOverride()
        ? await loadMemoryPrompt()
        : null

    let effectiveAppendSystemPrompt = [
      ...(memoryMechanicsPrompt ? [memoryMechanicsPrompt] : []),
      ...(appendSystemPrompt ? [appendSystemPrompt] : []),
    ].filter(Boolean).join('\n\n') || undefined

    let processUserInputContext: ProcessUserInputContext = {
      codeModeHost: this.codeModeHost,
      turnHandoff,
      goalTurn,
      getPeerContext: this.config.getPeerContext,
      pendingQuestions: this.questionRuntime?.registry,
      messages: this.mutableMessages,
      getCurrentAutoModeMessages: () => this.mutableMessages,
      peerCreatorAppSessionId: this.config.peerCreatorAppSessionId,
      // Slash commands that mutate the message array (e.g. /force-snip)
      // call setMessages(fn).  In interactive mode this writes back to
      // AppState; in print mode we write back to mutableMessages so the
      // rest of the query loop (push at :389, snapshot at :392) sees
      // the result.  The second processUserInputContext below (after
      // slash-command processing) keeps the no-op — nothing else calls
      // setMessages past that point.
      setMessages: fn => {
        this.mutableMessages = fn(this.mutableMessages)
      },
      onChangeAPIKey: () => {},
      handleElicitation: this.config.handleElicitation,
      options: {
        commands,
        debug: false, // we use stdout, so don't want to clobber it
        tools,
        verbose,
        mainLoopModel: initialMainLoopModel,
        thinkingConfig: initialThinkingConfig,
        mcpClients,
        mcpResources,
        ...mcpRuntimeOptions,
        ideInstallationStatus: null,
        isNonInteractiveSession: true,
        customSystemPrompt,
        appendSystemPrompt,
        agentDefinitions: { activeAgents: agents, allAgents: [] },
        theme: resolveThemeSetting(getGlobalConfig().theme),
        maxBudgetUsd,
      },
      getAppState,
      setAppState,
      abortController: this.abortController,
      readFileState: this.readFileState,
      nestedMemoryAttachmentTriggers: new Set<string>(),
      loadedNestedMemoryPaths: this.loadedNestedMemoryPaths,
      dynamicSkillDirTriggers: new Set<string>(),
      discoveredSkillNames: this.discoveredSkillNames,
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: (
        updater: (prev: FileHistoryState) => FileHistoryState,
      ) => {
        setAppState(prev => {
          const updated = updater(prev.fileHistory)
          if (updated === prev.fileHistory) return prev
          return { ...prev, fileHistory: updated }
        })
      },
      updateAttributionState: (
        updater: (prev: AttributionState) => AttributionState,
      ) => {
        setAppState(prev => {
          const updated = updater(prev.attribution)
          if (updated === prev.attribution) return prev
          return { ...prev, attribution: updated }
        })
      },
      setSDKStatus,
      publishSubagentFrame,
      getPostCompactRuntimeAttachments,
      getTurnStartRuntimeAttachments,
    }

    let systemPrompt = buildEffectiveSystemPrompt({
      mainThreadAgentDefinition: undefined,
      toolUseContext: processUserInputContext,
      customSystemPrompt: customPrompt,
      defaultSystemPrompt,
      appendSystemPrompt: effectiveAppendSystemPrompt,
    })

    // Register function hook for structured output enforcement
    const hasStructuredOutputTool = tools.some(t =>
      toolMatchesName(t, SYNTHETIC_OUTPUT_TOOL_NAME),
    )
    if (jsonSchema && hasStructuredOutputTool) {
      registerStructuredOutputEnforcement(setAppState, getSessionId())
    }

    // Handle orphaned permission (only once per engine lifetime)
    if (orphanedPermission && !this.hasHandledOrphanedPermission) {
      this.hasHandledOrphanedPermission = true
      for await (const message of handleOrphanedPermission(
        orphanedPermission,
        tools,
        this.mutableMessages,
        processUserInputContext,
      )) {
        yield message
      }
    }

    const savedReconciliationInput = options?.handoffReconciliationContext
      ? this.mutableMessages.find(message => message.type === 'user' && message.uuid === options.uuid && !message.isMeta && !message.origin)
      : undefined
    const savedReconciliationContext = options?.handoffReconciliationContext
      ? this.mutableMessages.find(message => message.uuid === options.handoffReconciliationContext!.contextUuid)
      : undefined
    if (savedReconciliationInput && (!savedReconciliationContext || savedReconciliationContext.type !== 'user' ||
      !savedReconciliationContext.isMeta || savedReconciliationContext.message.content !== handoffReconciliationPrompt())) {
      throw new Error('Reconciliation retry lacks its accepted context')
    }
    const processInput = (input: typeof prompt, uuid: string | undefined, messages = this.mutableMessages) => processUserInput({
      input,
      mode: 'prompt',
      setToolJSX: () => {},
      promptShellCanUseTool: wrappedCanUseTool,
      context: {
        ...processUserInputContext,
        messages,
      },
      messages,
      uuid,
      isMeta: options?.isMeta,
      trustedInternalContinuation: Boolean(options?.handoffContinuation),
      skipSlashCommands: Boolean(options?.handoffContinuation),
      querySource: 'sdk',
    })

    const {
      messages: messagesFromUserInput,
      shouldQuery: shouldQueryFromHead,
      allowedTools,
      model: modelFromUserInput,
      resultText,
    } = savedReconciliationInput ? { messages: [savedReconciliationInput], shouldQuery: true, allowedTools: undefined, model: undefined, resultText: undefined } : await processInput(prompt, options.uuid)
    let shouldQuery = shouldQueryFromHead

    if (!savedReconciliationInput) {
      const bindInput = (rows: Message[], uuid: string | undefined, context: typeof options.priorAssistantContext) => {
        const primary = rows.find(message => message.type === 'user' && message.uuid === uuid && !message.isMeta)
        if (primary?.type === 'user') primary.priorAssistantContext = context ?? null
      }
      bindInput(messagesFromUserInput, options.uuid, options.priorAssistantContext)
      for (const input of options.additionalQueuedInputs ?? []) {
        // Keep prompt-derived attachments such as @mentions, but give delta
        // producers the earlier inputs so they don't repeat turn context.
        const result = await processInput(input.prompt, input.uuid, [...this.mutableMessages, ...messagesFromUserInput])
        bindInput(result.messages, input.uuid, input.priorAssistantContext)
        messagesFromUserInput.push(...result.messages)
        // A submit hook that stops continuation must still stop the shared turn.
        shouldQuery &&= result.shouldQuery
      }
    }
    if (options?.handoffReconciliationContext) {
      messagesFromUserInput.push((savedReconciliationContext as UserMessage | undefined) ?? createUserMessage({
        content: handoffReconciliationPrompt(), isMeta: true,
        uuid: options.handoffReconciliationContext.contextUuid as UUID,
      }))
    }
    // Push new messages, including user input and any attachments
    const acceptedUuids = savedReconciliationInput ? new Set(this.mutableMessages.map(message => message.uuid)) : new Set<string>()
    this.mutableMessages.push(...messagesFromUserInput.filter(message => !acceptedUuids.has(message.uuid)))
    // Autonomous app-runtime turns carry trusted engine provenance through the
    // same persisted UserMessage path as normal input. This option is never
    // populated by the renderer-side app.submit protocol.
    if (options?.origin) {
      for (const message of messagesFromUserInput) {
        if (message.type === 'user') message.origin = options.origin
      }
    }
    if (deferredAttemptUuid && deferredJobId) {
      for (const message of messagesFromUserInput) {
        if (message.type === 'user' && message.uuid === deferredAttemptUuid) {
          message.origin = {
            kind: 'deferred-continuation',
            jobId: deferredJobId,
            attemptUuid: deferredAttemptUuid,
          }
        }
      }
    }

    if (options.acceptedInputUuids !== undefined) {
      const input = messagesFromUserInput.find(message => message.type === 'user' && message.uuid === options.uuid)
      if (input?.type !== 'user' || !isAcceptedInputBatch(options.acceptedInputUuids, input.uuid)) {
        throw new Error('Batched input acceptance identities are invalid')
      }
      input.acceptedInputUuids = [...options.acceptedInputUuids]
    }

    // Update params to reflect updates from processing /slash commands
    const messages = [...this.mutableMessages]

    // Persist the user's message(s) to transcript BEFORE entering the query
    // loop. The for-await below only calls recordTranscript when ask() yields
    // an assistant/user/compact_boundary message — which doesn't happen until
    // the API responds. If the process is killed before that (e.g. user clicks
    // Stop in cowork seconds after send), the transcript is left with only
    // queue-operation entries; getLastSessionLog filters those out, returns
    // null, and --resume fails with "No conversation found". Writing now makes
    // the transcript resumable from the point the user message was accepted,
    // even if no API response ever arrives.
    //
    // Acceptance must survive process loss before any external work, including
    // SIMPLE callers. A writer callback alone does not establish durability.
    let inputPersisted = false
    let inputTranscriptTip: UUID | null = null
    if (persistSession && messagesFromUserInput.length > 0) {
      const transcriptPromise = recordTranscriptFn(messages)
      inputTranscriptTip = await transcriptPromise
      if (inputTranscriptTip !== null) {
        await flushCurrentTranscriptDurablyFn(options.additionalQueuedInputs?.length
          ? inputTranscriptTip
          : messagesFromUserInput.find(message => message.type === 'user')?.uuid)
        inputPersisted = true
      }
    }
    if (options?.handoffContinuation) {
      const input = messagesFromUserInput.find(m => m.type === 'user')
      if (!persistSession || !input) throw new Error('Workspace continuation requires persisted input')
      await recordTranscriptFn(messages)
      await markActiveConversationTip(input.uuid as UUID)
      await verifyActiveTranscriptTipDurably(input.uuid)
      inputPersisted = true
    }
    if (options?.handoffReconciliationAdmission) {
      const input = messagesFromUserInput.find(message => message.type === 'user' &&
        !message.isMeta && !message.origin && !message.isVirtual &&
        !message.sourceToolAssistantUUID && message.toolUseResult === undefined &&
        messageSelector().selectableUserMessagesFilter(message) &&
        !(Array.isArray(message.message.content) && message.message.content.some(block => block.type === 'tool_result')))
      if (!persistSession || !input) throw new Error('Workspace reconciliation requires persisted user input')
      // recordTranscript queues writes. Preserve its complete input/attachment
      // chain and verify the real fsynced tip before clearing the controller hold.
      const tip = inputTranscriptTip
      if (!tip) throw new Error('Workspace reconciliation has no persisted transcript tip')
      await markActiveConversationTip(tip)
      await verifyActiveTranscriptTipDurably(tip, input.uuid)
      inputPersisted = true
    }
    const applyDeferredHooks = async () => {
      const input = messagesFromUserInput.find(message => message.type === 'user' && !message.isMeta && !message.origin &&
        !message.isVirtual && !message.sourceToolAssistantUUID && message.toolUseResult === undefined &&
        !(Array.isArray(message.message.content) && message.message.content.some(block => block.type === 'tool_result')))
      if (!input && !freshHandoffAdmitted) throw new Error('Deferred resume policy requires a genuine new user message')
      const context = await runDeferredResumeHooks()
      this.mutableMessages.push(...context)
      messages.push(...context)
      if (persistSession && context.length) {
        await recordTranscriptFn(messages)
        await flushCurrentTranscriptDurablyFn(input?.uuid ?? options.uuid)
      }
      options.onResumeHooksApplied?.()
      this.resumeHooksPending = false
    }
    if (inputPersisted && (this.resumeHooksPending || options.resumeHooksDeferred)) await applyDeferredHooks()
    else if (!persistSession && options.resumeHooksDeferred && !this.tailRecoveryHold) await applyDeferredHooks()
    else if (options.resumeHooksDeferred && !inputPersisted) throw new Error('Recovery input was not persisted')
    if (inputPersisted) {
      if (this.tailRecoveryHold) {
        const input = messagesFromUserInput.find(message => message.type === 'user' && !message.isMeta && !message.origin &&
          !message.isVirtual && !message.sourceToolAssistantUUID && message.toolUseResult === undefined &&
          !(Array.isArray(message.message.content) && message.message.content.some(block => block.type === 'tool_result')))
        if (!input && !freshHandoffAdmitted) throw new Error('Recovered history requires a genuine persisted user message')
        if (!freshHandoffAdmitted) {
          if (!inputTranscriptTip || !input) throw new Error('Recovery input has no durable active tip')
          await markActiveConversationTip(inputTranscriptTip)
          await verifyActiveTranscriptTipDurably(inputTranscriptTip, input.uuid)
        }
        if (readTailRecoveryState(this.tailRecoveryPath, getSessionId())?.reviewRequired) {
          if (!input || freshHandoffAdmitted) throw new Error('Damaged history requires a genuine persisted user message')
          acceptTailRecoveryReview(this.tailRecoveryPath, getSessionId(), input.uuid)
        }
        this.tailRecoveryHold = false
        await this.initializeQuestions()
        this.questionRuntime?.registry.beginTurn()
      }
      if (options?.onHandoffInputCommitted) {
        const checkpoint = await sealResumeCheckpoint(messages)
        await options.onHandoffInputCommitted(checkpoint)
      }
      await options?.onInputPersisted?.()
      if (this.abortController.signal.aborted && options?.handoffContinuation) {
        closeExecution('not_started')
        return
      }
    }

    if (this.tailRecoveryHold) throw new Error('Recovered history cannot continue without durable user input')

    if (deferredAttemptUuid) {
      const accepted = messagesFromUserInput.some(
        message =>
          message.type === 'user' && message.uuid === deferredAttemptUuid,
      )
      if (!accepted) {
        throw new Error('Deferred continuation UUID did not match accepted input')
      }
      await flushCurrentTranscriptDurablyFn(deferredAttemptUuid)
    }

    // Filter messages that should be acknowledged after transcript
    const replayableMessages = messagesFromUserInput.filter(
      msg =>
        (msg.type === 'user' &&
          !msg.isMeta && // Skip synthetic caveat messages
          !msg.toolUseResult && // Skip tool results (they'll be acked from query)
          messageSelector().replayableUserMessagesFilter(msg)) || // Skip engine output wearing a user role (task notifications, teammate relays)
        (msg.type === 'system' && msg.subtype === 'compact_boundary'), // Always ack compact boundaries
    )
    const messagesToAck = replayUserMessages ? replayableMessages : []

    // Update the ToolPermissionContext based on user input processing (as necessary)
    setAppState(prev => ({
      ...prev,
      toolPermissionContext: {
        ...prev.toolPermissionContext,
        alwaysAllowRules: {
          ...prev.toolPermissionContext.alwaysAllowRules,
          command: allowedTools,
        },
      },
    }))

    const mainLoopModel = modelFromUserInput ?? initialMainLoopModel

    if (
      mainLoopModel !== initialMainLoopModel ||
      getAPIProvider() !== initialAPIProvider
    ) {
      const refreshedPromptParts = await fetchSystemPromptParts({
        tools,
        mainLoopModel,
        additionalWorkingDirectories: Array.from(
          getAppState().toolPermissionContext.additionalWorkingDirectories.keys(),
        ),
        mcpClients,
        customSystemPrompt: customPrompt,
      })

      defaultSystemPrompt = refreshedPromptParts.defaultSystemPrompt
      systemContext = refreshedPromptParts.systemContext
      userContext = {
        ...refreshedPromptParts.userContext,
        ...getCoordinatorUserContext(
          mcpClients,
          isScratchpadEnabled() ? getScratchpadDir() : undefined,
        ),
      }
      systemPrompt = buildEffectiveSystemPrompt({
        mainThreadAgentDefinition: undefined,
        toolUseContext: processUserInputContext,
        customSystemPrompt: customPrompt,
        defaultSystemPrompt,
        appendSystemPrompt: effectiveAppendSystemPrompt,
      })
    }

    // Recreate after processing the prompt to pick up updated messages and
    // model (from slash commands).
    processUserInputContext = {
      codeModeHost: this.codeModeHost,
      interruptedToolRun: this.interruptedTools,
      turnHandoff,
      goalTurn,
      getPeerContext: this.config.getPeerContext,
      pendingQuestions: this.questionRuntime?.registry,
      messages,
      getCurrentAutoModeMessages: () => this.mutableMessages,
      peerCreatorAppSessionId: this.config.peerCreatorAppSessionId,
      setMessages: () => {},
      onChangeAPIKey: () => {},
      handleElicitation: this.config.handleElicitation,
      options: {
        commands,
        debug: false,
        tools,
        verbose,
        mainLoopModel,
        thinkingConfig: initialThinkingConfig,
        mcpClients,
        mcpResources,
        ...mcpRuntimeOptions,
        ideInstallationStatus: null,
        isNonInteractiveSession: true,
        customSystemPrompt,
        appendSystemPrompt,
        theme: resolveThemeSetting(getGlobalConfig().theme),
        agentDefinitions: { activeAgents: agents, allAgents: [] },
        maxBudgetUsd,
      },
      getAppState,
      setAppState,
      abortController: this.abortController,
      readFileState: this.readFileState,
      nestedMemoryAttachmentTriggers: new Set<string>(),
      loadedNestedMemoryPaths: this.loadedNestedMemoryPaths,
      dynamicSkillDirTriggers: new Set<string>(),
      discoveredSkillNames: this.discoveredSkillNames,
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: processUserInputContext.updateFileHistoryState,
      updateAttributionState: processUserInputContext.updateAttributionState,
      setSDKStatus,
      publishSubagentFrame,
      getPostCompactRuntimeAttachments,
      getTurnStartRuntimeAttachments,
    }
    headlessProfilerCheckpoint('before_skills_plugins')
    // Cache-only: headless/SDK/CCR startup must not block on network for
    // ref-tracked plugins. CCR populates the cache via CLAUDE_CODE_SYNC_PLUGIN_INSTALL
    // (headlessPluginInstall) or CLAUDE_CODE_PLUGIN_SEED_DIR before this runs;
    // SDK callers that need fresh source can call /reload-plugins.
    const [skills, { enabled: enabledPlugins }] = await Promise.all([
      getSlashCommandToolSkills(getCwd()),
      loadAllPluginsCacheOnly(),
    ])
    headlessProfilerCheckpoint('after_skills_plugins')

    yield buildSystemInitMessage({
      tools,
      mcpClients,
      model: mainLoopModel,
      permissionMode: initialAppState.toolPermissionContext
        .mode as PermissionMode, // TODO: avoid the cast
      commands,
      agents,
      skills,
      plugins: enabledPlugins,
      fastMode: initialAppState.fastMode,
    })

    // Record when system message is yielded for headless latency tracking
    headlessProfilerCheckpoint('system_message_yielded')

    if (!shouldQuery) {
      // Return the results of local slash commands.
      // Use messagesFromUserInput (not replayableMessages) for command output
      // because replayableUserMessagesFilter excludes local-command-stdout tags.
      for (const msg of messagesFromUserInput) {
        if (
          msg.type === 'user' &&
          typeof msg.message.content === 'string' &&
          (msg.message.content.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
            msg.message.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`) ||
            msg.isCompactSummary)
        ) {
          yield {
            type: 'user',
            message: {
              ...msg.message,
              content: stripAnsi(msg.message.content),
            },
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: msg.uuid,
            timestamp: msg.timestamp,
            isReplay: !msg.isCompactSummary,
            isSynthetic: msg.isMeta || msg.isVisibleInTranscriptOnly,
          } as SDKUserMessageReplay
        }

        // Local command output — yield as a synthetic assistant message so
        // RC renders it as assistant-style text rather than a user bubble.
        // Emitted as assistant (not the dedicated SDKLocalCommandOutputMessage
        // system subtype) so mobile clients + session-ingress can parse it.
        if (
          msg.type === 'system' &&
          msg.subtype === 'local_command' &&
          typeof msg.content === 'string' &&
          (msg.content.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
            msg.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`))
        ) {
          yield localCommandOutputToSDKAssistantMessage(msg.content, msg.uuid)
        }

        if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
          yield {
            type: 'system',
            subtype: 'compact_boundary' as const,
            session_id: getSessionId(),
            uuid: msg.uuid,
            compact_metadata: toSDKCompactMetadata(msg.compactMetadata),
          } as SDKCompactBoundaryMessage
        }
      }

      closeExecution(this.abortController.signal.aborted ? 'interrupted' : 'success')
      if (persistSession) {
        await recordTranscriptFn(messages)
        await settleTranscriptWrites()
        if (
          isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
          isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
        ) {
          await flushSessionStorage()
        }
      }

      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        num_turns: messages.length - 1,
        result: resultText ?? '',
        stop_reason: null,
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        uuid: randomUUID(),
      }
      return
    }

    if (getRuntimeSystemPromptAddendum && !this.abortController.signal.aborted) {
      const signal = this.abortController.signal
      const runtimeAddendum = await new Promise<string | undefined>(resolve => {
        const abort = () => { signal.removeEventListener('abort', abort); resolve(undefined) }
        signal.addEventListener('abort', abort, { once: true })
        void Promise.resolve().then(() => getRuntimeSystemPromptAddendum(signal)).then(value => {
          signal.removeEventListener('abort', abort)
          resolve(signal.aborted ? undefined : value)
        }, () => { signal.removeEventListener('abort', abort); resolve(undefined) })
      })
      if (runtimeAddendum) {
        effectiveAppendSystemPrompt = [effectiveAppendSystemPrompt, runtimeAddendum].filter(Boolean).join('\n\n')
        processUserInputContext.options.appendSystemPrompt = effectiveAppendSystemPrompt
        systemPrompt = buildEffectiveSystemPrompt({
          mainThreadAgentDefinition: undefined, toolUseContext: processUserInputContext,
          customSystemPrompt: customPrompt, defaultSystemPrompt, appendSystemPrompt: effectiveAppendSystemPrompt,
        })
      }
    }

    if (fileHistoryEnabled() && persistSession) {
      messagesFromUserInput
        .filter(messageSelector().replayableUserMessagesFilter)
        .forEach(message => {
          void fileHistoryMakeSnapshot(
            (updater: (prev: FileHistoryState) => FileHistoryState) => {
              setAppState(prev => ({
                ...prev,
                fileHistory: updater(prev.fileHistory),
              }))
            },
            message.uuid,
          )
        })
    }

    // Track current message usage (reset on each message_start)
    let currentMessageUsage: NonNullableUsage = EMPTY_USAGE
    let hasUnsettledMessageUsage = false
    let turnCount = 1
    let hasAcknowledgedInitialMessages = false
    const preservedReplayUuids = new Set<string>()
    // Track structured output from StructuredOutput tool calls
    let structuredOutputFromTool: unknown
    // Track the last stop_reason from assistant messages
    let lastStopReason: string | null = null
    let providerStopReason: string | null = null
    let providerCompletedEndTurn = false
    // Reference-based watermark so error_during_execution's errors[] is
    // turn-scoped. A length-based index breaks when the 100-entry ring buffer
    // shift()s during the turn — the index slides. If this entry is rotated
    // out, lastIndexOf returns -1 and we include everything (safe fallback).
    const errorLogWatermark = getInMemoryErrors().at(-1)
    // Snapshot count before this query for delta-based retry limiting
    const initialStructuredOutputCalls = jsonSchema
      ? countToolCalls(this.mutableMessages, SYNTHETIC_OUTPUT_TOOL_NAME)
      : 0

    // The turn keeps the transcript lease. Only its query checkpoints may
    // append background receipts, using the same ordered history as tool results.
    const signal = this.abortController.signal
    const receiptsPublishedInTurn = new Set<string>()
    const saveReceipt = async (receipt: QueuedToolReceipt) => {
      try {
        await settleTranscriptWrites()
        await this.appendToolReceipt(receipt.message, receipt.isCurrent, messages)
        receiptsPublishedInTurn.add(receipt.message.uuid)
        receipt.resolve()
      } catch (error) {
        receipt.reject(error)
        throw error
      }
    }
    // A Script can already be waiting for the tool lane when a detached
    // sibling is stopped. Save that cancellation under this turn's lease,
    // even though the next provider checkpoint depends on the waiter.
    // Never write across the processing of an outward query event.
    let waitingForQuery = false
    let checkpointWanted: Promise<void> | undefined
    let storageFailure: { error: unknown } | undefined
    let saving: Promise<void> | undefined
    const pump = () => {
      if (!waitingForQuery || signal.aborted || saving || !checkpointWanted) return
      if (storageFailure || !this.interruptedTools.ownPending) return
      const receipt = this.toolReceipts.shift()
      if (!receipt) { this.toolReceiptReady = pump; return }
      this.toolReceiptReady = undefined
      // Let the waiting Script record its own blocked result before surfacing
      // the storage error. The rejected receipt stays with its retry owner.
      saving = saveReceipt(receipt).catch(error => { storageFailure = { error } })
        .then(() => { saving = undefined; pump() })
    }
    this.receiptCheckpoint = until => {
      if (signal.aborted || storageFailure) return false
      if (checkpointWanted !== until) {
        checkpointWanted = until
        void until.then(() => {
          if (checkpointWanted === until) checkpointWanted = undefined
        })
      }
      pump()
      return true
    }
    const pausePump = () => {
      waitingForQuery = false
      if (this.toolReceiptReady === pump) this.toolReceiptReady = undefined
      return saving
    }
    const resumePump = () => {
      waitingForQuery = true
      if (checkpointWanted) pump()
    }
    const drainTurnReceipts = async () => {
      if (storageFailure) throw storageFailure.error
      const settling = this.codeModeHost.settlingBackgroundPublications(getAppState().tasks)
      let waiting = settling !== undefined
      if (!waiting && !this.toolReceipts.length) return
      const wake = () => this.toolReceiptReady?.()
      void settling?.then(() => { waiting = false; wake() })
      const onAbort = wake
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (!signal.aborted) {
          const receipt = this.toolReceipts.shift()
          if (receipt) {
            await saveReceipt(receipt)
          } else if (waiting) {
            await new Promise<void>(resolve => { this.toolReceiptReady = resolve })
            this.toolReceiptReady = undefined
          } else break
        }
      } finally { signal.removeEventListener('abort', onAbort) }
    }
    providerEntered = true
    const queryIterator = this.abortController.signal.aborted
      ? (async function* () { return { reason: 'aborted' } })()
      : query({
      messages,
      systemPrompt,
      userContext,
      systemContext,
      canUseTool: wrappedCanUseTool,
      toolUseContext: {
        ...processUserInputContext,
        // An older detached cell may be waiting inside a later turn. Only
        // the current lease or the idle receipt writer may service it.
        codeModeReceiptOwner: {
          isCurrent: () => this.interruptedToolLease.isCurrent() && getSessionId() === this.toolOwnerSessionId,
          requestCheckpoint: until => this.receiptCheckpoint?.(until) ?? true,
        },
      },
      fallbackModel,
      querySource: 'sdk',
      compactPreparation: this.compactPreparation,
      maxTurns,
      taskBudget,
      flushTurnReceipts: async () => {
        await pausePump()
        try { await drainTurnReceipts() }
        finally { resumePump() }
      },
      persistentTurn: options.persistentTurn,
      onPersistentStatus: options.onPersistentStatus,
      onProviderInterruptible: options.onProviderInterruptible,
    })
    let queryTerminal: { reason: string } | undefined
    async function* observeQuery() { queryTerminal = yield* queryIterator }
    try {
    resumePump()
    for await (const message of observeQuery()) {
      const write = pausePump()
      if (write) await write
      try {
      if (isDetachedCodeModeReceipt(message) && receiptsPublishedInTurn.has(message.uuid)) continue
      if (
        message.type === 'system' &&
        message.subtype === 'compact_boundary'
      ) {
        const preservedMessages = message.compactMetadata?.preservedMessages
        for (const uuid of
          preservedMessages?.liveUuids ?? preservedMessages?.durableUuids ?? []) {
          preservedReplayUuids.add(uuid)
        }
      } else if (preservedReplayUuids.delete(message.uuid)) {
        // The boundary released the originals. Restore the next prompt's
        // history, keeping replayed rows out of this turn's write snapshots.
        this.mutableMessages.push(message as Message)
        continue
      }

      // Observe the current turn before compaction can prune its responses.
      if (message.type === 'assistant' || message.type === 'user') {
        this.config.onGoalTurnMessage?.(message as Message)
      }

      // Record assistant, user, and compact boundary messages
      if (
        message.type === 'assistant' ||
        message.type === 'user' ||
        (message.type === 'system' && message.subtype === 'compact_boundary')
      ) {
        // Before writing a compact boundary, flush any in-memory-only
        // messages up through the preservedSegment tail. Attachments and
        // progress are now recorded inline (their switch cases below), but
        // this flush still matters for the preservedSegment tail walk.
        // If the SDK subprocess restarts before then (claude-desktop kills
        // between turns), tailUuid points to a never-written message →
        // applyPreservedSegmentRelinks fails its tail→head walk → returns
        // without pruning → resume loads full pre-compact history.
        if (
          persistSession &&
          message.type === 'system' &&
          message.subtype === 'compact_boundary'
        ) {
          const tailUuid = message.compactMetadata?.preservedSegment?.tailUuid
          if (tailUuid) {
            const tailIdx = this.mutableMessages.findLastIndex(
              m => m.uuid === tailUuid,
            )
            if (tailIdx !== -1) {
              await recordTranscriptFn(this.mutableMessages.slice(0, tailIdx + 1))
            }
          }
        }
        messages.push(message)
        if (persistSession) {
          // Fire-and-forget for assistant messages. claude.ts yields one
          // assistant message per content block, then mutates the last
          // one's message.usage/stop_reason on message_delta — relying on
          // the write queue's 100ms lazy jsonStringify. Awaiting here
          // blocks ask()'s generator, so message_delta can't run until
          // every block is consumed; the drain timer (started at block 1)
          // elapses first. Interactive CC doesn't hit this because
          // useLogMessages.ts fire-and-forgets. enqueueWrite is
          // order-preserving so fire-and-forget here is safe.
          if (message.type === 'assistant') {
            recordTranscriptAsync(messages)
          } else {
            await recordTranscriptFn(messages)
          }
        }

        // Acknowledge initial user messages after first transcript recording
        if (!hasAcknowledgedInitialMessages && messagesToAck.length > 0) {
          hasAcknowledgedInitialMessages = true
          for (const msgToAck of messagesToAck) {
            if (msgToAck.type === 'user') {
              yield {
                type: 'user',
                message: msgToAck.message,
                session_id: getSessionId(),
                parent_tool_use_id: null,
                uuid: msgToAck.uuid,
                timestamp: msgToAck.timestamp,
                isReplay: true,
                // Provenance travels with the ack; an origin-stamped turn must
                // not reach a UI looking like something the operator typed.
                ...toSDKMessageOriginProp(msgToAck.origin),
              } as SDKUserMessageReplay
            }
          }
        }
      }

      if (message.type === 'user') {
        turnCount++
      }

      switch (message.type) {
        case 'tombstone':
          // Tombstone messages are control signals for removing messages, skip them
          break
        case 'assistant':
          // Capture stop_reason if already set (synthetic messages). For
          // streamed responses, this is null at content_block_stop time;
          // the real value arrives via message_delta (handled below).
          if (message.message.stop_reason != null) {
            lastStopReason = message.message.stop_reason
          }
          this.mutableMessages.push(message)
          yield* normalizeMessage(message)
          break
        case 'progress':
          this.mutableMessages.push(message)
          // Record inline so the dedup loop in the next ask() call sees it
          // as already-recorded. Without this, deferred progress interleaves
          // with already-recorded tool_results in mutableMessages, and the
          // dedup walk freezes startingParentUuid at the wrong message —
          // forking the chain and orphaning the conversation on resume.
          if (persistSession) {
            messages.push(message)
            recordTranscriptAsync(messages)
          }
          yield* normalizeMessage(message)
          break
        case 'user':
          this.mutableMessages.push(message)
          yield* normalizeMessage(message)
          break
        case 'stream_event':
          if (message.event.type === 'message_start') {
            providerStopReason = null
            providerCompletedEndTurn = false
            hasUnsettledMessageUsage = true
            // Reset current message usage for new message
            currentMessageUsage = EMPTY_USAGE
            currentMessageUsage = updateUsage(
              currentMessageUsage,
              message.event.message.usage,
            )
          }
          if (message.event.type === 'message_delta') {
            currentMessageUsage = updateUsage(
              currentMessageUsage,
              message.event.usage,
            )
            // Capture stop_reason from message_delta. The assistant message
            // is yielded at content_block_stop with stop_reason=null; the
            // real value only arrives here (see claude.ts message_delta
            // handler). Without this, result.stop_reason is always null.
            if (message.event.delta.stop_reason != null) {
              providerStopReason = lastStopReason = message.event.delta.stop_reason
            }
          }
          if (message.event.type === 'message_stop') {
            providerCompletedEndTurn = providerStopReason === 'end_turn'
            // Accumulate current message usage into total
            this.totalUsage = accumulateUsage(
              this.totalUsage,
              currentMessageUsage,
            )
            hasUnsettledMessageUsage = false
          }

          if (includePartialMessages) {
            yield {
              type: 'stream_event' as const,
              event: message.event,
              session_id: getSessionId(),
              parent_tool_use_id: null,
              uuid: randomUUID(),
            }
          }

          break
        case 'attachment':
          this.mutableMessages.push(message)
          // Record inline (same reason as progress above).
          if (persistSession) {
            messages.push(message)
            const attachment = message.attachment && typeof message.attachment === 'object' &&
              !Array.isArray(message.attachment) ? message.attachment as Record<string, unknown> : null
            if (attachment?.type === 'queued_command' && (
              (attachment.commandMode === 'prompt' && !attachment.origin && !attachment.isMeta) ||
              isAgentOutcomeOrigin(queuedCommandOrigin(attachment))
            )) {
              // query resumes consumption/acknowledgement after this yield,
              // then may enter the next provider request. Fence that boundary.
              if (typeof message.uuid !== 'string') throw new Error('Queued user attachment has no message identity')
              await recordTranscriptFn(messages)
              await flushCurrentTranscriptDurablyFn(message.uuid)
            } else recordTranscriptAsync(messages)
          }

          // Extract structured output from StructuredOutput tool calls
          if (message.attachment.type === 'structured_output') {
            structuredOutputFromTool = message.attachment.data
          }
          // Handle max turns reached signal from query.ts
          else if (message.attachment.type === 'max_turns_reached') {
            closeExecution('failed')
            if (persistSession) {
              await settleTranscriptWrites()
              if (
                isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
                isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
              ) {
                await flushSessionStorage()
              }
            }
            yield {
              type: 'result',
              subtype: 'error_max_turns',
              duration_ms: Date.now() - startTime,
              duration_api_ms: getTotalAPIDuration(),
              is_error: true,
              num_turns: message.attachment.turnCount,
              stop_reason: lastStopReason,
              session_id: getSessionId(),
              total_cost_usd: getTotalCost(),
              usage: this.totalUsage,
              modelUsage: getModelUsage(),
              permission_denials: this.permissionDenials,
              fast_mode_state: getFastModeState(
                mainLoopModel,
                initialAppState.fastMode,
              ),
              uuid: randomUUID(),
              errors: [
                `Reached maximum number of turns (${message.attachment.maxTurns})`,
              ],
            }
            return
          }
          // Yield queued_command attachments as SDK user message replays
          else if (
            replayUserMessages &&
            message.attachment.type === 'queued_command'
          ) {
            yield {
              type: 'user',
              message: {
                role: 'user' as const,
                content: message.attachment.prompt,
              },
              session_id: getSessionId(),
              parent_tool_use_id: null,
              uuid: message.attachment.source_uuid || message.uuid,
              timestamp: message.timestamp,
              isReplay: true,
              // The mid-turn drain is the LIVE path by which an engine-injected
              // turn (task-notification / coordinator / channel / teammate)
              // reaches an out-of-process UI. Resolved through the same helper
              // the internal message builder uses (messages.ts 'queued_command')
              // so both agree on provenance.
              ...toSDKMessageOriginProp(queuedCommandOrigin(message.attachment)),
            } as SDKUserMessageReplay
          }
          break
        case 'stream_request_start':
          providerStopReason = null
          providerCompletedEndTurn = false
          break
        case 'system': {
          // Snip boundary: replay on our store to remove zombie messages and
          // stale markers. The yielded boundary is a signal, not data to push —
          // the replay produces its own equivalent boundary. Without this,
          // markers persist and re-trigger on every turn, and mutableMessages
          // never shrinks (memory leak in long SDK sessions). The subtype
          // check lives inside the injected callback so feature-gated strings
          // stay out of this file (excluded-strings check).
          const snipResult = this.config.snipReplay?.(
            message,
            this.mutableMessages,
          )
          if (snipResult !== undefined) {
            if (snipResult.executed) {
              this.mutableMessages.length = 0
              this.mutableMessages.push(...snipResult.messages)
            }
            break
          }
          this.mutableMessages.push(message)
          // Retained system messages must enter the same ordered snapshots as
          // assistant blocks. Deferring recovery until the next input creates
          // a new ancestor before an already-recorded completed response.
          if (persistSession && message.subtype !== 'compact_boundary') {
            messages.push(message as SystemMessage)
            recordTranscriptAsync(messages)
          }
          // Yield compact boundary messages to SDK
          if (
            message.subtype === 'compact_boundary' &&
            message.compactMetadata
          ) {
            // Release pre-compaction messages for GC. The boundary was just
            // pushed so it's the last element. query.ts already uses
            // getMessagesAfterCompactBoundary() internally, so only
            // post-boundary messages are needed going forward.
            const mutableBoundaryIdx = this.mutableMessages.length - 1
            if (mutableBoundaryIdx > 0) {
              this.mutableMessages.splice(0, mutableBoundaryIdx)
            }
            const localBoundaryIdx = messages.length - 1
            if (localBoundaryIdx > 0) {
              messages.splice(0, localBoundaryIdx)
            }

            yield {
              type: 'system',
              subtype: 'compact_boundary' as const,
              session_id: getSessionId(),
              uuid: message.uuid,
              compact_metadata: toSDKCompactMetadata(message.compactMetadata),
            }
          }
          if (message.subtype === 'api_error') {
            yield {
              type: 'system',
              subtype: 'api_retry' as const,
              attempt: message.retryAttempt,
              max_retries: message.maxRetries,
              retry_delay_ms: message.retryInMs,
              error_status: message.error.status ?? null,
              error: toSDKRetryError(
                categorizeRetryableAPIError(message.error),
              ),
              session_id: getSessionId(),
              uuid: message.uuid,
            }
          }
          if (message.subtype === 'transport_recovery') {
            yield* toSDKMessages([message as SystemMessage])
          }
          // Don't yield other system messages in headless mode
          break
        }
        case 'tool_use_summary':
          // Yield tool use summary messages to SDK
          yield {
            type: 'tool_use_summary' as const,
            summary: message.summary,
            preceding_tool_use_ids: message.precedingToolUseIds,
            session_id: getSessionId(),
            uuid: message.uuid,
          }
          break
      }

      // Check if USD budget has been exceeded
      if (maxBudgetUsd !== undefined && getTotalCost() >= maxBudgetUsd) {
        closeExecution('failed')
        if (persistSession) {
          await settleTranscriptWrites()
          if (
            isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
            isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
          ) {
            await flushSessionStorage()
          }
        }
        yield {
          type: 'result',
          subtype: 'error_max_budget_usd',
          duration_ms: Date.now() - startTime,
          duration_api_ms: getTotalAPIDuration(),
          is_error: true,
          num_turns: turnCount,
          stop_reason: lastStopReason,
          session_id: getSessionId(),
          total_cost_usd: getTotalCost(),
          usage: this.totalUsage,
          modelUsage: getModelUsage(),
          permission_denials: this.permissionDenials,
          fast_mode_state: getFastModeState(
            mainLoopModel,
            initialAppState.fastMode,
          ),
          uuid: randomUUID(),
          errors: [`Reached maximum budget ($${maxBudgetUsd})`],
        }
        return
      }

      // Check if structured output retry limit exceeded (only on user messages)
      if (message.type === 'user' && jsonSchema) {
        const currentCalls = countToolCalls(
          this.mutableMessages,
          SYNTHETIC_OUTPUT_TOOL_NAME,
        )
        const callsThisQuery = currentCalls - initialStructuredOutputCalls
        const maxRetries = parseInt(
          process.env.MAX_STRUCTURED_OUTPUT_RETRIES || '5',
          10,
        )
        if (callsThisQuery >= maxRetries) {
          closeExecution('failed')
          if (persistSession) {
            await settleTranscriptWrites()
            if (
              isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
              isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
            ) {
              await flushSessionStorage()
            }
          }
          yield {
            type: 'result',
            subtype: 'error_max_structured_output_retries',
            duration_ms: Date.now() - startTime,
            duration_api_ms: getTotalAPIDuration(),
            is_error: true,
            num_turns: turnCount,
            stop_reason: lastStopReason,
            session_id: getSessionId(),
            total_cost_usd: getTotalCost(),
            usage: this.totalUsage,
            modelUsage: getModelUsage(),
            permission_denials: this.permissionDenials,
            fast_mode_state: getFastModeState(
              mainLoopModel,
              initialAppState.fastMode,
            ),
            uuid: randomUUID(),
            errors: [
              `Failed to provide valid structured output after ${maxRetries} attempts`,
            ],
          }
          return
        }
      }
      } finally { resumePump() }
    }
    const finalWrite = pausePump()
    if (finalWrite) await finalWrite
    if (storageFailure) throw storageFailure.error

    } catch (error) {
      closeExecution('failed')
      if (!turnHandoff.requested) throw error
      turnHandoff.invalidate()
      queryTerminal = { reason: 'handoff_failed' }
      // A failed writer must not lose the observed exchange in memory. The
      // trusted terminal-outcome path can persist it once storage is writable.
      const resultIds = new Set(messages.flatMap(m => m.type === 'user' && Array.isArray(m.message.content)
        ? m.message.content.filter(b => b.type === 'tool_result').map(b => b.tool_use_id) : []))
      for (const assistant of messages.filter(m => m.type === 'assistant')) {
        for (const block of assistant.message.content) {
          if (block.type === 'tool_use' && !resultIds.has(block.id)) {
            messages.push(createHandoffSkippedResult(block.id, assistant))
            resultIds.add(block.id)
          }
        }
      }
      // The live history also contains the preserved compact segment. Add
      // only the exchange rows that failed before reaching the live history.
      const liveUuids = new Set(this.mutableMessages.map(m => m.uuid))
      this.mutableMessages.push(...messages.filter(m => !liveUuids.has(m.uuid)))
    } finally {
      const pendingSave = pausePump()
      if (pendingSave) await pendingSave
      this.receiptCheckpoint = undefined
      this.scheduleIdleReceiptWriter()
      if (!executionClosed) {
        const terminalMessage = messages.findLast(message => message.type === 'assistant' || message.type === 'user')
        const firstContent = terminalMessage && Array.isArray(terminalMessage.message.content) ? terminalMessage.message.content[0] : undefined
        const interrupted = this.abortController.signal.aborted || (terminalMessage &&
          isSyntheticMessage(terminalMessage) && firstContent && 'text' in firstContent &&
          (firstContent.text === INTERRUPT_MESSAGE || firstContent.text === INTERRUPT_MESSAGE_FOR_TOOL_USE))
        const failed = turnHandoff.requested || !isResultSuccessful(terminalMessage, lastStopReason) ||
          (terminalMessage?.type === 'assistant' && (terminalMessage.isApiErrorMessage || terminalMessage.error === 'authentication_failed'))
        closeExecution(interrupted ? 'interrupted' : failed ? 'failed' : 'success')
      }
      // Drain recorder promises only after the provider can finish mutating
      // streamed messages. This is an enqueue barrier, not an fsync guarantee.
      await Promise.all(pendingTranscriptWrites)
      if (transcriptWriteFailure && !turnHandoff.requested) {
        throw transcriptWriteFailure
      }
    }

    if (this.interruptedTools.blocked && persistSession) {
      await (this.config.flushCurrentTranscriptDurably ?? flushCurrentTranscriptDurably)(messages.at(-1)?.uuid)
    }
    if (turnHandoff.accepted || queryTerminal?.reason === 'handoff_failed') {
      if (hasUnsettledMessageUsage) this.totalUsage = accumulateUsage(this.totalUsage, currentMessageUsage)
      let boundary: import('./app-runtime/handoff.js').HandoffBoundary | undefined
      try {
        if (!turnHandoff.accepted || !turnHandoff.isValid || queryTerminal?.reason !== 'handoff' || !persistSession || transcriptWriteFailure || this.abortController.signal.aborted) {
          throw new Error('Workspace handoff could not establish a safe boundary')
        }
        const accepted = turnHandoff.accepted
        const exchangeStart = messages.findIndex(m => m.type === 'assistant' && m.message.content.some(b => b.type === 'tool_use' && b.id === accepted.toolUseId))
        const exchange = messages.slice(exchangeStart).filter(m => m.type === 'assistant' || m.type === 'user')
        const tip = exchange.at(-1)
        if (exchangeStart < 0 || !tip) throw new Error('Missing workspace handoff exchange')
        await recordTranscriptFn(messages)
        await markActiveConversationTip(tip.uuid as UUID)
        boundary = await verifyHandoffTranscriptDurably({ tip_uuid: tip.uuid, tool_use_id: accepted.toolUseId, exchange_uuids: exchange.map(m => m.uuid) })
      } catch {
        turnHandoff.invalidate()
      }
      const accounting = {
        duration_ms: Date.now() - startTime, duration_api_ms: getTotalAPIDuration(),
        num_turns: turnCount, stop_reason: lastStopReason, session_id: getSessionId(),
        total_cost_usd: getTotalCost(), usage: this.totalUsage, modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials, uuid: randomUUID(),
        fast_mode_state: getFastModeState(mainLoopModel, initialAppState.fastMode),
      }
      if (boundary && turnHandoff.accepted) {
        yield { type: 'result', subtype: 'handoff', is_error: false,
          operation_id: turnHandoff.accepted.operationId, transcript_boundary: boundary, ...accounting }
      } else {
        yield { type: 'result', subtype: 'error_during_execution', is_error: true,
          errors: ['Workspace change was suspended before a durable handoff could be established. Work did not continue.'], ...accounting }
      }
      return
    }

    // Stop hooks yield progress/attachment messages AFTER the assistant
    // response (via yield* handleStopHooks in query.ts). Since #23537 pushes
    // those to `messages` inline, last(messages) can be a progress/attachment
    // instead of the assistant — which makes textResult extraction below
    // return '' and -p mode emit a blank line. Allowlist to assistant|user:
    // isResultSuccessful handles both (user with all tool_result blocks is a
    // valid successful terminal state).
    const result = messages.findLast(
      m => m.type === 'assistant' || m.type === 'user',
    )
    // Capture for the error_during_execution diagnostic — isResultSuccessful
    // is a type predicate (message is Message), so inside the false branch
    // `result` narrows to never and these accesses don't typecheck.
    const edeResultType = result?.type ?? 'undefined'
    const edeLastContentType =
      result?.type === 'assistant'
        ? (last(result.message.content)?.type ?? 'none')
        : 'n/a'

    // Flush buffered transcript writes before yielding result.
    // The desktop app kills the CLI process immediately after receiving the
    // result message, so any unflushed writes would be lost.
    if (persistSession) {
      if (
        isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
        isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
      ) {
        await flushSessionStorage()
      }
    }

    const isInterrupted =
      this.abortController.signal.aborted ||
      (result !== undefined &&
        isSyntheticMessage(result) &&
        Array.isArray(result.message.content) &&
        (result.message.content[0]?.text === INTERRUPT_MESSAGE ||
          result.message.content[0]?.text === INTERRUPT_MESSAGE_FOR_TOOL_USE))

    if (isInterrupted) {
      const abortReason = this.abortController.signal.reason
      const stopReason =
        typeof abortReason === 'string' && abortReason.length > 0
          ? abortReason
          : lastStopReason ?? 'interrupted'
      yield {
        type: 'result',
        subtype: 'interrupted',
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        is_error: false,
        num_turns: turnCount,
        stop_reason: stopReason,
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        uuid: randomUUID(),
      }
      return
    }

    if (!isResultSuccessful(result, lastStopReason) || queryTerminal?.reason === 'model_error') {
      yield {
        type: 'result',
        subtype: 'error_during_execution',
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        is_error: true,
        num_turns: turnCount,
        stop_reason: lastStopReason,
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        uuid: randomUUID(),
        // Diagnostic prefix: these are what isResultSuccessful() checks — if
        // the result type isn't assistant-with-text/thinking or user-with-
        // tool_result, and stop_reason isn't end_turn, that's why this fired.
        // errors[] is turn-scoped via the watermark; previously it dumped the
        // entire process's logError buffer (ripgrep timeouts, ENOENT, etc).
        errors: (() => {
          const all = getInMemoryErrors()
          const start = errorLogWatermark
            ? all.lastIndexOf(errorLogWatermark) + 1
            : 0
          return [
            `[ede_diagnostic] result_type=${edeResultType} last_content_type=${edeLastContentType} stop_reason=${lastStopReason}`,
            ...all.slice(start).map(_ => _.error),
          ]
        })(),
      }
      return
    }

    // Extract the text result based on message type
    let textResult = ''
    let isApiError = false
    const isAuthError =
      result.type === 'assistant' &&
      result.error === 'authentication_failed'

    if (result.type === 'assistant') {
      const lastContent = last(result.message.content)
      if (
        lastContent?.type === 'text' &&
        (lastContent.text === NO_RESPONSE_REQUESTED
          ? !isInternalNoResponseSentinel(result)
          : !SYNTHETIC_MESSAGES.has(lastContent.text))
      ) {
        textResult = lastContent.text
      }
      isApiError = Boolean(result.isApiErrorMessage)
    }

    // Recovery removes whitespace and orphaned reasoning. A successful silent
    // response needs its own boundary or the preceding input/tool result looks
    // interrupted on cold restore, holding automated input such as peer messages.
    if (persistSession && queryTerminal?.reason === 'completed' && providerCompletedEndTurn &&
        !isApiError && !isAuthError && !this.interruptedTools.blocked &&
        (result.type === 'user' || result.message.content.every(block =>
          block.type === 'thinking' || block.type === 'redacted_thinking' ||
          (block.type === 'text' && block.text.trim() === '')))) {
      const completion = createAssistantMessage({ content: NO_RESPONSE_REQUESTED })
      completion.isInternalNoResponseSentinel = true
      if (await recordTranscriptFn([...messages, completion]) === completion.uuid) {
        await flushCurrentTranscriptDurablyFn(completion.uuid)
      }
      this.mutableMessages.push(completion)
    }

    yield {
      type: 'result',
      subtype: isAuthError
        ? 'error_auth_required'
        : isApiError
          ? 'error_during_execution'
          : 'success',
      is_error: isApiError || isAuthError,
      duration_ms: Date.now() - startTime,
      duration_api_ms: getTotalAPIDuration(),
      num_turns: turnCount,
      result: textResult,
      stop_reason: lastStopReason,
      session_id: getSessionId(),
      total_cost_usd: getTotalCost(),
      usage: this.totalUsage,
      modelUsage: getModelUsage(),
      permission_denials: this.permissionDenials,
      structured_output: structuredOutputFromTool,
      fast_mode_state: getFastModeState(
        mainLoopModel,
        initialAppState.fastMode,
      ),
      ...(isApiError || isAuthError ? { errors: [] } : {}),
      uuid: randomUUID(),
    }
    } finally {
      if (!executionClosed) closeExecution(providerEntered ? 'failed' : 'not_started')
    }
    } finally {
      try { await Promise.all(pendingTranscriptWrites) } finally { releaseTranscriptLane() }
    }
  }

  interrupt(reason?: string): void {
    this.cancelPreparation()
    if (this.interruptedToolLease.isCurrent()) this.interruptedTools.cancelPending()
    this.abortController.abort(reason)
  }

  continueHandoff(operationId: string, options?: { uuid?: string; onInputPersisted?: () => void | Promise<void>; freshHandoffAdmission?: import('../app/shared/workspaceHandoff.js').WorkspaceHandoffIdentity } & HandoffTurnLifecycleOptions): AsyncGenerator<SDKMessage, void, unknown> {
    if (this.inlineSettlements) throw new Error('An inline command is still active')
    if (!operationId) throw new Error('Missing handoff operation identity')
    return this.submitMessage(handoffContinuationPrompt(), {
      ...options, isMeta: true, handoffContinuation: { operationId },
    })
  }

  async verifyWorkspaceRecoveryArchive(): Promise<void> {
    const { verifyWorkspaceRecoveryArchive } = await import('./utils/sessionStorage.js')
    await verifyWorkspaceRecoveryArchive(this.mutableMessages)
  }

  async sealResumeCheckpoint(): Promise<import('../app/shared/workspaceHandoff.js').ResumeCheckpoint> {
    if (this.interruptedTools.blocked) throw new Error(UNRESOLVED_TOOL_MESSAGE)
    if (this.inlineSettlements) throw new Error('An inline command is still active')
    return sealResumeCheckpoint(this.mutableMessages)
  }

  verifyResumeCheckpoint(checkpoint: import('../app/shared/workspaceHandoff.js').ResumeCheckpoint): Promise<void> {
    return verifyResumeCheckpoint(checkpoint)
  }

  async recoverHandoffReconciliation(notice: { displayUuid: string; contextUuid: string }): Promise<{
    inputUuid: string; contextUuid: string; checkpoint: import('../app/shared/workspaceHandoff.js').ResumeCheckpoint
  } | null> {
    const index = this.mutableMessages.findIndex(message => message.uuid === notice.displayUuid)
    const display = this.mutableMessages[index]
    const warningContext = this.mutableMessages[index + 1]
    if (index < 0 || display?.type !== 'system' || display.subtype !== 'workspace_handoff_outcome' ||
      warningContext?.type !== 'user' || warningContext.uuid !== notice.contextUuid || !warningContext.isMeta) return null
    for (let next = index + 2; next < this.mutableMessages.length; next++) {
      const input = this.mutableMessages[next]!
      if (input.type !== 'user' || input.isMeta || input.origin || input.isVirtual || input.sourceToolAssistantUUID ||
        input.toolUseResult !== undefined || !messageSelector().selectableUserMessagesFilter(input) ||
        (Array.isArray(input.message.content) && input.message.content.some(block => block.type === 'tool_result'))) continue
      const context = this.mutableMessages[next + 1]
      if (context?.type !== 'user' || !context.isMeta || context.message.content !== handoffReconciliationPrompt()) return null
      // Resume may append a synthetic sentinel and session-start rows after
      // the accepted reconciliation context. Persist the independently
      // retained runtime history before sealing its proof.
      await (this.config.recordTranscript ?? recordTranscript)(this.mutableMessages)
      const checkpoint = await sealResumeCheckpoint(this.mutableMessages)
      return { inputUuid: input.uuid, contextUuid: context.uuid, checkpoint }
    }
    return null
  }

  async readHandoffOutcome(operationId: string): Promise<HandoffTerminalOutcome | null> {
    return (await findHandoffOutcomeInActiveTranscript(operationId))?.outcome ?? null
  }

  async persistHandoffOutcome(operationId: string, outcome: HandoffTerminalOutcome): Promise<SDKMessage[]> {
    if (this.inlineSettlements) throw new Error('An inline command is still active')
    if (!readHandoffOutcomeData({ operationId, outcome })) throw new Error('Invalid handoff outcome')
    const persisted = await findHandoffOutcomeInActiveTranscript(operationId)
    if (persisted) {
      if (persisted.outcome !== outcome) throw new Error('Handoff terminal outcome conflicts with saved history')
      const [savedDisplay, savedContext] = persisted.messages
      const runtimeIndex = this.mutableMessages.findIndex(message => message.uuid === savedDisplay?.uuid)
      const runtimeDisplay = this.mutableMessages[runtimeIndex]
      const runtimeContext = this.mutableMessages[runtimeIndex + 1]
      const runtimeData = runtimeDisplay?.type === 'system'
        ? readHandoffOutcomeData(runtimeDisplay.data)
        : null
      if (runtimeIndex < 0 || savedDisplay?.type !== 'system' || savedContext?.type !== 'user' ||
        runtimeDisplay?.type !== 'system' || runtimeDisplay.subtype !== 'workspace_handoff_outcome' ||
        runtimeData?.operationId !== operationId || runtimeData.outcome !== persisted.outcome ||
        runtimeDisplay.content !== savedDisplay.content || !isHandoffOutcomeText(runtimeDisplay.content, persisted.outcome) || runtimeDisplay.level !== 'warning' ||
        runtimeContext?.type !== 'user' || runtimeContext.uuid !== savedContext?.uuid || !runtimeContext.isMeta ||
        runtimeContext.message.content !== savedContext.message.content ||
        !isHandoffTerminalPrompt(runtimeContext.message.content, persisted.outcome)) {
        throw new Error('Saved handoff outcome does not match runtime history')
      }
      // Recovery can append an internal no-response sentinel and session-start
      // hook messages after the durable warning. Keep those independently
      // retained rows durable before the controller seals the review proof.
      await (this.config.recordTranscript ?? recordTranscript)(this.mutableMessages)
      return toSDKMessages(persisted.messages)
    }
    const localIndex = this.mutableMessages.findLastIndex(m => m.type === 'system' && m.subtype === 'workspace_handoff_outcome' && readHandoffOutcomeData(m.data)?.operationId === operationId)
    const localDisplay = localIndex < 0 ? undefined : this.mutableMessages[localIndex]
    const localContext = localIndex < 0 ? undefined : this.mutableMessages[localIndex + 1]
    if (localDisplay && (localDisplay.type !== 'system' || readHandoffOutcomeData(localDisplay.data)?.outcome !== outcome || localContext?.type !== 'user' || !localContext.isMeta || !isHandoffTerminalPrompt(localContext.message.content, outcome))) {
      throw new Error('Handoff terminal outcome conflicts with pending history')
    }
    const message = localContext?.type === 'user' ? localContext : createUserMessage({ content: handoffTerminalPrompt(outcome), isMeta: true })
    const display = localDisplay ?? {
      type: 'system', subtype: 'workspace_handoff_outcome', uuid: randomUUID(),
      timestamp: new Date().toISOString(), level: 'warning', content: handoffOutcomeText(outcome),
      data: { operationId, outcome },
    } satisfies import('./types/message.js').SystemWorkspaceHandoffOutcomeMessage
    if (!localDisplay) this.mutableMessages.push(display, message)
    await (this.config.recordTranscript ?? recordTranscript)(this.mutableMessages)
    await markActiveConversationTip(message.uuid as UUID)
    await verifyActiveTranscriptTipDurably(message.uuid)
    return toSDKMessages([display, message])
  }

  refreshAbortController(newTurn = false): AbortController {
    if (newTurn) {
      this.abortController = this.config.abortController
        ? createChildAbortController(this.config.abortController)
        : createAbortController()
    } else if (this.abortController.signal.aborted) {
      this.abortController = createAbortController()
    }
    return this.abortController
  }

  getMessages(): readonly Message[] {
    return this.mutableMessages
  }

  selectUserMessage(targetUuid: string): UserMessage {
    this.assertToolEffectsSettled()
    return resolveSelectableUserMessageByProducerPrefix(
      this.mutableMessages,
      targetUuid,
    ).message
  }

  async rewindBeforeUserMessage(
    targetUuid: string,
  ): Promise<ConversationRewindResult> {
    const release = await this.acquireTranscriptLane()
    try {
      this.assertToolEffectsSettled()
      if (this.inlineSettlements) throw new Error('An inline command is still active')
      if (hasUndeliveredCodeModeTasks(this.config.getAppState().tasks, this.toolOwnerSessionId)) {
        throw new Error(CODE_MODE_CONVERSATION_CHANGE_PENDING)
      }
      const { message: prompt, index } =
        resolveSelectableUserMessageByProducerPrefix(
          this.mutableMessages,
          targetUuid,
        )
      const retainedMessages = this.mutableMessages.slice(0, index)
      const retainedTip =
        retainedMessages.findLast(
          message => message.type === 'user' || message.type === 'assistant',
        )?.uuid ?? null
      await (this.config.markActiveConversationTip ?? markActiveConversationTip)(
        retainedTip as UUID | null,
      )
      this.codeModeHost.prepareWorkspaceChange()
      this.compactPreparation?.discard('rewound')
      this.mutableMessages = retainedMessages
      await this.questionRuntime?.restore()
      this.config.setAppState(prev => ({
        ...prev,
        toolPermissionContext:
          prompt.permissionMode &&
          prev.toolPermissionContext.mode !== prompt.permissionMode
            ? {
                ...prev.toolPermissionContext,
                mode: prompt.permissionMode as PermissionMode,
              }
            : prev.toolPermissionContext,
        promptSuggestion: {
          text: null,
          promptId: null,
          shownAt: 0,
          acceptedAt: 0,
          generationRequestId: null,
        },
      }))
      return { prompt, retainedMessages }
    } finally { release() }
  }

  getReadFileState(): FileStateCache {
    return this.readFileState
  }

  getSessionId(): string {
    return getSessionId()
  }

  setModel(model: string): void {
    if (model !== this.config.userSpecifiedModel) this.compactPreparation?.discard('model_changed')
    this.config.userSpecifiedModel = model
  }
}

/**
 * Sends a single prompt to the Claude API and returns the response.
 * Assumes that claude is being used non-interactively -- will not
 * ask the user for permissions or further input.
 *
 * Convenience wrapper around QueryEngine for one-shot usage.
 */
export async function* ask({
  commands,
  prompt,
  promptUuid,
  isMeta,
  cwd,
  tools,
  mcpClients,
  verbose = false,
  thinkingConfig,
  maxTurns,
  maxBudgetUsd,
  taskBudget,
  canUseTool,
  mutableMessages = [],
  getReadFileCache,
  setReadFileCache,
  customSystemPrompt,
  appendSystemPrompt,
  userSpecifiedModel,
  fallbackModel,
  jsonSchema,
  getAppState,
  setAppState,
  abortController,
  replayUserMessages = false,
  includePartialMessages = false,
  handleElicitation,
  agents = [],
  setSDKStatus,
  orphanedPermission,
  deferredAttemptUuid,
  deferredJobId,
  onInputPersisted,
  acceptedInputUuids,
  resumeHooksDeferred,
  onResumeHooksApplied,
  pendingQuestionRuntime,
  codeModeHost,
  publishLateToolMessage,
  getAdmittedGoalTurn,
  onGoalTurnMessage,
  origin,
}: {
  getAdmittedGoalTurn?: QueryEngineConfig['getAdmittedGoalTurn']
  onGoalTurnMessage?: QueryEngineConfig['onGoalTurnMessage']
  publishLateToolMessage?: QueryEngineConfig['publishLateToolMessage']
  pendingQuestionRuntime?: PendingQuestionRuntime
  codeModeHost?: CodeModeHost
  origin?: MessageOrigin
  commands: Command[]
  prompt: string | Array<ContentBlockParam>
  promptUuid?: string
  isMeta?: boolean
  cwd: string
  tools: Tools
  verbose?: boolean
  mcpClients: MCPServerConnection[]
  thinkingConfig?: ThinkingConfig
  maxTurns?: number
  maxBudgetUsd?: number
  taskBudget?: { total: number }
  canUseTool: CanUseToolFn
  mutableMessages?: Message[]
  customSystemPrompt?: string
  appendSystemPrompt?: string
  userSpecifiedModel?: string
  fallbackModel?: string
  jsonSchema?: Record<string, unknown>
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  getReadFileCache: () => FileStateCache
  setReadFileCache: (cache: FileStateCache) => void
  abortController?: AbortController
  replayUserMessages?: boolean
  includePartialMessages?: boolean
  handleElicitation?: ToolUseContext['handleElicitation']
  agents?: AgentDefinition[]
  setSDKStatus?: (status: SDKStatus) => void
  orphanedPermission?: OrphanedPermission
  deferredAttemptUuid?: string
  deferredJobId?: string
  onInputPersisted?: () => void | Promise<void>
  acceptedInputUuids?: string[]
  resumeHooksDeferred?: boolean
  onResumeHooksApplied?: () => void
}): AsyncGenerator<SDKMessage, void, unknown> {
  const engine = new QueryEngine({
    getAdmittedGoalTurn,
    onGoalTurnMessage,
    pendingQuestionRuntime,
    codeModeHost,
    publishLateToolMessage: async frame => {
      const retained = engine.getMessages()
      if (retained !== mutableMessages) mutableMessages.splice(0, mutableMessages.length, ...retained)
      await publishLateToolMessage?.(frame)
    },
    cwd,
    tools,
    commands,
    mcpClients,
    agents,
    canUseTool,
    getAppState,
    setAppState,
    initialMessages: mutableMessages,
    readFileCache: cloneFileStateCache(getReadFileCache()),
    customSystemPrompt,
    appendSystemPrompt,
    userSpecifiedModel,
    fallbackModel,
    thinkingConfig,
    maxTurns,
    maxBudgetUsd,
    taskBudget,
    jsonSchema,
    verbose,
    handleElicitation,
    replayUserMessages,
    includePartialMessages,
    setSDKStatus,
    abortController,
    orphanedPermission,
    deferredAttemptUuid,
    deferredJobId,
    ...(feature('HISTORY_SNIP')
      ? {
          snipReplay: (yielded: Message, store: Message[]) => {
            if (!snipProjection!.isSnipBoundaryMessage(yielded))
              return undefined
            return snipModule!.snipCompactIfNeeded(store, { force: true })
          },
        }
      : {}),
  })

  try {
    yield* engine.submitMessage(prompt, {
      origin,
      uuid: promptUuid,
      isMeta,
      onInputPersisted,
      acceptedInputUuids,
      resumeHooksDeferred,
      onResumeHooksApplied,
    })
  } finally {
    const retained = engine.getMessages()
    if (codeModeHost && retained !== mutableMessages) mutableMessages.splice(0, mutableMessages.length, ...retained)
    setReadFileCache(engine.getReadFileState())
  }
}
