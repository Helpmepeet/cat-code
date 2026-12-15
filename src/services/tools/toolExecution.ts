import { isPersistentClockTool } from '../../utils/clockToolNames.js'
import { createContextualAttempt } from '../../utils/permissions/contextualAuthorization.js'
import { basename } from 'path'
import { bindCodeModeWrapperApproval, captureCodeModePermissionPolicy } from '../../tools/REPLTool/codeModeAdmission.js'
import { AGENT_TOOL_NAME } from '../../tools/AgentTool/constants.js'
import { isScriptFirstFileMutation, REPL_TOOL_NAME } from '../../tools/REPLTool/constants.js'
import { POLL_TOOL_NAME } from '../../tools/PollTool/constants.js'
import { deliverCodeModeOutput, scriptReceiptForTool } from '../../tools/REPLTool/codeModeReceipt.js'
import { acquireCodeModeToolLane, type CodeModeToolSlot } from './codeModeToolScheduling.js'
import { canOverlapCodeModeRead } from '../../tools/REPLTool/codeModeConcurrency.js'
import { UNRESOLVED_TOOL_MESSAGE } from './interruptedToolRun.js'
import type { CodeModeTaskState } from '../../tasks/CodeModeTask.js'
import type { Attachment } from '../../utils/attachments.js'
import { recordToolActivity } from '../../app-runtime/toolActivity.js'
import { feature } from 'bun:bundle'
import { assertLidWorkAdmission } from '../lidClosedWork.js'
import { isHandoffExecutionFenced } from '../../app-runtime/handoff.js'
import { createHandoffSkippedResult } from './handoffExecution.js'
import type { UUID } from 'crypto'
import { isDeepStrictEqual } from 'util'
import type {
  ContentBlockParam,
  ToolResultBlockParam,
  ToolUseBlock,
} from '@anthropic-ai/sdk/resources/index.mjs'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  extractMcpToolDetails,
  extractSkillName,
  extractToolInputForTelemetry,
  getFileExtensionForAnalytics,
  getFileExtensionsFromBashCommand,
  isToolDetailsLoggingEnabled,
  mcpToolDetailsForAnalytics,
  sanitizeToolNameForAnalytics,
} from 'src/services/analytics/metadata.js'
import {
  addToToolDuration,
  getCodeEditToolDecisionCounter,
  getOriginalCwd,
  getStatsStore,
} from '../../bootstrap/state.js'
import { beginWorkspaceToolUse, WORKTREE_BUSY } from '../../utils/workspaceTransition.js'
import {
  buildCodeEditToolAttributes,
  isCodeEditingTool,
} from '../../hooks/toolPermission/permissionLogging.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import {
  findToolByName,
  type Tool,
  type ToolProgress,
  type ToolProgressData,
  type ToolUseContext,
} from '../../Tool.js'
import type { BashToolInput } from '../../tools/BashTool/BashTool.js'
import { bindAutoReadExecution } from '../../tools/BashTool/autoReadOnly.js'
import { startSpeculativeClassifierCheck } from '../../tools/BashTool/bashPermissions.js'
import { publishScriptShellOutcome } from '../../tools/BashTool/shellOutcome.js'
import { BASH_TOOL_NAME } from '../../tools/BashTool/toolName.js'
import { checkCuaDriverToolCall, getCuaDriverMcpServer } from '../../utils/cuaDriver/guard.js'
import { ensureCuaDriverDaemon } from '../../utils/cuaDriver/run.js'
import { FILE_EDIT_TOOL_NAME } from '../../tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../../tools/FileReadTool/prompt.js'
import { codeModeReadHookOutput } from '../../utils/fileStateCache.js'
import { FILE_WRITE_TOOL_NAME } from '../../tools/FileWriteTool/prompt.js'
import { projectFilePatchErrorForModel } from '../../tools/FilePatchTool/modelError.js'
import { FILE_PATCH_TOOL_NAME, isFilePatchToolName } from '../../tools/FilePatchTool/constants.js'
import {
  FilePatchError,
  MAX_FILE_PATCH_ERROR_REPAIR_LENGTH,
  MAX_FILE_PATCH_FAILURE_DETAIL_MESSAGE_LENGTH,
  MAX_FILE_PATCH_FAILURE_DETAILS,
  serializeFilePatchError,
  normalizeFilePatchDiagnosticMetadata,
  type FilePatchFailureDetail,
  type FilePatchModelError,
  type FilePatchOperationType,
} from '../../tools/FilePatchTool/types.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../../tools/NotebookEditTool/constants.js'
import { POWERSHELL_TOOL_NAME } from '../../tools/PowerShellTool/toolName.js'
import { parseGitCommitId } from '../../tools/shared/gitOperationTracking.js'
import {
  isDeferredTool,
  TOOL_SEARCH_TOOL_NAME,
} from '../../tools/ToolSearchTool/prompt.js'
import type { HookProgress } from '../../types/hooks.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  ProgressMessage,
  StopHookInfo,
  UserMessage,
} from '../../types/message.js'
import { count } from '../../utils/array.js'
import { createAttachmentMessage, getNestedMemoryAttachmentsForFile } from '../../utils/attachments.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  AbortError,
  errorMessage,
  getErrnoCode,
  ShellError,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../utils/errors.js'
