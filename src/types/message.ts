import type { BetaContentBlock, BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type {
  ContentBlock,
  ContentBlockParam,
  ToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { UUID } from 'crypto'
import type { TeammateMessageContract } from '../utils/teammateMessage.js'

/** Engine-captured proposal identity at human input acceptance, not delivery. */
export type PriorAssistantContext = {
  messageUuid: string
  textHash: string
}

export type MessageOrigin =
  | { kind: 'human' }
  | { kind: 'question-reply'; batchId: string; questions: { toolUseId: string; questionIndex: number }[];
      displayQuestions?: { toolUseId: string; questionIndex: number }[]; engineSessionId?: string }
  /** A user-initiated cancellation marker, kept for transcript replay. */
  | { kind: 'interruption' }
  | {
      kind: 'task-notification'
      summary?: string
      status?: 'completed' | 'failed' | 'killed' | 'running' | 'pending'
      taskId?: string
      taskType?: string
      outputFile?: string
      toolUseId?: string
      result?: string
      usage?: {
        totalTokens: number
        toolUses: number
        durationMs: number
      }
      worktreePath?: string
      worktreeBranch?: string
    }
  | { kind: 'coordinator' }
  | {
      kind: 'channel'
      server: string
      user?: string
      meta?: Record<string, string>
    }
  | { kind: 'teammate'; messages: TeammateMessageContract[] }
  | {
      kind: 'deferred-continuation'
      jobId: string
      attemptUuid: string
    }
  /**
   * A message delivered from another named session. `appSessionId` is the
   * sender's app-side address, carried as a plain string: the engine never
   * depends on `app/`.
   *
   * `creationPrompt` marks the one message that is the recipient's first and
   * only input, the instruction it was created with. Absent means an ordinary
   * mid-turn peer message, which is the fail-closed direction: that framing
   * deprioritizes the message against work in progress.
   */
  | {
      kind: 'peer'
      name: string
      appSessionId: string
      creationPrompt?: true
      /** Set by the host for CreatePeer and retained with the launch delivery. */
      assignment?: { parentSessionId: string; userMessageId: string }
    }

export type DeferredTerminalFailureV1 = {
  version: 1
  provider: 'openai'
  code:
    | 'quota_exhausted'
    | 'account_recovery'
    | 'transient_network'
    | 'ambiguous_rate_limit'
  observedAt: number
}

export type PartialCompactDirection = 'from' | 'up_to'

export type SystemMessageLevel = 'info' | 'warning' | 'error'

export type CodeModeMetadata = {
  cellId: string
  generation: string
  line?: number
}

export type UserMessage = {
  type: 'user'
  uuid: UUID | string
  timestamp: string
  message: {
    role: 'user'
    content: string | ContentBlockParam[]
  }
  isMeta?: true
  /** Latest engine date correction carried by this message, including after
   * attachment normalization and user-message merging. Never inferred from
   * user-authored text or sent as provider content. */
  dateChange?: string
  isVisibleInTranscriptOnly?: true
  isVirtual?: true
  codeMode?: CodeModeMetadata
  isCompactSummary?: true
  /** Local /compact input and output stay in the transcript for replay only. */
  isCompactCommand?: true
  /**
   * Set on a compact summary when at least one message it summarizes was
   * relayed on someone else's behalf (a peer session, a teammate, a task
   * notification) rather than typed by this session's user.
   *
   * A summary is one user-role message standing in for many, so per-message
   * attribution does not survive the boundary; this records only that some of
   * the summarized input was relayed. It exists because `origin` is dropped by
   * summarization and the textual `<cross-session-message>` wrapper is rewritten
   * by the model that writes the summary — so without this, a peer's request can
   * re-enter the conversation as the user's own stated intent.
   *
   * Read by the auto-mode classifier (`buildTranscriptEntries`).
   */
  summarizedRelayedInput?: true
  summarizeMetadata?: {
    messagesSummarized: number
    userContext?: string
    direction?: PartialCompactDirection
  }
  /** Host-owned model-visible Script status, retained separately from selected output. */
  codeModeReceipt?: { cellId: string; text: string; toolUseId?: string }
  toolUseResult?: unknown
  /**
   * Terminal state for a tool result that is deliberately not a tool failure.
   * This survives transcript persistence and lets displays distinguish a user
   * cancellation from a failed invocation without parsing its model-facing body.
   */
  toolResultStatus?: 'cancelled'
  /** Measured tool.call time in ms, without approval or queue waits. Display only. */
  toolDurationMs?: number
  /** Engine-owned execution evidence paired to this tool result. */
  toolExecutionEvidence?: import('../utils/permissions/toolExecutionEvidence.js').ToolExecutionEvidence
  /** Engine-owned negative decision evidence; never parsed from tool output. */
  permissionDecision?: import('../utils/permissions/permissionDecisionContext.js').PermissionDecisionContext
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
  imagePasteIds?: number[]
  /** Owns both tool_result blocks and supplemental user-role tool output. */
  sourceToolAssistantUUID?: UUID
  permissionMode?: string
  origin?: MessageOrigin
  /** Missing or null means no proven submission-time proposal association. */
  priorAssistantContext?: PriorAssistantContext | null
  /** Engine-owned source identities accepted together by this durable input. */
  acceptedInputUuids?: string[]
  planContent?: string
}

export type AssistantMessage<TContentBlock = BetaContentBlock | ContentBlock | ContentBlockParam> = {
  type: 'assistant'
  isVirtual?: true
  codeMode?: CodeModeMetadata
  uuid: UUID | string
  timestamp?: string
  /**
   * Internal no-response marker. Kept in model context/transcript bookkeeping,
   * never rendered as assistant-authored transcript content.
   */
  isInternalNoResponseSentinel?: true
  advisorModel?: string
  /** Provider-message-scoped raw reasoning availability, preserved across normalization. */
  hasRawReasoning?: boolean
  requestId?: string | null
  message: {
    id?: string
    model?: string
    role?: 'assistant'
    content: TContentBlock[]
    usage?: BetaUsage
    stop_reason?: string | null
    stop_sequence?: string | null
  }
  isApiErrorMessage?: boolean
  /** Working transport on a synthetic Codex output-limit notice from a compaction fork. */
  compactRetryTransport?: 'http' | 'websocket'
  /** Unfinished provider preview that was abandoned before the terminal error. */
  discardedStreamMessageId?: string
  apiError?: unknown
  error?: unknown
  errorDetails?: unknown
  deferredTerminalFailure?: DeferredTerminalFailureV1
}

export type AttachmentMessage = {
  type: 'attachment'
  uuid: UUID | string
  timestamp?: string
  attachment: unknown
}

export type ProgressMessage<TData = unknown> = {
  type: 'progress'
  uuid: UUID | string
  timestamp?: string
  subtype?: string
  content?: string
  data?: TData
}

export type SystemMessage = {
  type: 'system'
  uuid: UUID | string
  timestamp?: string
  subtype: string
  level?: SystemMessageLevel
  content?: string
  data?: unknown
  toolUseID?: string
  compactMetadata?: CompactMetadata
  /** Exact negative decision evidence carried across compaction by the engine. */
  permissionDecisions?: import('../utils/permissions/permissionDecisionContext.js').PermissionDecisionContext[]
}

export type SystemAPIErrorMessage = SystemMessage & {
  subtype: 'api_error'
}

/**
 * A transport failure the engine is recovering from inside the same turn.
 * A continuation keeps completed output. A thinking-only replay identifies
 * the abandoned stream so transient previews can be cleared.
 */
export type SystemTransportRecoveryMessage = SystemMessage & {
  subtype: 'transport_recovery'
  content: string
  attempt: number
  maxAttempts: number
  discardedStreamMessageId?: string
}

export type SystemInformationalMessage = SystemMessage & {
  subtype: 'informational'
}

export type SystemWorkspaceHandoffOutcomeMessage = SystemMessage & {
  subtype: 'workspace_handoff_outcome'
  content: string
  data: { operationId: string; outcome: import('../app-runtime/handoff.js').HandoffTerminalOutcome }
}

export type SystemLocalCommandMessage = SystemMessage & {
  subtype: 'local_command'
  content: string
}

export type SystemCompactBoundaryMessage = SystemMessage & {
  subtype: 'compact_boundary'
}

export type SystemMicrocompactBoundaryMessage = SystemMessage & {
  subtype: 'microcompact_boundary'
}

export type SystemStopHookSummaryMessage = SystemMessage & {
  subtype: 'stop_hook_summary'
}

export type SystemBridgeStatusMessage = SystemMessage & {
  subtype: 'bridge_status'
}

export type SystemTurnDurationMessage = SystemMessage & {
  subtype: 'turn_duration'
}

export type SystemThinkingMessage = SystemMessage & {
  subtype: 'thinking'
}

export type SystemMemorySavedMessage = SystemMessage & {
  subtype: 'memory_saved'
}

export type SystemPermissionRetryMessage = SystemMessage & {
  subtype: 'permission_retry'
}

export type SystemScheduledTaskFireMessage = SystemMessage & {
  subtype: 'scheduled_task_fire'
}

export type SystemAwaySummaryMessage = SystemMessage & {
  subtype: 'away_summary'
}

export type SystemApiMetricsMessage = SystemMessage & {
  subtype: 'api_metrics'
}

export type SystemAgentsKilledMessage = SystemMessage & {
  subtype: 'agents_killed'
}

export type SystemFileSnapshotMessage = SystemMessage & {
  subtype: 'file_snapshot'
}

export type MessageContentBlock = {
  type: string
  name?: string
  tool_use_id?: string
  id?: string
  input?: Record<string, unknown> | string
  is_error?: boolean
  [key: string]: unknown
}

export type GroupedToolUseMessage = {
  type: 'grouped_tool_use'
  uuid: UUID | string
  timestamp?: string
  toolName: string
  messages: AssistantMessage[]
  results: NormalizedUserMessage[]
  displayMessage: AssistantMessage
  messageId?: string
  toolUses?: unknown[]
  message?: { content?: MessageContentBlock[] | string }
}

export type CollapsedReadSearchGroup = {
  type: 'collapsed_read_search'
  uuid: UUID | string
  timestamp?: string
  messages: CollapsibleMessage[]
  displayMessage: NormalizedAssistantMessage | NormalizedUserMessage
  searchCount: number
  readCount: number
  listCount: number
  replCount: number
  memorySearchCount: number
  memoryReadCount: number
  memoryWriteCount: number
  readFilePaths: string[]
  searchArgs?: string[]
  latestDisplayHint?: string
  mcpCallCount?: number
  mcpServerNames?: string[]
  bashCount?: number
  gitOpBashCount?: number
  commits?: unknown[]
  pushes?: unknown[]
  branches?: unknown[]
  prs?: unknown[]
  hookTotalMs?: number
  hookCount?: number
  hookInfos?: StopHookInfo[]
  relevantMemories?: unknown[]
  teamMemorySearchCount?: number
  teamMemoryReadCount?: number
  teamMemoryWriteCount?: number
  message?: { content?: MessageContentBlock[] | string }
}

export type TombstoneMessage = {
  type: 'tombstone'
  uuid: UUID | string
  timestamp?: string
}

export type ToolUseSummaryMessage = SystemMessage & {
  subtype: 'tool_use_summary'
}

export type HookResultMessage = SystemMessage & {
  subtype: 'hook_result'
}

export type CollapsibleMessage =
  | GroupedToolUseMessage
  | CollapsedReadSearchGroup

export type CompactMetadata = {
  preCompactDiscoveredTools?: string[]
  messagesSummarized?: number
  userContext?: string
  direction?: PartialCompactDirection
  trigger?: 'manual' | 'auto'
  preTokens?: number
  rapidRefill?: { scopeId: string; consecutiveRefills: number }
  preservedSegment?: {
    headUuid: string
    anchorUuid: string
    tailUuid: string
  }
  /**
   * Explicit membership for the preserved suffix. Additive: `preservedSegment`
   * is still written for transcripts read by the head/tail walk, and boundaries
   * written before this field existed carry only that.
   *
   * `durableUuids` names preserved messages that reach the transcript, in chain
   * order, and is what resume relinks against. `liveUuids` is the in-process
   * superset including messages `isLoggableMessage` drops (progress, silent
   * hook successes);
   * it is NOT crash durable and must never be treated as recoverable state.
   */
  preservedMessages?: {
    anchorUuid: string
    durableUuids: string[]
    liveUuids?: string[]
  }
}

export type RequestStartEvent = {
  type: 'request_start'
  [key: string]: unknown
}

export type StreamEvent = {
  type: string
  [key: string]: unknown
}

export type StopHookInfo = {
  [key: string]: unknown
}

export type NormalizedUserMessage = UserMessage
export type NormalizedAssistantMessage<TContentBlock = BetaContentBlock | ContentBlock | ContentBlockParam> = AssistantMessage<TContentBlock>
export type NormalizedMessage =
  | UserMessage
  | AssistantMessage
  | AttachmentMessage
  | SystemMessage
  | GroupedToolUseMessage
  | CollapsedReadSearchGroup
  | ProgressMessage
  | TombstoneMessage

export type RenderableMessage = Exclude<NormalizedMessage, ProgressMessage>

export type Message = NormalizedMessage

export type UserToolResultMessage = UserMessage & {
  message: {
    role: 'user'
    content: ToolResultBlockParam[]
  }
}