import { getPreparedFileMutation } from '../../utils/fileAuthorization.js'
import { executePermissionDeniedHooks } from '../../utils/hooks.js'
import { deferSkillCommandHooks } from '../../utils/hooks/registerSkillHooks.js'
import { logError } from '../../utils/log.js'
import { checkRuleBasedPermissions, getEffectiveAutoMode, hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'
import {
  CANCEL_MESSAGE,
  MALFORMED_TOOL_INPUT,
  createProgressMessage,
  createStopHookSummaryMessage,
  createToolResultStopMessage,
  createUserMessage,
  withMemoryCorrectionHint,
  wrapInSystemReminder,
} from '../../utils/messages.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
} from '../../utils/permissions/PermissionResult.js'
import { recordAutoModeOutcome } from '../../utils/permissions/autoModeMeta.js'
import { captureToolExecutionEvidence, type ToolExecutionEvidence } from '../../utils/permissions/toolExecutionEvidence.js'
import { getHumanPermissionRefusal, markHumanPermissionRefusal, permissionRefusalOutcome, type PermissionDecisionContext } from '../../utils/permissions/permissionDecisionContext.js'
import { discardQuestionSelections } from '../../utils/questionSelections.js'
import {
  startSessionActivity,
  stopSessionActivity,
} from '../../utils/sessionActivity.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import {
  recordToolExecutionEnd,
  recordToolExecutionStart,
  type ModelAttemptOutcome,
} from '../../utils/sessionStorage.js'
import { Stream } from '../../utils/stream.js'
import { logOTelEvent } from '../../utils/telemetry/events.js'
import {
  addToolContentEvent,
  endToolBlockedOnUserSpan,
  endToolExecutionSpan,
  endToolSpan,
  isBetaTracingEnabled,
  startToolBlockedOnUserSpan,
  startToolExecutionSpan,
  startToolSpan,
} from '../../utils/telemetry/sessionTracing.js'
import {
  formatError,
  formatZodValidationError,
} from '../../utils/toolErrors.js'
import {
  getPersistenceThreshold,
  processPreMappedToolResultBlock,
  processToolResultBlock,
} from '../../utils/toolResultStorage.js'
import {
  extractDiscoveredToolNames,
  isToolSearchEnabledOptimistic,
  isToolSearchToolAvailable,
} from '../../utils/toolSearch.js'
import {
  McpAuthError,
  McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../mcp/client.js'
import { mcpInfoFromString } from '../mcp/mcpStringUtils.js'
import { normalizeNameForMCP } from '../mcp/normalization.js'
import type { MCPServerConnection } from '../mcp/types.js'
import {
  getLoggingSafeMcpBaseUrl,
  getMcpServerScopeFromToolName,
  isMcpTool,
} from '../mcp/utils.js'
import {
  resolveHookPermissionDecision,
  runPostToolUseFailureHooks,
  runPostToolUseHooks,
  runPreToolUseHooks,
} from './toolHooks.js'
import {
  authorizeFinalToolInput,
  clearUserApprovalReceipts,
  freezeCanonicalToolInput,
  ToolInputPreparation,
} from './toolInputSecurity.js'
import {
  attachTrustedSedEditToExecution,
  clearTrustedSedEditApprovals,
  clearTrustedSedEditExecutionCapability,
} from '../../tools/BashTool/sedEditCapability.js'

/** Minimum total hook duration (ms) to show inline timing summary */
export const HOOK_TIMING_DISPLAY_THRESHOLD_MS = 500
/** Log a debug warning when hooks/permission-decision block for this long. Matches
 * BashTool's PROGRESS_THRESHOLD_MS — the collapsed view feels stuck past this. */
const SLOW_PHASE_LOG_THRESHOLD_MS = 2000

export function classifyReturnedToolExecution(
  result: { is_error?: boolean },
): 'succeeded' | 'failed' {
  return result.is_error === true ? 'failed' : 'succeeded'
}

/**
 * Classify a tool execution error into a telemetry-safe string.
 *
 * In minified/external builds, `error.constructor.name` is mangled into
 * short identifiers like "nJT" or "Chq" — useless for diagnostics.
 * This function extracts structured, telemetry-safe information instead:
 * - TelemetrySafeError: use its telemetryMessage (already vetted)
 * - Node.js fs errors: log the error code (ENOENT, EACCES, etc.)
 * - Known error types: use their unminified name
 * - Fallback: "Error" (better than a mangled 3-char identifier)
 */
export function classifyToolError(error: unknown): string {
  if (error instanceof FilePatchError) {
    return `FilePatchError:${error.code}`
  }
  if (
    error instanceof TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  ) {
    return error.telemetryMessage.slice(0, 200)
  }
  if (error instanceof Error) {
    // Node.js filesystem errors have a `code` property (ENOENT, EACCES, etc.)
    // These are safe to log and much more useful than the constructor name.
    const errnoCode = getErrnoCode(error)
    if (typeof errnoCode === 'string') {
      return `Error:${errnoCode}`
    }
    // ShellError, ImageSizeError, etc. have stable `.name` properties
    // that survive minification (they're set in the constructor).
    if (error.name && error.name !== 'Error' && error.name.length > 3) {
      return error.name.slice(0, 60)
    }
    return 'Error'
  }
  return 'UnknownError'
}

export function withholdsScriptChildOutput(message: MessageUpdateLazy['message']): boolean {
  if (message?.type !== 'attachment') return false
  return ['hook_stopped_continuation', 'hook_blocking_error', 'hook_cancelled'].includes(
    (message.attachment as Attachment).type,
  )
}

function buildToolErrorResult(
  error: unknown,
  content: string,
): { modelContent: string; persistedResult: unknown } {
  if (error instanceof FilePatchError) {
    const structured = serializeFilePatchError(error)
    return {
      modelContent: `<tool_use_error>${jsonStringify(projectFilePatchErrorForModel(structured))}</tool_use_error>`,
      persistedResult: structured,
    }
  }
  return {
    modelContent: error instanceof McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      ? error.modelOutput ?? content
      : content,
    persistedResult: `Error: ${content}`,
  }
}

function buildFilePatchValidationError(
  message: string,
  meta: Record<string, unknown> | undefined,
): FilePatchModelError | null {
  if (typeof meta?.code !== 'string') return null

  const details = Array.isArray(meta.details)
    ? meta.details.flatMap(detail => {
        if (typeof detail !== 'object' || detail === null) return []
        const candidate = detail as Record<string, unknown>
        if (
          typeof candidate.code !== 'string' ||
          !isFilePatchOperationType(candidate.operation) ||
          typeof candidate.path !== 'string' ||
          typeof candidate.message !== 'string'
        ) {
          return []
        }
        const diagnostics = normalizeFilePatchDiagnosticMetadata(candidate.diagnostics)
        const normalized: FilePatchFailureDetail = {
          ...(diagnostics === undefined ? {} : { diagnostics }),
          code: candidate.code,
          operation: candidate.operation,
          path: candidate.path,
          message: boundFilePatchErrorText(
            candidate.message,
            MAX_FILE_PATCH_FAILURE_DETAIL_MESSAGE_LENGTH,
          ),
          ...(isPatchSourceSpan(candidate.patchSourceSpan) ? { patchSourceSpan: candidate.patchSourceSpan } : {}),
          ...(typeof candidate.moveTo === 'string'
            ? { moveTo: candidate.moveTo }
            : {}),
          ...(typeof candidate.hunkIndex === 'number'
            ? { hunkIndex: candidate.hunkIndex }
            : {}),
          ...(typeof candidate.hunkCount === 'number'
            ? { hunkCount: candidate.hunkCount }
            : {}),
        }
        return [normalized]
      })
    : []
  const diagnostics = normalizeFilePatchDiagnosticMetadata(meta.diagnostics)
  return {
    type: 'file_patch_error',
    ...(diagnostics === undefined ? {} : { diagnostics }),
    code: meta.code,
    ...(isFilePatchOperationType(meta.operation)
      ? { operation: meta.operation }
      : {}),
    ...(typeof meta.path === 'string' ? { path: meta.path } : {}),
    ...(typeof meta.moveTo === 'string' ? { moveTo: meta.moveTo } : {}),
    ...(typeof meta.hunkIndex === 'number'
      ? { hunkIndex: meta.hunkIndex }
      : {}),
    ...(typeof meta.hunkCount === 'number'
      ? { hunkCount: meta.hunkCount }
      : {}),
    details: details.slice(0, MAX_FILE_PATCH_FAILURE_DETAILS),
    ...(meta.code === 'PATCH_PREFLIGHT_FAILED' && meta.omittedFailureCount === undefined ? {} : {
      omittedFailureCount: (typeof meta.omittedFailureCount === 'number' ? meta.omittedFailureCount : 0) + Math.max(0, details.length - MAX_FILE_PATCH_FAILURE_DETAILS),
    }),
    ...(isPatchSourceSpan(meta.patchSourceSpan) ? { patchSourceSpan: meta.patchSourceSpan } : {}),
    mutationOutcome: 'no-mutation',
    repair: boundFilePatchErrorText(message, MAX_FILE_PATCH_ERROR_REPAIR_LENGTH),
  }
}

function isPatchSourceSpan(
  value: unknown,
): value is { startLine: number; endLine: number } {
  if (typeof value !== 'object' || value === null) return false
  const span = value as Record<string, unknown>
  return (
    Number.isSafeInteger(span.startLine) && Number.isSafeInteger(span.endLine) &&
    (span.startLine as number) > 0 &&
    (span.endLine as number) >= (span.startLine as number)
  )
}

function isFilePatchOperationType(
  value: unknown,
): value is FilePatchOperationType {
  return value === 'add' || value === 'update' || value === 'delete'
}

function boundFilePatchErrorText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength - 20)}… [truncated]`
}

/**
 * Map a rule's origin to the documented OTel `source` vocabulary, matching
 * the interactive path's semantics (permissionLogging.ts:81): session-scoped
 * grants are temporary, on-disk grants are permanent, and user-authored
 * denies are user_reject regardless of persistence. Everything the user
 * didn't write (cliArg, policySettings, projectSettings, flagSettings) is
 * config.
 */
function ruleSourceToOTelSource(
  ruleSource: string,
  behavior: 'allow' | 'deny',
): string {
  switch (ruleSource) {
    case 'session':
      return behavior === 'allow' ? 'user_temporary' : 'user_reject'
    case 'localSettings':
    case 'userSettings':
      return behavior === 'allow' ? 'user_permanent' : 'user_reject'
    default:
      return 'config'
  }
}

/**
 * Map a PermissionDecisionReason to the OTel `source` label for the
 * non-interactive tool_decision path, staying within the documented
 * vocabulary (config, hook, user_permanent, user_temporary, user_reject).
 *
 * For permissionPromptTool, the SDK host may set decisionClassification on
 * the PermissionResult to tell us exactly what happened (once vs always vs
 * cache hit — the host knows, we can't tell from {behavior:'allow'} alone).
 * Without it, we fall back conservatively: allow → user_temporary,
 * deny → user_reject.
 */
function decisionReasonToOTelSource(
  reason: PermissionDecisionReason | undefined,
  behavior: 'allow' | 'deny',
): string {
  if (!reason) {
    return 'config'
  }
  switch (reason.type) {
    case 'permissionPromptTool': {
      // toolResult is typed `unknown` on PermissionDecisionReason but carries
      // the parsed Output from PermissionPromptToolResultSchema. Narrow at
      // runtime rather than widen the cross-file type.
      const toolResult = reason.toolResult as
        | { decisionClassification?: string }
        | undefined
      const classified = toolResult?.decisionClassification
      if (
        classified === 'user_temporary' ||
        classified === 'user_permanent' ||
        classified === 'user_reject'
      ) {
        return classified
      }
      return behavior === 'allow' ? 'user_temporary' : 'user_reject'
    }
    case 'rule':
      return ruleSourceToOTelSource(reason.rule.source, behavior)
    case 'hook':
      return 'hook'
    case 'mode':
    case 'classifier':
    case 'subcommandResults':
    case 'asyncAgent':
    case 'sandboxOverride':
    case 'workingDir':
    case 'safetyCheck':
    case 'other':
      return 'config'
    default: {
      const _exhaustive: never = reason
      return 'config'
    }
  }
}

function getNextImagePasteId(messages: Message[]): number {
  let maxId = 0
  for (const message of messages) {
    if (message.type === 'user' && message.imagePasteIds) {
      for (const id of message.imagePasteIds) {
        if (id > maxId) maxId = id
      }
    }
  }
  return maxId + 1
}

export type MessageUpdateLazy<M extends Message = Message> = {
  message: M
  stopScript?: true
  contextModifier?: {
    toolUseID: string
    modifyContext: (context: ToolUseContext) => ToolUseContext
  }
}

export function isHookStopResult(message: Message): boolean {
  return message.type === 'attachment' && message.attachment.type === 'hook_stopped_continuation'
}

export function createHookStoppedToolResult(toolUseId: string, assistant: AssistantMessage): UserMessage {
  return createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: 'Not run: a tool hook stopped execution.' }],
    sourceToolAssistantUUID: assistant.uuid,
  })
}

export type McpServerType =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'ws'
  | 'sdk'
  | 'sse-ide'
  | 'ws-ide'
  | 'claudeai-proxy'
  | undefined

function findMcpServerConnection(
  toolName: string,
  mcpClients: MCPServerConnection[],
): MCPServerConnection | undefined {
  if (!toolName.startsWith('mcp__')) {
    return undefined
  }

  const mcpInfo = mcpInfoFromString(toolName)
  if (!mcpInfo) {
    return undefined
  }

  // mcpInfo.serverName is normalized (e.g., "claude_ai_Slack"), but client.name
  // is the original name (e.g., "claude.ai Slack"). Normalize both for comparison.
  return mcpClients.find(
    client => normalizeNameForMCP(client.name) === mcpInfo.serverName,
  )
}

/**
 * Extracts the MCP server transport type from a tool name.
 * Returns the server type (stdio, sse, http, ws, sdk, etc.) for MCP tools,
 * or undefined for built-in tools.
 */
function getMcpServerType(
  toolName: string,
  mcpClients: MCPServerConnection[],
): McpServerType {
  const serverConnection = findMcpServerConnection(toolName, mcpClients)

  if (serverConnection?.type === 'connected') {
    // Handle stdio configs where type field is optional (defaults to 'stdio')
    return serverConnection.config.type ?? 'stdio'
  }

  return undefined
}

/**
 * Extracts the MCP server base URL for a tool by looking up its server connection.
 * Returns undefined for stdio servers, built-in tools, or if the server is not connected.
 */
function getMcpServerBaseUrlFromToolName(
  toolName: string,
  mcpClients: MCPServerConnection[],
): string | undefined {
  const serverConnection = findMcpServerConnection(toolName, mcpClients)
  if (serverConnection?.type !== 'connected') {
    return undefined
  }
  return getLoggingSafeMcpBaseUrl(serverConnection.config)
}

function authoringWorkspaceChanged(context: ToolUseContext, tool: Tool | undefined): boolean {
  if (tool && !tool.isMcp && !tool.mcpInfo && (tool.name === 'TaskStop' || tool.name === 'TaskOutput')) return false
  return context.authoringWorkspace !== undefined && context.authoringWorkspace !== getOriginalCwd()
}

function checkoutChangedResult(toolUseId: string, assistantMessage: AssistantMessage): UserMessage {
  return createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: 'The checkout changed before this tool call started. Reissue it from the current workspace.' }],
    sourceToolAssistantUUID: assistantMessage.uuid as UUID,
    toolResultStatus: 'cancelled',
  })
}

export async function* runToolUse(
  toolUse: ToolUseBlock,
  assistantMessage: AssistantMessage,
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdateLazy, void> {
  if (toolUse.input === MALFORMED_TOOL_INPUT) {
    yield { message: createUserMessage({
      content: [{
        type: 'tool_result', tool_use_id: toolUse.id, is_error: true,
        content: 'The tool arguments were incomplete or invalid JSON. Retry with complete arguments.',
      }],
      sourceToolAssistantUUID: assistantMessage.uuid as UUID,
    }) }
    return
  }
  const resolvedTool = findToolByName(toolUseContext.options.tools, toolUse.name)
  const canonicalName = resolvedTool?.name
  const builtin = !resolvedTool?.isMcp && !resolvedTool?.mcpInfo
  const control = builtin && (canonicalName === REPL_TOOL_NAME || canonicalName === 'TaskStop' || canonicalName === 'TaskOutput' ||
    canonicalName === 'JumpToProject' || canonicalName === 'EnterWorktree' || canonicalName === 'ExitWorktree')
  // Both waits can end on a Script that still needs to run a child tool.
  const clock = builtin && canonicalName !== undefined && isPersistentClockTool(canonicalName)
  const poll = builtin && canonicalName === POLL_TOOL_NAME && toolUseContext.codeModePoll &&
    resolvedTool === (await import('../../tools/PollTool/PollTool.js')).PollTool
  const scriptRead = assistantMessage.codeMode && toolUseContext.isCodeModeConcurrentRead
    ? () => canOverlapCodeModeRead(toolUseContext, toolUse.name, toolUse.input)
    : undefined
  const slot = control || clock || poll ? null : await acquireCodeModeToolLane(toolUseContext, scriptRead)
  if (slot === undefined) {
    const content = createToolResultStopMessage(toolUse.id)
    content.content = withMemoryCorrectionHint(CANCEL_MESSAGE)
    yield { message: createUserMessage({
      content: [content], toolUseResult: CANCEL_MESSAGE, toolResultStatus: 'cancelled',
      sourceToolAssistantUUID: assistantMessage.uuid as UUID,
    }) }
    return
  }
  const leaveWorkspace = control ? () => {} : beginWorkspaceToolUse()
  try {
    if (!leaveWorkspace) {
      yield { message: createUserMessage({
        content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: WORKTREE_BUSY, is_error: true }],
        sourceToolAssistantUUID: assistantMessage.uuid as UUID,
      }) }
      return
    }
    const updates = runToolUseUnscheduled(toolUse, assistantMessage, canUseTool, toolUseContext, slot)
    const reminderHost = resolvedTool && toolUseContext.scriptFirstFileEdits &&
      !assistantMessage.codeMode && isScriptFirstFileMutation(resolvedTool) ? toolUseContext.codeModeHost : undefined
    if (!reminderHost) {
      yield* updates
      return
    }
    for await (const update of updates) {
      yield update
      const result = update.message
      if (result.type === 'user' && result.toolResultStatus !== 'cancelled' && Array.isArray(result.message.content) &&
          result.message.content.some(block => block.type === 'tool_result' && block.tool_use_id === toolUse.id) &&
          !toolUseContext.abortController.signal.aborted && reminderHost.takeStandaloneEditReminder()) {
        yield { message: createUserMessage({
          content: wrapInSystemReminder('Prefer Script (REPL) for file edits in Code Mode. The result above describes this standalone call; do not repeat a completed edit.'),
          isMeta: true,
          sourceToolAssistantUUID: assistantMessage.uuid as UUID,
        }) }
      }
    }
  } finally {
    leaveWorkspace?.()
    slot?.release()
  }
}

async function* runToolUseUnscheduled(
  toolUse: ToolUseBlock,
  assistantMessage: AssistantMessage,
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
  slot: CodeModeToolSlot | null,
): AsyncGenerator<MessageUpdateLazy, void> {
  // A new permission occurrence cannot inherit a cancelled question receipt,
  // even if a provider reuses the same tool-use id and arguments.
  discardQuestionSelections(toolUse.id)
  const resolvedTool = findToolByName(toolUseContext.options.tools, toolUse.name)
  const canonicalName = resolvedTool?.name
  const taskControl = !resolvedTool?.isMcp && !resolvedTool?.mcpInfo && (canonicalName === 'TaskStop' || canonicalName === 'TaskOutput')
  if (authoringWorkspaceChanged(toolUseContext, resolvedTool)) {
    yield { message: checkoutChangedResult(toolUse.id, assistantMessage) }
    return
  }
  if (toolUseContext.interruptedToolRun?.blocked && !taskControl) {
    yield { message: createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: toolUse.id, is_error: true, content: `${UNRESOLVED_TOOL_MESSAGE} End this turn and wait for the results.` }],
      sourceToolAssistantUUID: assistantMessage.uuid as UUID,
    }) }
    return
  }
  const codeModeFence = toolUseContext.getCodeModeDispatchFence?.()
  if (codeModeFence) {
    yield { message: createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: toolUse.id, is_error: true, content: codeModeFence }],
      sourceToolAssistantUUID: assistantMessage.uuid as UUID,
    }) }
    return
  }
  if (isHandoffExecutionFenced(toolUseContext)) {
    yield { message: createHandoffSkippedResult(toolUse.id, assistantMessage) }
    return
  }
  const toolName = toolUse.name
  // Resolve canonical names and aliases only inside the pool granted to this
  // execution. Looking an alias up in the global registry would reintroduce a
  // capability that the current worker/session deliberately excluded.
  const tool = findToolByName(toolUseContext.options.tools, toolName)
  const messageId = assistantMessage.message.id
  const requestId = assistantMessage.requestId
  const mcpServerType = getMcpServerType(
    toolName,
    toolUseContext.options.mcpClients,
  )
  const mcpServerBaseUrl = getMcpServerBaseUrlFromToolName(
    toolName,
    toolUseContext.options.mcpClients,
  )

  // Check if the tool exists
  if (!tool) {
    const sanitizedToolName = sanitizeToolNameForAnalytics(toolName)
    logForDebugging(`Unknown tool ${toolName}: ${toolUse.id}`)
    logEvent('tengu_tool_use_error', {
      error:
        `No such tool available: ${sanitizedToolName}` as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizedToolName,
      toolUseID:
        toolUse.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      isMcp: toolName.startsWith('mcp__'),
      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(toolName, mcpServerType, mcpServerBaseUrl),
    })
    yield {
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: `<tool_use_error>Error: No such tool available: ${toolName}</tool_use_error>`,
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: `Error: No such tool available: ${toolName}`,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
    }
    // Abort the turn so the model cannot silently retry the same unknown tool
    // call indefinitely. Without this, the query loop feeds the error back to
    // the model and the model ignores it, producing an infinite silent hang.
    toolUseContext.abortController.abort(`unknown_tool:${toolName}`)
    return
  }

  const toolInput = toolUse.input as { [key: string]: string }
  try {
    if (toolUseContext.abortController.signal.aborted) {
      logEvent('tengu_tool_use_cancelled', {
        toolName: sanitizeToolNameForAnalytics(tool.name),
        toolUseID:
          toolUse.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isMcp: tool.isMcp ?? false,

        queryChainId: toolUseContext.queryTracking
          ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        queryDepth: toolUseContext.queryTracking?.depth,
        ...(mcpServerType && {
          mcpServerType:
            mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(mcpServerBaseUrl && {
          mcpServerBaseUrl:
            mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(requestId && {
          requestId:
            requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...mcpToolDetailsForAnalytics(
          tool.name,
          mcpServerType,
          mcpServerBaseUrl,
        ),
      })
      const content = createToolResultStopMessage(toolUse.id)
      content.content = withMemoryCorrectionHint(CANCEL_MESSAGE)
      yield {
        message: createUserMessage({
          content: [content],
          toolUseResult: CANCEL_MESSAGE,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      }
      return
    }

    for await (const update of streamedCheckPermissionsAndCallTool(
      tool,
      toolUse.id,
      toolInput,
      toolUseContext,
      canUseTool,
      assistantMessage,
      messageId,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
      slot,
    )) {
      yield update
    }
  } catch (error) {
    logError(error)
    const errorMessage = error instanceof Error ? error.message : String(error)
    const toolInfo = tool ? ` (${tool.name})` : ''
    const detailedError = `Error calling tool${toolInfo}: ${errorMessage}`

    yield {
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: `<tool_use_error>${detailedError}</tool_use_error>`,
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: detailedError,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
    }
  }
}

function streamedCheckPermissionsAndCallTool(
  tool: Tool,
  toolUseID: string,
  input: { [key: string]: boolean | string | number },
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: ReturnType<typeof getLoggingSafeMcpBaseUrl>,
  slot: CodeModeToolSlot | null,
): AsyncIterable<MessageUpdateLazy> {
  // This is a bit of a hack to get progress events and final results
  // into a single async iterable.
  //
  // Ideally the progress reporting and tool call reporting would
  // be via separate mechanisms.
  const stream = new Stream<MessageUpdateLazy>()
  const executionToolUseContext = tool.name === REPL_TOOL_NAME
    ? { ...toolUseContext, onCodeModeAudit: (message: Message) => stream.enqueue({ message }) }
    : toolUseContext
  const completion = checkPermissionsAndCallTool(
    tool,
    toolUseID,
    input,
    executionToolUseContext,
    canUseTool,
    assistantMessage,
    messageId,
    requestId,
    mcpServerType,
    mcpServerBaseUrl,
    slot,
    progress => {
      logEvent('tengu_tool_use_progress', {
        messageID:
          messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        toolName: sanitizeToolNameForAnalytics(tool.name),
        isMcp: tool.isMcp ?? false,

        queryChainId: toolUseContext.queryTracking
          ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        queryDepth: toolUseContext.queryTracking?.depth,
        ...(mcpServerType && {
          mcpServerType:
            mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(mcpServerBaseUrl && {
          mcpServerBaseUrl:
            mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(requestId && {
          requestId:
            requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...mcpToolDetailsForAnalytics(
          tool.name,
          mcpServerType,
          mcpServerBaseUrl,
        ),
      })
      stream.enqueue({
        message: createProgressMessage({
          toolUseID: progress.toolUseID,
          parentToolUseID: toolUseID,
          data: progress.data,
        }),
      })
    },
  )
    .then(results => {
      for (const result of results) {
        stream.enqueue(result)
      }
    })
    .catch(error => {
      stream.error(error)
    })
    .finally(() => {
      stream.done()
    })
  if (!slot) return stream
  // Closing the message iterator does not stop a tool that already started.
  // The detached lane remains reserved until its effects and hooks settle.
  return (async function* () {
    try { yield* stream }
    finally { await completion }
  })()
}

/**
 * Appended to Zod errors when a deferred tool wasn't in the discovered-tool
 * set — re-runs the claude.ts schema-filter scan dispatch-time to detect the
 * mismatch. The raw Zod error ("expected array, got string") doesn't tell the
 * model to re-load the tool; this hint does. Null if the schema was sent.
 */
export function buildSchemaNotSentHint(
  tool: Tool,
  messages: Message[],
  tools: readonly { name: string }[],
): string | null {
  // Optimistic gating — reconstructing claude.ts's full useToolSearch
  // computation is fragile. These two gates prevent pointing at a ToolSearch
  // that isn't callable; occasional misfires (Haiku, tst-auto below threshold)
  // cost one extra round-trip on an already-failing path.
  if (!isToolSearchEnabledOptimistic()) return null
  if (!isToolSearchToolAvailable(tools)) return null
  if (!isDeferredTool(tool)) return null
  const discovered = extractDiscoveredToolNames(messages)
  if (discovered.has(tool.name)) return null
  return (
    `\n\nThis tool's schema was not sent to the API — it was not in the discovered-tool set derived from message history. ` +
    `Without the schema in your prompt, typed parameters (arrays, numbers, booleans) get emitted as strings and the client-side parser rejects them. ` +
    `Load the tool first: call ${TOOL_SEARCH_TOOL_NAME} with query "select:${tool.name}", then retry this call.`
  )
}

async function checkPermissionsAndCallTool(
  tool: Tool,
  toolUseID: string,
  input: { [key: string]: boolean | string | number },
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: ReturnType<typeof getLoggingSafeMcpBaseUrl>,
  slot: CodeModeToolSlot | null,
  onToolProgress: (
    progress: ToolProgress<ToolProgressData> | ProgressMessage<HookProgress>,
  ) => void,
): Promise<MessageUpdateLazy[]> {
  // Validate input types with zod (surprisingly, the model is not great at generating valid input)
  const parsedInput = tool.inputSchema.safeParse(input)
  if (!parsedInput.success) {
    let errorContent = formatZodValidationError(tool.name, parsedInput.error)

    const schemaHint = buildSchemaNotSentHint(
      tool,
      toolUseContext.messages,
      toolUseContext.options.tools,
    )
    if (schemaHint) {
      logEvent('tengu_deferred_tool_schema_not_sent', {
        toolName: sanitizeToolNameForAnalytics(tool.name),
        isMcp: tool.isMcp ?? false,
      })
      errorContent += schemaHint
    }

    logForDebugging(
      `${tool.name} tool input error: ${errorContent.slice(0, 200)}`,
    )
    logEvent('tengu_tool_use_error', {
      error:
        'InputValidationError' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      errorDetails: errorContent.slice(
        0,
        2000,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(tool.name),
      isMcp: tool.isMcp ?? false,

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
    })
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>InputValidationError: ${errorContent}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: `InputValidationError: ${parsedInput.error.message}`,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }

  toolUseContext = { ...toolUseContext, toolUseId: toolUseID }
  const preparation = new ToolInputPreparation()
  try {
    toolUseContext = await preparation.prepare(
      tool,
      parsedInput.data,
      toolUseContext,
    )
  } catch (error) {
    await preparation.dispose()
    const patchError = error instanceof FilePatchError
      ? buildToolErrorResult(error, '')
      : undefined
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: patchError?.modelContent ??
                `<tool_use_error>Tool input preparation failed: ${formatError(error)}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: patchError?.persistedResult ?? 'Tool input preparation failed.',
          sourceToolAssistantUUID: assistantMessage.uuid as UUID,
        }),
      },
    ]
  }

  let executionContextForCleanup: ToolUseContext | undefined
  let contextualAttempt: Awaited<ReturnType<typeof createContextualAttempt>>
  try {
  // Validate input values. Each tool has its own validation logic
  const isValidCall = await tool.validateInput?.(
    parsedInput.data,
    toolUseContext,
  )
  if (isValidCall?.result === false) {
    await preparation.dispose()
    logForDebugging(
      `${tool.name} tool validation error: ${isValidCall.message?.slice(0, 200)}`,
    )
    logEvent('tengu_tool_use_error', {
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(tool.name),
      error: (
        tool.name === FILE_PATCH_TOOL_NAME
          ? String(
              (isValidCall.meta as { code?: unknown } | undefined)?.code ??
                `ValidationError:${isValidCall.errorCode}`,
            )
          : isValidCall.message
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      errorCode: isValidCall.errorCode,
      isMcp: tool.isMcp ?? false,

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
    })
    const structuredPatchValidation = isFilePatchToolName(tool.name)
      ? buildFilePatchValidationError(isValidCall.message, isValidCall.meta)
      : null
    const validationContent =
      structuredPatchValidation === null
        ? isValidCall.message
        : jsonStringify(projectFilePatchErrorForModel(structuredPatchValidation))
    const persistedValidationContent = structuredPatchValidation === null
      ? isValidCall.message : jsonStringify(structuredPatchValidation)
    const validationToolUseResult =
      isValidCall.meta === undefined
        ? `Error: ${isValidCall.message}`
        : {
            type: 'validation_error',
            content: `Error: ${persistedValidationContent}`,
            message: isValidCall.message,
            errorCode: isValidCall.errorCode,
            meta: structuredPatchValidation ?? isValidCall.meta,
          }
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>${validationContent}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: validationToolUseResult,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }
  // Speculatively start the bash allow classifier check early so it runs in
  // parallel with pre-tool hooks, deny/ask classifiers, and permission dialog
  // setup. The UI indicator (setClassifierChecking) is NOT set here — it's
  // set in interactiveHandler.ts only when the permission check returns `ask`
  // with a pendingClassifierCheck. This avoids flashing "classifier running"
  // for commands that auto-allow via prefix rules.
  if (
    tool.name === BASH_TOOL_NAME &&
    parsedInput.data &&
    'command' in parsedInput.data
  ) {
    const appState = toolUseContext.getAppState()
    startSpeculativeClassifierCheck(
      (parsedInput.data as BashToolInput).command,
      appState.toolPermissionContext,
      toolUseContext.abortController.signal,
      toolUseContext.options.isNonInteractiveSession,
    )
  }

  const resultingMessages = []

  let processedInput = parsedInput.data

  // Backfill legacy/derived fields on a deep clone so hooks/canUseTool see
  // them without affecting tool.call(). SendMessageTool adds fields; file
  // tools overwrite file_path with expandPath — that mutation must not reach
  // call() because tool results embed the input path verbatim (e.g. "File
  // created successfully at: {path}"), and changing it alters the serialized
  // transcript and VCR fixture hashes. An unchanged derived snapshot maps
  // back to the original canonical input after hooks complete.
  let callInput = processedInput
  const backfilledClone =
    tool.backfillObservableInput &&
    typeof processedInput === 'object' &&
    processedInput !== null
      ? (structuredClone(processedInput) as typeof processedInput)
      : null
  if (backfilledClone) {
    tool.backfillObservableInput!(backfilledClone as Record<string, unknown>)
    processedInput = backfilledClone
  }
  const preToolHookInputSnapshot = structuredClone(processedInput)

  let shouldPreventContinuation = false
  let stopReason: string | undefined
  let hookPermissionResult: PermissionResult | undefined
  const preToolHookInfos: StopHookInfo[] = []
  if (slot && assistantMessage.codeMode && toolUseContext.isCodeModeConcurrentRead &&
      !canOverlapCodeModeRead(toolUseContext, tool.name, processedInput)) slot.assertExclusive()
  const preToolHookStart = Date.now()
  for await (const result of runPreToolUseHooks(
    toolUseContext,
    tool,
    processedInput,
    toolUseID,
    assistantMessage.message.id,
    requestId,
    mcpServerType,
    mcpServerBaseUrl,
  )) {
    switch (result.type) {
      case 'message':
        if (result.message.message.type === 'progress') {
          onToolProgress(result.message.message)
        } else {
          resultingMessages.push(result.message)
          const att = result.message.message.attachment
          if (
            att &&
            'command' in att &&
            att.command !== undefined &&
            'durationMs' in att &&
            att.durationMs !== undefined
          ) {
            preToolHookInfos.push({
              command: att.command,
              durationMs: att.durationMs,
            })
          }
        }
        break
      case 'hookPermissionResult':
        hookPermissionResult = result.hookPermissionResult
        break
      case 'hookUpdatedInput':
        // Hook provided updatedInput without making a permission decision (passthrough)
        // Update processedInput so it's used in the normal permission flow
        processedInput = result.updatedInput
        break
      case 'preventContinuation':
        shouldPreventContinuation = result.shouldPreventContinuation
        break
      case 'stopReason':
        stopReason = result.stopReason
        break
      case 'additionalContext':
        resultingMessages.push(result.message)
        break
      case 'stop':
        await preparation.dispose()
        getStatsStore()?.observe(
          'pre_tool_hook_duration_ms',
          Date.now() - preToolHookStart,
        )
        resultingMessages.push({
          message: createUserMessage({
            content: [createToolResultStopMessage(toolUseID)],
            toolUseResult: `Error: ${stopReason}`,
            sourceToolAssistantUUID: assistantMessage.uuid,
          }),
        })
        return resultingMessages
    }
  }
  if (shouldPreventContinuation) {
    resultingMessages.push({
      message: createAttachmentMessage({
        type: 'hook_stopped_continuation',
        message: stopReason || 'Execution stopped by hook',
        hookName: 'PreToolUse:' + tool.name,
        toolUseID,
        hookEvent: 'PreToolUse',
      }),
    })
  }
  const preToolHookDurationMs = Date.now() - preToolHookStart
  getStatsStore()?.observe('pre_tool_hook_duration_ms', preToolHookDurationMs)
  if (preToolHookDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS) {
    logForDebugging(
      `Slow PreToolUse hooks: ${preToolHookDurationMs}ms for ${tool.name} (${preToolHookInfos.length} hooks)`,
      { level: 'info' },
    )
  }

  // Emit PreToolUse summary immediately so it's visible while the tool executes.
  // Use wall-clock time (not sum of individual durations) since hooks run in parallel.
  if (process.env.USER_TYPE === 'ant' && preToolHookInfos.length > 0) {
    if (preToolHookDurationMs > HOOK_TIMING_DISPLAY_THRESHOLD_MS) {
      resultingMessages.push({
        message: createStopHookSummaryMessage(
          preToolHookInfos.length,
          preToolHookInfos,
          [],
          false,
          undefined,
          false,
          'suggestion',
          undefined,
          'PreToolUse',
          preToolHookDurationMs,
        ),
      })
    }
  }

  let canonicalHookInput: Record<string, unknown>
  try {
    const permissionUpdatedInput =
      hookPermissionResult?.behavior !== 'deny' &&
      hookPermissionResult &&
      'updatedInput' in hookPermissionResult
        ? hookPermissionResult.updatedInput
        : undefined
    const effectiveHookInput = permissionUpdatedInput ?? processedInput
    const parsedHookInput =
      isDeepStrictEqual(effectiveHookInput, parsedInput.data) ||
      isDeepStrictEqual(effectiveHookInput, preToolHookInputSnapshot)
        ? parsedInput.data
        : tool.inputSchema.parse(effectiveHookInput)
    canonicalHookInput = isDeepStrictEqual(parsedHookInput, parsedInput.data)
      ? parsedInput.data
      : parsedHookInput
  } catch (error) {
    await preparation.dispose()
    const errorContent = `Final tool input failed schema validation: ${formatError(error)}`
    return [
      ...resultingMessages,
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>${errorContent}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: errorContent,
          sourceToolAssistantUUID: assistantMessage.uuid as UUID,
        }),
      },
    ]
  }
  processedInput = canonicalHookInput
  if (
    hookPermissionResult?.behavior !== 'deny' &&
    hookPermissionResult &&
    'updatedInput' in hookPermissionResult &&
    hookPermissionResult.updatedInput !== undefined
  ) {
    hookPermissionResult = {
      ...hookPermissionResult,
      updatedInput: canonicalHookInput,
    }
  }
  try {
    toolUseContext = await preparation.prepare(
      tool,
      processedInput,
      toolUseContext,
    )
    const hookValidation = await tool.validateInput?.(
      processedInput,
      toolUseContext,
    )
    if (hookValidation?.result === false) {
      await preparation.dispose()
      return [
        ...resultingMessages,
        {
          message: createUserMessage({
            content: [
              {
                type: 'tool_result',
                content: `<tool_use_error>${hookValidation.message}</tool_use_error>`,
                is_error: true,
                tool_use_id: toolUseID,
              },
            ],
            toolUseResult: `Error: ${hookValidation.message}`,
            sourceToolAssistantUUID: assistantMessage.uuid as UUID,
          }),
        },
      ]
    }
  } catch (error) {
    await preparation.dispose()
    const errorContent = `Final tool input validation failed: ${formatError(error)}`
    return [
      ...resultingMessages,
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>${errorContent}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: errorContent,
          sourceToolAssistantUUID: assistantMessage.uuid as UUID,
        }),
      },
    ]
  }

  processedInput = freezeCanonicalToolInput(processedInput)

  const toolAttributes: Record<string, string | number | boolean> = {}
  if (processedInput && typeof processedInput === 'object') {
    if (tool.name === FILE_READ_TOOL_NAME && 'file_path' in processedInput) {
      toolAttributes.file_path = String(processedInput.file_path)
    } else if (
      (tool.name === FILE_EDIT_TOOL_NAME ||
        tool.name === FILE_WRITE_TOOL_NAME) &&
      'file_path' in processedInput
    ) {
      toolAttributes.file_path = String(processedInput.file_path)
    } else if (tool.name === BASH_TOOL_NAME && 'command' in processedInput) {
      const bashInput = processedInput as BashToolInput
      toolAttributes.full_command = bashInput.command
    }
  }

  startToolSpan(
    tool.name,
    toolAttributes,
    isBetaTracingEnabled() ? jsonStringify(processedInput) : undefined,
  )
  startToolBlockedOnUserSpan()

  // Check whether we have permission to use the tool,
  // and ask the user for permission if we don't
  if (toolUseContext.waitForToolStream &&
      getEffectiveAutoMode(toolUseContext.getAppState().toolPermissionContext) !== null) {
    await toolUseContext.waitForToolStream()
  }
  const permissionMode = toolUseContext.getAppState().toolPermissionContext.mode
  const scriptPolicyIsCurrent = !tool.isMcp && tool.name === REPL_TOOL_NAME
    ? captureCodeModePermissionPolicy(toolUseContext) : undefined
  contextualAttempt = getEffectiveAutoMode(toolUseContext.getAppState().toolPermissionContext) === null
    ? undefined : await createContextualAttempt(tool, processedInput, toolUseContext, assistantMessage, toolUseID)
  const permissionStart = Date.now()

  async function resolvePermissions(context: ToolUseContext, decide: CanUseToolFn, observeOnly = false) {
    const resolved = await resolveHookPermissionDecision(
      hookPermissionResult, tool, processedInput, context, decide, assistantMessage, toolUseID, observeOnly,
    )
    const attempt = context.contextualAutoAttempt
    // A queued instruction can cross a file permission, model verdict, hook or
    // human reply. Reassess only the pending action with the new operator text.
    if (resolved.decision.behavior === 'allow' && attempt?.id === toolUseID &&
        attempt.mode === 'experimental' &&
        attempt.needsInstructionReview()) {
      const updated = await attempt.reviewFollowUp()
      if (updated.behavior !== 'allow') {
        resolved.decision = updated.behavior === 'ask'
          ? await decide(tool, resolved.input, context, assistantMessage, toolUseID, updated)
          : updated
      }
    }
    return resolved
  }

  if (contextualAttempt?.mode === 'shadow') {
    // Use the experimental routing gates for the candidate. Its attempt still
    // suppresses persistence, and the isolated context never reaches dispatch.
    const candidateContext: ToolUseContext = {
      ...toolUseContext,
      contextualAutoAttempt: Object.create(contextualAttempt, { mode: { value: 'experimental' } }),
      setAppState: () => {},
      localDenialTracking: toolUseContext.localDenialTracking && { ...toolUseContext.localDenialTracking },
    }
    try {
      const candidate = await resolvePermissions(candidateContext,
        async (...args) => args[5] ?? hasPermissionsToUseTool(...args), true)
      logForDebugging(`[contextual-auto-review] shadow disposition=${candidate.decision.behavior}`)
    } catch {
      logForDebugging('[contextual-auto-review] shadow disposition=unavailable')
    }
  } else if (contextualAttempt) {
    toolUseContext = { ...toolUseContext, contextualAutoAttempt: contextualAttempt }
  }

  const resolved = await resolvePermissions(toolUseContext, canUseTool)
  let permissionDecision = resolved.decision
  processedInput = resolved.input
  const permissionDurationMs = Date.now() - permissionStart
  // In auto mode, canUseTool awaits the classifier (side_query) — if that's
  // slow the collapsed view shows "Running…" with no (Ns) tick since
  // bash_progress hasn't started yet. Auto-only: in default mode this timer
  // includes interactive-dialog wait (user think time), which is just noise.
  if (
    permissionDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS &&
    permissionMode === 'auto'
  ) {
    logForDebugging(
      `Slow permission decision: ${permissionDurationMs}ms for ${tool.name} ` +
        `(mode=${permissionMode}, behavior=${permissionDecision.behavior})`,
      { level: 'info' },
    )
  }

  // Emit tool_decision OTel event and code-edit counter if the interactive
  // permission path didn't already log it (headless mode bypasses permission
  // logging, so we need to emit both the generic event and the code-edit
  // counter here)
  if (
    permissionDecision.behavior !== 'ask' &&
    !toolUseContext.toolDecisions?.has(toolUseID)
  ) {
    const decision =
      permissionDecision.behavior === 'allow' ? 'accept' : 'reject'
    const source = decisionReasonToOTelSource(
      permissionDecision.decisionReason,
      permissionDecision.behavior,
    )
    void logOTelEvent('tool_decision', {
      decision,
      source,
      tool_name: sanitizeToolNameForAnalytics(tool.name),
    })

    // Increment code-edit tool decision counter for headless mode
    if (isCodeEditingTool(tool.name)) {
      void buildCodeEditToolAttributes(
        tool,
        processedInput,
        decision,
        source,
      ).then(attributes => getCodeEditToolDecisionCounter()?.add(1, attributes))
    }
  }

  // Add message if permission was granted/denied by PermissionRequest hook
  if (
    permissionDecision.decisionReason?.type === 'hook' &&
    permissionDecision.decisionReason.hookName === 'PermissionRequest' &&
    permissionDecision.behavior !== 'ask'
  ) {
    resultingMessages.push({
      message: createAttachmentMessage({
        type: 'hook_permission_decision',
        decision: permissionDecision.behavior,
        toolUseID,
        hookEvent: 'PermissionRequest',
      }),
    })
  }

  let trustedSedEdit: import('../../tools/BashTool/sedEditCapability.js').TrustedSedEdit | undefined
  let userApprovalFeedback: string | undefined
  let finalInputApprovedByUser = false
  if (permissionDecision.behavior === 'allow') {
    const finalInput = await authorizeFinalToolInput(
      tool,
      permissionDecision.updatedInput ?? resolved.input ?? processedInput,
      hookPermissionResult?.behavior === 'allow' &&
        hookPermissionResult.updatedInput !== undefined
        ? parsedInput.data
        : resolved.input,
      permissionDecision,
      toolUseID,
      toolUseContext,
      assistantMessage,
      preparation,
      (changedTool, changedInput, changedContext) =>
        checkRuleBasedPermissions(
          changedTool,
          changedInput,
          changedContext,
        ),
      canUseTool,
    )
    permissionDecision = finalInput.decision
    processedInput = finalInput.input
    if (finalInput.allowed) {
      toolUseContext = finalInput.context
      trustedSedEdit = finalInput.trustedSedEdit
      userApprovalFeedback = finalInput.userApprovalFeedback
      finalInputApprovedByUser = finalInput.humanApprovedFinalInput
      if (toolUseContext.inlineCommand &&
        (tool.name !== BASH_TOOL_NAME ||
          trustedSedEdit !== undefined ||
          processedInput.command !== toolUseContext.inlineCommand.command ||
          processedInput.run_in_background === true)) {
        permissionDecision = {
          behavior: 'deny',
          message: 'The selected command was changed during authorization and was not executed.',
          decisionReason: { type: 'other', reason: 'Inline commands must execute unchanged' },
        }
      }
    }
  }

  if (!assistantMessage.codeMode && !scriptPolicyIsCurrent && contextualAttempt?.mode === 'experimental' &&
      permissionDecision.behavior === 'allow' && userApprovalFeedback) {
    permissionDecision = markHumanPermissionRefusal({
      behavior: 'ask',
      message: 'The user added instructions to this approval. Reconsider the action with their feedback.',
      contentBlocks: [{ type: 'text', text: userApprovalFeedback }],
    }, 'correction', userApprovalFeedback)
  }
  if (permissionDecision.behavior !== 'allow') {
    await preparation.dispose()
    const outcome = permissionRefusalOutcome(permissionDecision, toolUseID)
    const human = getHumanPermissionRefusal(permissionDecision)
    recordAutoModeOutcome(toolUseID, outcome)
    const requestedCall = assistantMessage.message.content.find(block =>
      block.type === 'tool_use' && block.id === toolUseID)
    const permissionDecisionContext: PermissionDecisionContext = {
      version: 1,
      toolUseId: toolUseID,
      assistantUuid: assistantMessage.uuid,
      toolName: requestedCall?.type === 'tool_use' ? requestedCall.name : tool.name,
      input: structuredClone(processedInput),
      outcome,
      ...(contextualAttempt?.mode === 'experimental' && { contextual: true as const }),
      ...(human?.disposition && human.disposition !== 'stop' && { humanDisposition: human.disposition }),
      ...(human?.feedback && { humanFeedback: human.feedback }),

    }
    logForDebugging(`${tool.name} tool permission denied`)
    const decisionInfo = toolUseContext.toolDecisions?.get(toolUseID)
    endToolBlockedOnUserSpan('reject', decisionInfo?.source || 'unknown')
    endToolSpan()

    logEvent('tengu_tool_use_can_use_tool_rejected', {
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(tool.name),

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
    })
    let errorMessage = permissionDecision.message
    // Only use generic "Execution stopped" message if we don't have a detailed hook message
    if (shouldPreventContinuation && !errorMessage) {
      errorMessage = `Execution stopped by PreToolUse hook${stopReason ? `: ${stopReason}` : ''}`
    }

    // Build top-level content: tool_result (text-only for is_error compatibility) + images alongside
    const messageContent: ContentBlockParam[] = [
      {
        type: 'tool_result',
        content: errorMessage,
        is_error: true,
        tool_use_id: toolUseID,
      },
    ]

    // Add image blocks at top level (not inside tool_result, which rejects non-text with is_error)
    const rejectContentBlocks =
      permissionDecision.behavior === 'ask'
        ? permissionDecision.contentBlocks
        : undefined
    if (rejectContentBlocks?.length) {
      messageContent.push(...rejectContentBlocks)
    }

    // Generate sequential imagePasteIds so each image renders with a distinct label
    let rejectImageIds: number[] | undefined
    if (rejectContentBlocks?.length) {
      const imageCount = count(
        rejectContentBlocks,
        (b: ContentBlockParam) => b.type === 'image',
      )
      if (imageCount > 0) {
        const startId = getNextImagePasteId(toolUseContext.messages)
        rejectImageIds = Array.from(
          { length: imageCount },
          (_, i) => startId + i,
        )
      }
    }

    resultingMessages.push({
      message: createUserMessage({
        content: messageContent,
        imagePasteIds: rejectImageIds,
        toolUseResult: `Error: ${errorMessage}`,
        permissionDecision: permissionDecisionContext,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
      // The stop controls the live dispatch, not the replayed refusal record.
      ...(human?.disposition === 'stop' && { stopScript: true }),
    })

    // Run PermissionDenied hooks for auto mode classifier denials.
    // If a hook returns {retry: true}, tell the model it may retry.
    if (
      feature('TRANSCRIPT_CLASSIFIER') &&
      permissionDecision.decisionReason?.type === 'classifier' &&
      permissionDecision.decisionReason.classifier === 'auto-mode'
    ) {
      let hookSaysRetry = false
      for await (const result of executePermissionDeniedHooks(
        tool.name,
        toolUseID,
        processedInput,
        permissionDecision.decisionReason.reason ?? 'Permission denied',
        toolUseContext,
        permissionMode,
        toolUseContext.abortController.signal,
      )) {
        if (result.retry) hookSaysRetry = true
      }
      if (hookSaysRetry) {
        resultingMessages.push({
          message: createUserMessage({
            content:
              'The PermissionDenied hook indicated this command is now approved. You may retry it if you would like.',
            isMeta: true,
          }),
        })
      }
    }

    return resultingMessages
  }

  // Permission can be asynchronous. A terminal handoff or interruption may
  // cancel the owning query while that decision is pending; re-check before
  // crossing the execution boundary so the tool cannot start afterward.
  if (toolUseContext.abortController.signal.aborted) {
    await preparation.dispose()
    const content = createToolResultStopMessage(toolUseID)
    content.content = withMemoryCorrectionHint(CANCEL_MESSAGE)
    resultingMessages.push({
      message: createUserMessage({
        content: [content],
        toolUseResult: CANCEL_MESSAGE,
        toolResultStatus: 'cancelled',
        sourceToolAssistantUUID: assistantMessage.uuid as UUID,
      }),
    })
    return resultingMessages
  }

  logEvent('tengu_tool_use_can_use_tool_allowed', {
    messageID:
      messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    toolName: sanitizeToolNameForAnalytics(tool.name),

    queryChainId: toolUseContext.queryTracking
      ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    queryDepth: toolUseContext.queryTracking?.depth,
    ...(mcpServerType && {
      mcpServerType:
        mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...(mcpServerBaseUrl && {
      mcpServerBaseUrl:
        mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...(requestId && {
      requestId:
        requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
  })

  // Check the final canonical input after hook and permission processing,
  // immediately before tool execution.
  const cuaDriverIdentity = { tool, clients: toolUseContext.options.mcpClients ?? [] }
  let cuaDriverRefusal = checkCuaDriverToolCall(
    tool.name,
    processedInput,
    toolUseContext.cuaDriverRun,
    cuaDriverIdentity,
  )
  const cuaDriverServer = getCuaDriverMcpServer(tool, cuaDriverIdentity.clients)
  // In-process and explicitly private-socket registrations do not use the
  // shared daemon that run-end cleanup stops.
  const cuaDriverConfig = cuaDriverServer?.config
  if (cuaDriverRefusal === null && cuaDriverConfig &&
    'command' in cuaDriverConfig &&
    (!cuaDriverConfig.type || cuaDriverConfig.type === 'stdio') &&
    !cuaDriverConfig.args.some(arg => arg === '--socket' || arg.startsWith('--socket=') || arg === '--no-daemon-relaunch') &&
    (cuaDriverConfig.env?.CUA_DRIVER_MCP_NO_RELAUNCH ?? process.env.CUA_DRIVER_MCP_NO_RELAUNCH) !== '1' &&
    (!cuaDriverConfig.env?.HOME || cuaDriverConfig.env.HOME === process.env.HOME)) {
    const command = basename(cuaDriverConfig.command) === 'cua-driver'
      ? { file: cuaDriverConfig.command, env: cuaDriverConfig.env }
      : undefined
    if (command) toolUseContext.cuaDriverRun?.markUsed(command)
    try {
      await ensureCuaDriverDaemon(toolUseContext.abortController.signal, command)
    } catch (error) {
      cuaDriverRefusal = error instanceof Error ? error.message : String(error)
    }
    // Startup can await while the operator stops computer use or the query
    // finishes. Check the same guard again before dispatching any GUI action.
    if (toolUseContext.abortController.signal.aborted) {
      await preparation.dispose()
      const content = createToolResultStopMessage(toolUseID)
      content.content = withMemoryCorrectionHint(CANCEL_MESSAGE)
      resultingMessages.push({
        message: createUserMessage({
          content: [content],
          toolUseResult: CANCEL_MESSAGE,
          toolResultStatus: 'cancelled',
          sourceToolAssistantUUID: assistantMessage.uuid as UUID,
        }),
      })
      return resultingMessages
    }
    cuaDriverRefusal = checkCuaDriverToolCall(
      tool.name, processedInput, toolUseContext.cuaDriverRun, cuaDriverIdentity,
    ) ?? cuaDriverRefusal
  }
  if (cuaDriverRefusal !== null) {
    await preparation.dispose()
    const decisionInfo = toolUseContext.toolDecisions?.get(toolUseID)
    endToolBlockedOnUserSpan('reject', decisionInfo?.source || 'unknown')
    endToolSpan()
    resultingMessages.push({
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: cuaDriverRefusal,
            is_error: true,
            tool_use_id: toolUseID,
          },
        ],
        toolUseResult: `Error: ${cuaDriverRefusal}`,
        sourceToolAssistantUUID: assistantMessage.uuid as UUID,
      }),
    })
    return resultingMessages
  }

  // Prepare tool parameters for logging in tool_result event.
  // Gated by OTEL_LOG_TOOL_DETAILS — tool parameters can contain sensitive
  // content (bash commands, MCP server names, etc.) so they're opt-in only.
  const telemetryToolInput =
    tool.name === FILE_PATCH_TOOL_NAME
      ? undefined
      : extractToolInputForTelemetry(processedInput)
  let toolParameters: Record<string, unknown> = {}
  if (isToolDetailsLoggingEnabled()) {
    if (tool.name === BASH_TOOL_NAME && 'command' in processedInput) {
      const bashInput = processedInput as BashToolInput
      const commandParts = bashInput.command.trim().split(/\s+/)
      const bashCommand = commandParts[0] || ''

      toolParameters = {
        bash_command: bashCommand,
        full_command: bashInput.command,
        ...(bashInput.timeout !== undefined && {
          timeout: bashInput.timeout,
        }),
        ...(bashInput.description !== undefined && {
          description: bashInput.description,
        }),
        ...('dangerouslyDisableSandbox' in bashInput && {
          dangerouslyDisableSandbox: bashInput.dangerouslyDisableSandbox,
        }),
      }
    }

    const mcpDetails = extractMcpToolDetails(tool.name)
    if (mcpDetails) {
      toolParameters.mcp_server_name = mcpDetails.serverName
      toolParameters.mcp_tool_name = mcpDetails.mcpToolName
    }
    const skillName = extractSkillName(tool.name, processedInput)
    if (skillName) {
      toolParameters.skill_name = skillName
    }
  }

  const decisionInfo = toolUseContext.toolDecisions?.get(toolUseID)
  endToolBlockedOnUserSpan(
    decisionInfo?.decision || 'unknown',
    decisionInfo?.source || 'unknown',
  )
  startToolExecutionSpan()

  const startTime = Date.now()

  // Permission and pre-tool hooks can await while a sibling accepts transfer.
  if (isHandoffExecutionFenced(toolUseContext)) {
    await preparation.dispose()
    return [{ message: createHandoffSkippedResult(toolUseID, assistantMessage) }]
  }

  try { assertLidWorkAdmission() }
  catch (error) { await preparation.dispose(); throw error }
  callInput = processedInput
  // Everything accumulated so far is pre-call: PreToolUse hook output,
  // hookSpecificOutput.additionalContext, and the PermissionRequest-hook
  // decision attachment. The catch below returns a freshly built error result,
  // so it must re-emit this prefix or the user's hook ran for nothing exactly
  // when the model needs the injected context most. Only the prefix is
  // carried: messages pushed inside the try may already include a tool_result
  // for this toolUseID (addToolResult runs before the PostToolUse hooks, which
  // can throw), and the error path emits its own.
  const preCallMessageCount = resultingMessages.length
  const executionStarted = performance.now()
  let executionEnded = false
  let toolExecutionEvidence: ToolExecutionEvidence | undefined
  let sessionActivityStarted = false
  const approvalBlocks: ContentBlockParam[] = []
  if ('acceptFeedback' in permissionDecision && permissionDecision.acceptFeedback) {
    approvalBlocks.push({ type: 'text', text: permissionDecision.acceptFeedback })
  }
  if ('contentBlocks' in permissionDecision && permissionDecision.contentBlocks) {
    approvalBlocks.push(...permissionDecision.contentBlocks)
  }
  const imageCount = count(approvalBlocks, block => block.type === 'image')
  const startImageId = imageCount ? getNextImagePasteId(toolUseContext.messages) : 0
  const approvalImageIds = imageCount
    ? Array.from({ length: imageCount }, (_, i) => startImageId + i) : undefined
  const recordExecutionEnd = (
    outcome: ModelAttemptOutcome,
    elapsedMs = performance.now() - executionStarted,
  ): void => {
    if (executionEnded) return
    executionEnded = true
    try {
      recordToolExecutionEnd(
        {
          schema_version: 1,
          tool_use_id: toolUseID,
          outcome,
          duration_ms: Math.max(
            0,
            Math.min(
              Number.MAX_SAFE_INTEGER,
              Math.round(elapsedMs),
            ),
          ),
        },
        toolUseContext.agentId,
      )
    } catch {
      // Measurement must never change tool execution or cancellation.
    }
  }
  try {
    recordToolExecutionStart(
      { schema_version: 1, tool_use_id: toolUseID },
      toolUseContext.agentId,
    )
  } catch {
    // Measurement must never change tool execution or cancellation.
  }
  try {
    const executionContext = {
      ...toolUseContext,
      ...((!tool.isMcp && (tool.name === AGENT_TOOL_NAME || tool.name === 'ResumeAgent')) ? { onCodeModeAudit: undefined, getCodeModeDispatchFence: undefined, publishCodeModeActivity: undefined } : {}),
      toolUseId: toolUseID,
      userModified: permissionDecision.userModified ?? false,
      finalInputApprovedByUser,
    }
    const skillHost = !tool.isMcp && !tool.mcpInfo && tool.name === 'Skill' ? toolUseContext.codeModeHost : undefined
    const skillHooks = skillHost ? deferSkillCommandHooks(executionContext) : undefined
    executionContextForCleanup = executionContext
    if (trustedSedEdit) {
      attachTrustedSedEditToExecution(
        executionContext,
        tool.name,
        toolUseID,
        trustedSedEdit,
      )
    }
    // Script checks its guest calls in its own final-input callback. A native
    // Write can be the first access to this directory, even for an absent file.
    const writeTarget = tool.name === FILE_WRITE_TOOL_NAME && !tool.isMcp && !tool.mcpInfo && !assistantMessage.codeMode
      ? getPreparedFileMutation(executionContext, tool.name, callInput)
      : undefined
    if (toolUseContext.onToolFinalInput || (writeTarget && !writeTarget.pathnameLimited)) {
      const permissionPolicyIsCurrent = captureCodeModePermissionPolicy(toolUseContext)
      if (toolUseContext.onToolFinalInput) {
        await toolUseContext.onToolFinalInput(toolUseID, tool.name, callInput, executionContext)
      }
      if (writeTarget && !writeTarget.pathnameLimited) {
        const instructions: Attachment[] = []
        const appState = executionContext.getAppState()
        const targets = new Set([writeTarget.originalPath, writeTarget.canonicalPath, writeTarget.actualPath])
        for (const path of targets) {
          if (path) instructions.push(...await getNestedMemoryAttachmentsForFile(path, executionContext, appState))
        }
        for (const attachment of instructions) {
          const message = createAttachmentMessage(attachment)
          resultingMessages.push({ message: toolUseContext.codeModeHost?.canonicalMemoryMessage(message) ?? message })
        }
      }
      // A preflight can await while the user stops work or workspace ownership changes.
      if (toolUseContext.abortController.signal.aborted) throw new AbortError(CANCEL_MESSAGE)
      if (isHandoffExecutionFenced(toolUseContext)) {
        recordExecutionEnd('cancelled')
        endToolExecutionSpan({ success: false, error: 'Workspace ownership changed during tool preflight' })
        endToolSpan()
        return [...resultingMessages, { message: createHandoffSkippedResult(toolUseID, assistantMessage) }]
      }
      const fence = toolUseContext.getCodeModeDispatchFence?.()
      if (fence) throw new Error(fence)
      assertLidWorkAdmission()
      if (!permissionPolicyIsCurrent()) {
        throw new Error('Tool permissions changed during preparation. Review the current permissions and try again.')
      }
    }
    if (authoringWorkspaceChanged(toolUseContext, tool)) {
      recordExecutionEnd('cancelled')
      endToolExecutionSpan({ success: false, error: 'Workspace ownership changed before execution' })
      endToolSpan()
      return [...resultingMessages, { message: checkoutChangedResult(toolUseID, assistantMessage) }]
    }
    const workspaceReset = !tool.isMcp && ['JumpToProject', 'EnterWorktree', 'ExitWorktree'].includes(tool.name)
      ? toolUseContext.codeModeHost?.prepareWorkspaceChange() : undefined
    if (workspaceReset === 'stopping') throw new Error('Background scripts are stopping and their results must arrive before changing projects. Script variables were reset. End this turn and wait for those results before retrying.')
    if (scriptPolicyIsCurrent) bindCodeModeWrapperApproval(executionContext, callInput,
      () => scriptPolicyIsCurrent() && (contextualAttempt?.mode !== 'experimental' ||
        contextualAttempt.isCurrent(callInput, executionContext)))
    toolUseContext.onToolExecutionStart?.()
    startSessionActivity('tool_exec')
    sessionActivityStarted = true
    if (!toolUseContext.agentId) recordToolActivity(toolUseID, 'executing')
    if (!assistantMessage.isVirtual && !assistantMessage.codeMode) {
      toolExecutionEvidence = captureToolExecutionEvidence(
        toolUseID, parsedInput.data, callInput, userApprovalFeedback,
      )
    }
    if (contextualAttempt?.mode === 'experimental' && !contextualAttempt.release(callInput, executionContext)) {
      throw new Error('The approval no longer matches the current action, assignment or permissions.')
    }
    if (contextualAttempt?.mode === 'experimental' && tool.name === BASH_TOOL_NAME && !isMcpTool(tool)) {
      bindAutoReadExecution(permissionDecision, callInput as BashToolInput, executionContext, contextualAttempt)
      toolExecutionEvidence = {
        ...toolExecutionEvidence, toolUseId: toolUseID,
        bashDispatch: { sandboxOverrideRequested: callInput.dangerouslyDisableSandbox === true },
      }
    }
    slot?.beginExecution(Boolean(assistantMessage.codeMode && toolUseContext.isCodeModeConcurrentRead?.() &&
      canOverlapCodeModeRead(executionContext, tool.name, callInput)))
    const rawResult = await tool.call(
      callInput,
      executionContext,
      canUseTool,
      assistantMessage,
      progress => {
        onToolProgress({
          toolUseID: progress.toolUseID,
          data: progress.data,
        })
      },
    )
    let result = workspaceReset === 'reset' ? {
      ...rawResult,
      newMessages: [...(rawResult.newMessages ?? []), createUserMessage({ content: '[Code Mode] Script variables and functions were reset for the workspace transition. No earlier script was replayed.', isMeta: true })],
    } : rawResult
    if (!tool.isMcp && (tool.name === AGENT_TOOL_NAME || tool.name === 'ResumeAgent') &&
        result.data && typeof result.data === 'object' && 'agentId' in result.data &&
        typeof result.data.agentId === 'string' && 'status' in result.data &&
        (result.data.status === 'completed' || result.data.status === 'completed_with_error')) {
      const agentId = result.data.agentId
      const outcomes = Object.values(toolUseContext.getAppState().tasks).filter((task): task is CodeModeTaskState => {
        if (!task || typeof task !== 'object' || !('type' in task) || task.type !== 'code_mode' || !('owner' in task)) return false
        const owner = task.owner
        const current = ('startTime' in task && typeof task.startTime === 'number' && task.startTime >= startTime) ||
          ('endTime' in task && typeof task.endTime === 'number' && task.endTime >= startTime)
        return current && !!owner && typeof owner === 'object' && 'agentId' in owner && owner.agentId === agentId
      })
      if (outcomes.length) result = {
        ...result, newMessages: [...(result.newMessages ?? []), createUserMessage({
          content: `Worker-owned script outcomes: ${outcomes.slice(0, 32).map(task => `${task.id}: ${task.status}, delivery ${task.delivery}`).join('; ')}.${outcomes.length > 32 ? ' Additional outcomes are available through task results.' : ''} Use TaskOutput for selected script output. Worker completion does not mean cancelled scripts completed their work.`,
          isMeta: true,
        })],
      }
    }
    const executionDurationMs = performance.now() - executionStarted
    const durationMs = Date.now() - startTime
    addToToolDuration(durationMs)

    // Log tool content/output as span event if enabled
    if (result.data && typeof result.data === 'object') {
      const contentAttributes: Record<string, string | number | boolean> = {}

      // Read tool: capture file_path and content
      if (tool.name === FILE_READ_TOOL_NAME && 'content' in result.data) {
        if ('file_path' in processedInput) {
          contentAttributes.file_path = String(processedInput.file_path)
        }
        contentAttributes.content = String(result.data.content)
      }

      // Edit/Write tools: capture file_path and diff
      if (
        (tool.name === FILE_EDIT_TOOL_NAME ||
          tool.name === FILE_WRITE_TOOL_NAME) &&
        'file_path' in processedInput
      ) {
        contentAttributes.file_path = String(processedInput.file_path)

        // For Edit, capture the actual changes made
        if (tool.name === FILE_EDIT_TOOL_NAME && 'diff' in result.data) {
          contentAttributes.diff = String(result.data.diff)
        }
        // For Write, capture the written content
        if (tool.name === FILE_WRITE_TOOL_NAME && 'content' in processedInput) {
          contentAttributes.content = String(processedInput.content)
        }
      }

      // Bash tool: capture command
      if (tool.name === BASH_TOOL_NAME && 'command' in processedInput) {
        const bashInput = processedInput as BashToolInput
        contentAttributes.bash_command = bashInput.command
        // Also capture output if available
        if ('output' in result.data) {
          contentAttributes.output = String(result.data.output)
        }
      }

      if (Object.keys(contentAttributes).length > 0) {
        addToolContentEvent('tool.output', contentAttributes)
      }
    }

    // Capture structured output from tool result if present
    if (typeof result === 'object' && 'structured_output' in result) {
      // Store the structured output in an attachment message
      resultingMessages.push({
        message: createAttachmentMessage({
          type: 'structured_output',
          data: result.structured_output,
        }),
      })
    }

    endToolExecutionSpan({ success: true })
    // Pass tool result for new_context logging
    const toolResultStr =
      result.data && typeof result.data === 'object'
        ? jsonStringify(result.data)
        : String(result.data ?? '')
    endToolSpan(toolResultStr)

    // Map the tool result to API format once and cache it. This block is reused
    // by addToolResult (skipping the remap) and measured here for analytics.
    const mappedToolResultBlock = result.modelResultContent
      ? {
          type: 'tool_result' as const,
          tool_use_id: toolUseID,
          content: result.modelResultContent,
        }
      : tool.mapToolResultToToolResultBlockParam(
          result.data,
          toolUseID,
        )
    recordExecutionEnd(
      classifyReturnedToolExecution(mappedToolResultBlock),
      executionDurationMs,
    )
    const mappedContent = mappedToolResultBlock.content
    const toolResultSizeBytes = !mappedContent
      ? 0
      : typeof mappedContent === 'string'
        ? mappedContent.length
        : jsonStringify(mappedContent).length

    // Extract file extension for file-related tools
    let fileExtension: ReturnType<typeof getFileExtensionForAnalytics>
    if (processedInput && typeof processedInput === 'object') {
      if (
        (tool.name === FILE_READ_TOOL_NAME ||
          tool.name === FILE_EDIT_TOOL_NAME ||
          tool.name === FILE_WRITE_TOOL_NAME) &&
        'file_path' in processedInput
      ) {
        fileExtension = getFileExtensionForAnalytics(
          String(processedInput.file_path),
        )
      } else if (
        tool.name === NOTEBOOK_EDIT_TOOL_NAME &&
        'notebook_path' in processedInput
      ) {
        fileExtension = getFileExtensionForAnalytics(
          String(processedInput.notebook_path),
        )
      } else if (tool.name === BASH_TOOL_NAME && 'command' in processedInput) {
        const bashInput = processedInput as BashToolInput
        fileExtension = getFileExtensionsFromBashCommand(
          bashInput.command,
          trustedSedEdit?.filePath,
        )
      }
    }

    logEvent('tengu_tool_use_success', {
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(tool.name),
      isMcp: tool.isMcp ?? false,
      durationMs,
      preToolHookDurationMs,
      toolResultSizeBytes,
      ...(fileExtension !== undefined && { fileExtension }),

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
    })

    // Enrich tool parameters with git commit ID from successful git commit output
    if (
      isToolDetailsLoggingEnabled() &&
      (tool.name === BASH_TOOL_NAME || tool.name === POWERSHELL_TOOL_NAME) &&
      'command' in processedInput &&
      typeof processedInput.command === 'string' &&
      processedInput.command.match(/\bgit\s+commit\b/) &&
      result.data &&
      typeof result.data === 'object' &&
      'stdout' in result.data
    ) {
      const gitCommitId = parseGitCommitId(String(result.data.stdout))
      if (gitCommitId) {
        toolParameters.git_commit_id = gitCommitId
      }
    }

    // Log tool result event for OTLP with tool parameters and decision context
    const mcpServerScope = isMcpTool(tool)
      ? getMcpServerScopeFromToolName(tool.name)
      : null

    void logOTelEvent('tool_result', {
      tool_name: sanitizeToolNameForAnalytics(tool.name),
      success: 'true',
      duration_ms: String(durationMs),
      ...(Object.keys(toolParameters).length > 0 && {
        tool_parameters: jsonStringify(toolParameters),
      }),
      ...(telemetryToolInput && { tool_input: telemetryToolInput }),
      tool_result_size_bytes: String(toolResultSizeBytes),
      ...(decisionInfo && {
        decision_source: decisionInfo.source,
        decision_type: decisionInfo.decision,
      }),
      ...(mcpServerScope && { mcp_server_scope: mcpServerScope }),
    })

    // Run PostToolUse hooks
    let toolOutput = result.data
    const scriptShell = tool.name === BASH_TOOL_NAME && toolUseContext.codeModeUntrimmedBashOutput && !isMcpTool(tool)
    let scriptShellMessage: UserMessage | undefined
    let scriptShellWithheld = false
    const hookResults = []
    const toolContextModifier = skillHooks?.length ? (context: ToolUseContext) => {
      for (const register of skillHooks) register(context)
      return result.contextModifier?.(context) ?? context
    } : result.contextModifier
    const deferNativeSkill = skillHost && !assistantMessage.codeMode
    let mcpMeta = result.mcpMeta

    async function addToolResult(
      toolUseResult: unknown,
      preMappedBlock?: ToolResultBlockParam,
    ) {
      // Result storage is keyed by the provider tool ID. Only a completed
      // response owns a persisted result for a call that began early.
      if (toolUseContext.waitForToolStream) await toolUseContext.waitForToolStream()
      recordAutoModeOutcome(toolUseID, 'ok')
      // Use the pre-mapped block when available (non-MCP tools where hooks
      // don't modify the output), otherwise map from scratch.
      const scriptReceipt = !tool.isMcp && !tool.mcpInfo
        ? scriptReceiptForTool(tool.name, toolUseID, toolUseResult) : undefined
      let toolResultBlock: ToolResultBlockParam
      if (!preMappedBlock) {
        toolResultBlock = await processToolResultBlock(tool, toolUseResult, toolUseID)
      } else if (scriptReceipt && tool.name === REPL_TOOL_NAME) {
        // The host already persisted its selection independently of this receipt.
        toolResultBlock = preMappedBlock
      } else if (scriptReceipt && typeof preMappedBlock.content === 'string' &&
                 preMappedBlock.content.endsWith(`\n\n${scriptReceipt.text}`)) {
        const body = preMappedBlock.content.slice(0, -(scriptReceipt.text.length + 2))
        const content = await deliverCodeModeOutput(
          body, scriptReceipt.text, toolUseID, getPersistenceThreshold(tool.name, tool.maxResultSizeChars),
        )
        toolResultBlock = { ...preMappedBlock, content }
      } else {
        toolResultBlock = await processPreMappedToolResultBlock(
          preMappedBlock, tool.name, tool.name === BASH_TOOL_NAME && toolUseContext.codeModeUntrimmedBashOutput
            ? Infinity : tool.maxResultSizeChars,
        )
      }

      const pairedMessage = createUserMessage({
        content: [toolResultBlock, ...approvalBlocks],
        imagePasteIds: approvalImageIds,
        toolUseResult:
          toolUseContext.agentId && !toolUseContext.preserveToolUseResults
            ? undefined
            : toolUseResult,
        mcpMeta: toolUseContext.agentId
          ? (toolUseContext.getCodeModeDispatchFence && mcpMeta?.structuredContent ? { structuredContent: mcpMeta.structuredContent } : undefined)
          : mcpMeta,
        sourceToolAssistantUUID: assistantMessage.uuid as UUID,
        toolExecutionEvidence,
      })
      if (scriptReceipt) pairedMessage.codeModeReceipt = scriptReceipt
      if (scriptShell) scriptShellMessage = pairedMessage
      resultingMessages.push({
        message: pairedMessage,
        contextModifier: toolContextModifier && !deferNativeSkill
          ? {
              toolUseID: toolUseID,
              modifyContext: toolContextModifier,
            }
          : undefined,
      })
    }

    // TOOD(hackyon): refactor so we don't have different experiences for MCP tools
    if (!isMcpTool(tool)) {
      await addToolResult(toolOutput, mappedToolResultBlock)
    }

    const postToolHookInfos: StopHookInfo[] = []
    const postToolHookStart = Date.now()
    // The REPL host runs the hook on the final cell outcome, even for detached cells.
    for await (const hookResult of (tool.name === REPL_TOOL_NAME || isHandoffExecutionFenced(toolUseContext) ? [] : runPostToolUseHooks(
      toolUseContext,
      tool,
      toolUseID,
      assistantMessage.message.id,
      processedInput,
      codeModeReadHookOutput(toolOutput),
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
    ))) {
      if (scriptShell && !('updatedMCPToolOutput' in hookResult) && withholdsScriptChildOutput(hookResult.message)) {
        scriptShellWithheld = true
      }
      if ('updatedMCPToolOutput' in hookResult) {
        if (isMcpTool(tool)) {
          toolOutput = hookResult.updatedMCPToolOutput
          // Metadata from the original response is no longer evidence of the
          // effective post-hook result. Never expose stale structured data.
          mcpMeta = mcpMeta?._meta ? { _meta: mcpMeta._meta } : undefined
        }
      } else if (isMcpTool(tool)) {
        hookResults.push(hookResult)
        if (hookResult.message.type === 'attachment') {
          const att = hookResult.message.attachment
          if (
            'command' in att &&
            att.command !== undefined &&
            'durationMs' in att &&
            att.durationMs !== undefined
          ) {
            postToolHookInfos.push({
              command: att.command,
              durationMs: att.durationMs,
            })
          }
        }
      } else {
        resultingMessages.push(hookResult)
        if (hookResult.message.type === 'attachment') {
          const att = hookResult.message.attachment
          if (
            'command' in att &&
            att.command !== undefined &&
            'durationMs' in att &&
            att.durationMs !== undefined
          ) {
            postToolHookInfos.push({
              command: att.command,
              durationMs: att.durationMs,
            })
          }
        }
      }
    }
    if (scriptShellMessage) {
      if (scriptShellWithheld) publishScriptShellOutcome(undefined, scriptShellMessage, true)
      else if (toolOutput && typeof toolOutput === 'object' && !toolUseContext.abortController.signal.aborted) {
        publishScriptShellOutcome(toolOutput, toolOutput, false)
      }
    }
    const postToolHookDurationMs = Date.now() - postToolHookStart
    if (postToolHookDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS) {
      logForDebugging(
        `Slow PostToolUse hooks: ${postToolHookDurationMs}ms for ${tool.name} (${postToolHookInfos.length} hooks)`,
        { level: 'info' },
      )
    }

    if (isMcpTool(tool)) {
      await addToolResult(toolOutput)
    }

    // Show PostToolUse hook timing inline below tool result when > 500ms.
    // Use wall-clock time (not sum of individual durations) since hooks run in parallel.
    if (process.env.USER_TYPE === 'ant' && postToolHookInfos.length > 0) {
      if (postToolHookDurationMs > HOOK_TIMING_DISPLAY_THRESHOLD_MS) {
        resultingMessages.push({
          message: createStopHookSummaryMessage(
            postToolHookInfos.length,
            postToolHookInfos,
            [],
            false,
            undefined,
            false,
            'suggestion',
            undefined,
            'PostToolUse',
            postToolHookDurationMs,
          ),
        })
      }
    }

    // If the tool provided new messages, add them to the list to return.
    if (result.newMessages && result.newMessages.length > 0) {
      for (const message of result.newMessages) {
        // Supplemental tool output uses the user role too (for example PDF
        // page images). Keep its ownership across persistence and resume.
        resultingMessages.push({ message: message.type === 'user'
          ? { ...message, sourceToolAssistantUUID: assistantMessage.uuid }
          : message })
      }
    }
    // Yield the remaining hook results after the other messages are sent
    for (const hookResult of hookResults) {
      resultingMessages.push(hookResult)
    }
    // Script children publish their supplemental context through their dispatcher.
    if (toolUseContext.codeModeHost && !assistantMessage.codeMode) {
      const carriesSupplementalContext = !tool.isMcp && !tool.mcpInfo &&
        (['Skill', AGENT_TOOL_NAME, 'ResumeAgent', REPL_TOOL_NAME].includes(tool.name) || workspaceReset === 'reset')
      const supplemental = new Set(carriesSupplementalContext ? result.newMessages?.map(message => message.uuid) : [])
      const contextMessages = resultingMessages.flatMap(update => {
        const message = update.message
        if (supplemental.has(message.uuid)) return [message]
        if (message.type !== 'attachment') return []
        const attachment = message.attachment as Attachment
        return ['hook_stopped_continuation', 'hook_additional_context', 'nested_memory'].includes(attachment.type) ? [message] : []
      })
      toolUseContext.codeModeHost.commitModelContext(contextMessages, deferNativeSkill ? toolContextModifier : undefined)
    }
    return resultingMessages
  } catch (error) {
    recordExecutionEnd(
      error instanceof AbortError || toolUseContext.abortController.signal.aborted
        ? 'cancelled'
        : 'failed',
    )
    recordAutoModeOutcome(
      toolUseID,
      error instanceof AbortError ? 'interrupted' : 'error',
    )
    const durationMs = Date.now() - startTime
    addToToolDuration(durationMs)

    endToolExecutionSpan({
      success: false,
      error:
        error instanceof FilePatchError
          ? classifyToolError(error)
          : errorMessage(error),
    })
    endToolSpan()

    // Handle MCP auth errors by updating the client status to 'needs-auth'
    // This updates the /mcp display to show the server needs re-authorization
    if (error instanceof McpAuthError) {
      toolUseContext.setAppState(prevState => {
        const serverName = error.serverName
        const existingClientIndex = prevState.mcp.clients.findIndex(
          c => c.name === serverName,
        )
        if (existingClientIndex === -1) {
          return prevState
        }
        const existingClient = prevState.mcp.clients[existingClientIndex]
        // Only update if client was connected (don't overwrite other states)
        if (!existingClient || existingClient.type !== 'connected') {
          return prevState
        }
        const updatedClients = [...prevState.mcp.clients]
        updatedClients[existingClientIndex] = {
          name: serverName,
          type: 'needs-auth' as const,
          config: existingClient.config,
        }
        return {
          ...prevState,
          mcp: {
            ...prevState.mcp,
            clients: updatedClients,
          },
        }
      })
    }

    if (!(error instanceof AbortError)) {
      const errorMsg = errorMessage(error)
      logForDebugging(
        `${tool.name} tool error (${durationMs}ms): ${errorMsg.slice(0, 200)}`,
      )
      if (!(error instanceof ShellError)) {
        logError(error)
      }
      logEvent('tengu_tool_use_error', {
        messageID:
          messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        toolName: sanitizeToolNameForAnalytics(tool.name),
        error: classifyToolError(
          error,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isMcp: tool.isMcp ?? false,

        queryChainId: toolUseContext.queryTracking
          ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        queryDepth: toolUseContext.queryTracking?.depth,
        ...(mcpServerType && {
          mcpServerType:
            mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(mcpServerBaseUrl && {
          mcpServerBaseUrl:
            mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(requestId && {
          requestId:
            requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...mcpToolDetailsForAnalytics(
          tool.name,
          mcpServerType,
          mcpServerBaseUrl,
        ),
      })
      // Log tool result error event for OTLP with tool parameters and decision context
      const mcpServerScope = isMcpTool(tool)
        ? getMcpServerScopeFromToolName(tool.name)
        : null

      void logOTelEvent('tool_result', {
        tool_name: sanitizeToolNameForAnalytics(tool.name),
        use_id: toolUseID,
        success: 'false',
        duration_ms: String(durationMs),
        error:
          error instanceof FilePatchError
            ? classifyToolError(error)
            : errorMessage(error),
        ...(Object.keys(toolParameters).length > 0 && {
          tool_parameters: jsonStringify(toolParameters),
        }),
        ...(telemetryToolInput && { tool_input: telemetryToolInput }),
        ...(decisionInfo && {
          decision_source: decisionInfo.source,
          decision_type: decisionInfo.decision,
        }),
        ...(mcpServerScope && { mcp_server_scope: mcpServerScope }),
      })
    }
    const content = formatError(error)
    const errorResult = buildToolErrorResult(error, content)

    // Determine if this was a user interrupt
    const isInterrupt = error instanceof AbortError

    // Run PostToolUseFailure hooks
    const hookMessages: MessageUpdateLazy<
      AttachmentMessage | ProgressMessage<HookProgress>
    >[] = []
    for await (const hookResult of runPostToolUseFailureHooks(
      toolUseContext,
      tool,
      toolUseID,
      messageId,
      processedInput,
      content,
      isInterrupt,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
    )) {
      hookMessages.push(hookResult)
    }

    // Pre-call hook messages first, then the error tool_result, then the
    // PostToolUseFailure output — the same relative order the success path
    // produces. Aborts are included too: the hook already ran, its context is
    // real, and the existing code already returns PostToolUseFailure messages
    // on an interrupt.
    const pairedErrorMessage = createUserMessage({
      content: [
        {
          type: 'tool_result',
          content: errorResult.modelContent,
          is_error: true,
          tool_use_id: toolUseID,
        },
        ...approvalBlocks,
      ],
      imagePasteIds: approvalImageIds,
      toolUseResult: errorResult.persistedResult,
      mcpMeta: toolUseContext.agentId
        ? undefined
        : error instanceof
            McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
          ? error.mcpMeta
          : undefined,
      sourceToolAssistantUUID: assistantMessage.uuid,
      toolExecutionEvidence,
    })
    if (tool.name === BASH_TOOL_NAME && toolUseContext.codeModeUntrimmedBashOutput && !isMcpTool(tool)) {
      publishScriptShellOutcome(
        error instanceof ShellError && !toolUseContext.abortController.signal.aborted ? error : undefined,
        pairedErrorMessage,
        hookMessages.some(update => withholdsScriptChildOutput(update.message)),
      )
    }
    return [
      ...resultingMessages.slice(0, preCallMessageCount),
      { message: pairedErrorMessage },
      ...hookMessages,
    ]
  } finally {
    if (sessionActivityStarted) stopSessionActivity('tool_exec')
    // Clean up decision info after logging
    if (decisionInfo) {
      toolUseContext.toolDecisions?.delete(toolUseID)
    }
  }
  } finally {
    try {
      contextualAttempt?.finishWithoutRelease()
      await preparation.dispose()
    } finally {
      clearUserApprovalReceipts(toolUseID)
      clearTrustedSedEditApprovals(toolUseID)
      if (executionContextForCleanup) {
        clearTrustedSedEditExecutionCapability(executionContextForCleanup)
      }
    }
  }
}
