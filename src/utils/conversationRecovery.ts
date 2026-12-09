import type { Attachment } from './attachments.js'
import {
  bindArchivedSkillAttachment,
  rememberCompletedSkillGoals,
  shouldRestoreSkill,
} from './skillRestoration.js'
import { assertSessionNotMoving } from './sessionRelocationState.js'
import { PROJECT_JUMP_ACCEPTED_MESSAGE } from '../app-runtime/handoff.js'
import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { basename, relative } from 'path'
import { getCwd } from 'src/utils/cwd.js'
import { addInvokedSkill, isSessionPersistenceDisabled } from '../bootstrap/state.js'
import { asSessionId } from '../types/ids.js'
import type {
  AttributionSnapshotMessage,
  ContextCollapseCommitEntry,
  ContextCollapseSnapshotEntry,
  LogOption,
  PersistedWorktreeSession,
  SerializedMessage,
} from '../types/logs.js'
import type {
  Message,
  NormalizedMessage,
  NormalizedUserMessage,
  UserMessage,
} from '../types/message.js'
import { PERMISSION_MODES } from '../types/permissions.js'
import {
  COMMAND_ARGS_TAG,
  COMMAND_MESSAGE_TAG,
  COMMAND_NAME_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
} from '../constants/xml.js'
import { restoreSkillListingState } from './attachments.js'
import {
  getWorkspaceResumeAttachmentView,
  markWorkspaceResumeAttachments,
} from './workspaceResumeAttachments.js'
import {
  copyFileHistoryForResume,
  type FileHistorySnapshot,
} from './fileHistory.js'
import { logError } from './log.js'
import {
  createAssistantMessage,
  createUserMessage,
  filterOrphanedThinkingOnlyMessages,
  filterUnresolvedToolUses,
  filterWhitespaceOnlyAssistantMessages,
  getMessagesAfterCompactBoundary,
  isToolUseResultMessage,
  NO_RESPONSE_REQUESTED,
  normalizeMessages,
} from './messages.js'
import {
  consumeInterruptedTurnRecord,
  formatInterruptedTurnContinuation,
  matchInterruptedTurnRecord,
  readInterruptedTurnRecord,
  takeInterruptedTurnRecord,
  type InterruptedTurnMatch,
  type InterruptedTurnRecordV1,
} from './interruptedTurn.js'
import { copyPlanForResume } from './plans.js'
import { processSessionStartHooks } from './sessionStart.js'
import { verifyBorrowedWorktree } from './borrowedWorktree.js'
import { runWithCwdOverride } from './cwd.js'
import { getSessionAccountRouteBlock } from '../services/api/sessionAccountRouting.js'
import {
  checkResumeConsistency,
  getLastSessionLog,
  getSessionIdFromLog,
  isLiteLog,
  loadFullLog,
  loadMessageLogs,
  loadTranscriptFromFile,
  loadTranscriptFile,
  removeExtraFields,
  selectActiveConversation,
  getTranscriptPathForSession,
  prepareOwnedTranscriptForResume,
} from './sessionStorage.js'
import { activateTranscriptLease } from './transcriptLease.js'
import { readTailRecoveryState, type TailRecoveryState } from './transcriptTailRecovery.js'
import { openPrivateTranscript, scanTranscriptDescriptor } from './transcriptAppendGuard.js'
import { closeSync, constants as fsConstants } from 'node:fs'
import type { ContentReplacementRecord } from './toolResultStorage.js'
import type { ThreadGoal } from './threadGoal.js'

// Dead code elimination: ant-only tool names are conditionally required so
// their strings don't leak into external builds. Static imports always bundle.
/* eslint-disable @typescript-eslint/no-require-imports */
const BRIEF_TOOL_NAME: string | null =
  feature('KAIROS') || feature('KAIROS_BRIEF')
    ? (
        require('../tools/BriefTool/prompt.js') as typeof import('../tools/BriefTool/prompt.js')
      ).BRIEF_TOOL_NAME
    : null
const LEGACY_BRIEF_TOOL_NAME: string | null =
  feature('KAIROS') || feature('KAIROS_BRIEF')
    ? (
        require('../tools/BriefTool/prompt.js') as typeof import('../tools/BriefTool/prompt.js')
      ).LEGACY_BRIEF_TOOL_NAME
    : null
const SEND_USER_FILE_TOOL_NAME: string | null = feature('KAIROS')
  ? (
      require('../tools/SendUserFileTool/prompt.js') as typeof import('../tools/SendUserFileTool/prompt.js')
    ).SEND_USER_FILE_TOOL_NAME
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

let selectableUserMessagePredicate:
  | typeof import('../components/MessageSelector.js').selectableUserMessagesFilter
  | undefined

function getSelectableUserMessagePredicate(): typeof import('../components/MessageSelector.js').selectableUserMessagesFilter {
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  return (selectableUserMessagePredicate ??=
    require('../components/MessageSelector.js').selectableUserMessagesFilter)
}

export type SelectableUserMessageTarget = {
  message: UserMessage
  index: number
}

export function isSelectableUserMessage(
  message: Message,
): message is UserMessage {
  return getSelectableUserMessagePredicate()(message)
}

export function resolveSelectableUserMessageByProducerPrefix(
  messages: readonly Message[],
  targetUuid: string,
): SelectableUserMessageTarget {
  if (targetUuid.length < 24) {
    throw new Error('Message target is invalid')
  }
  const prefix = targetUuid.slice(0, 24)
  const matches: SelectableUserMessageTarget[] = []
  const rawUuids = new Set<string>()
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (!isSelectableUserMessage(message) || !message.uuid.startsWith(prefix))
      continue
    matches.push({ message, index })
    rawUuids.add(message.uuid)
  }

  if (matches.length === 0) {
    throw new Error('Selectable user message not found')
  }
  if (rawUuids.size > 1) {
    throw new Error('Message target is ambiguous')
  }
  return matches.at(-1)!
}

/**
 * Transforms legacy attachment types to current types for backward compatibility
 */
function migrateLegacyAttachmentTypes(message: Message): Message {
  if (message.type !== 'attachment') {
    return message
  }

  const attachment = message.attachment as {
    type: string
    [key: string]: unknown
  } // Handle legacy types not in current type system

  // Transform legacy attachment types
  if (attachment.type === 'new_file') {
    return {
      ...message,
      attachment: {
        ...attachment,
        type: 'file',
        displayPath: relative(getCwd(), attachment.filename as string),
      },
    } as SerializedMessage // Cast entire message since we know the structure is correct
  }

  if (attachment.type === 'new_directory') {
    return {
      ...message,
      attachment: {
        ...attachment,
        type: 'directory',
        displayPath: relative(getCwd(), attachment.path as string),
      },
    } as SerializedMessage // Cast entire message since we know the structure is correct
  }

  // Backfill displayPath only for variants whose current schema carries it.
  // Modern edit/open notices intentionally store only a filename.
  const hasDisplayPathContract =
    attachment.type === 'file' ||
    attachment.type === 'compact_file_reference' ||
    attachment.type === 'pdf_reference' ||
    attachment.type === 'already_read_file' ||
    attachment.type === 'directory' ||
    attachment.type === 'selected_lines_in_ide' ||
    attachment.type === 'nested_memory' ||
    attachment.type === 'dynamic_skill'
  if (hasDisplayPathContract && !('displayPath' in attachment)) {
    const path =
      'filename' in attachment
        ? (attachment.filename as string)
        : 'path' in attachment
          ? (attachment.path as string)
          : 'skillDir' in attachment
            ? (attachment.skillDir as string)
            : undefined
    if (path) {
      return {
        ...message,
        attachment: {
          ...attachment,
          displayPath: relative(getCwd(), path),
        },
      } as Message
    }
  }

  return message
}

export type TeleportRemoteResponse = {
  log: Message[]
  branch?: string
}

export type TurnInterruptionState =
  | { kind: 'none' }
  | { kind: 'interrupted_prompt'; message: NormalizedUserMessage }

export type DeserializeResult = {
  messages: Message[]
  turnInterruptionState: TurnInterruptionState
  /**
   * Outcome of the durable interrupted-turn record, when one existed. `null`
   * when no record was supplied; a `discard` result means a record existed and
   * was deliberately not applied.
   */
  interruptedTurn: InterruptedTurnMatch | null
}

/**
 * Deserializes messages from a log file into the format expected by the REPL.
 * Filters unresolved tool uses, orphaned thinking messages, and appends a
 * synthetic assistant sentinel when the last message is from the user.
 * @internal Exported for testing - use loadConversationForResume instead
 */
export function deserializeMessages(serializedMessages: Message[]): Message[] {
  return deserializeMessagesWithInterruptDetection(serializedMessages).messages
}

/**
 * Like deserializeMessages, but also detects whether the session was
 * interrupted mid-turn. Used by the SDK resume path to auto-continue
 * interrupted turns after a gateway-triggered restart.
 * @internal Exported for testing
 */
export function deserializeMessagesWithInterruptDetection(
  serializedMessages: Message[],
  interruptedTurnRecord?: InterruptedTurnRecordV1 | null,
): DeserializeResult {
  try {
    // Leaf matching runs against the messages exactly as loaded, before any
    // filter removes the unresolved tool_use trajectory the record describes.
    const interruptedTurn = matchInterruptedTurnRecord(
      interruptedTurnRecord,
      serializedMessages,
    )
    const appliedRecord =
      interruptedTurn?.status === 'apply' ? interruptedTurn.record : null

    // Transform legacy attachment types before processing
    const migratedMessages = serializedMessages.map(
      migrateLegacyAttachmentTypes,
    )

    // Strip invalid permissionMode values from deserialized user messages.
    // The field is unvalidated JSON from disk and may contain modes from a different build.
    const validModes = new Set<string>(PERMISSION_MODES)
    for (const msg of migratedMessages) {
      if (
        msg.type === 'user' &&
        msg.permissionMode !== undefined &&
        !validModes.has(msg.permissionMode)
      ) {
        msg.permissionMode = undefined
      }
    }

    // Filter out unresolved tool uses and any synthetic messages that follow them
    const filteredToolUses = filterUnresolvedToolUses(
      migratedMessages,
      { preserveCodeModeAudit: true },
    ) as NormalizedMessage[]

    // Filter out orphaned thinking-only assistant messages that can cause API errors
    // during resume. These occur when streaming yields separate messages per content
    // block and interleaved user messages prevent proper merging by message.id.
    const filteredThinking = filterOrphanedThinkingOnlyMessages(
      filteredToolUses,
    ) as NormalizedMessage[]

    // Filter out assistant messages with only whitespace text content.
    // This can happen when model outputs "\n\n" before thinking, user cancels mid-stream.
    const filteredMessages = filterWhitespaceOnlyAssistantMessages(
      filteredThinking,
      { preserveUserIdentities: true },
    ) as NormalizedMessage[]

    const internalState = detectTurnInterruption(filteredMessages)

    // Transform mid-turn interruptions into interrupted_prompt by appending
    // a synthetic continuation message. This unifies both interruption kinds
    // so the consumer only needs to handle interrupted_prompt.
    //
    // A record that matched the leaf supersedes the generic text for EITHER
    // interruption kind. It carries the output the filters above just removed
    // (an unresolved tool_use trajectory takes its assistant text with it), and
    // the leaf binding already proved it belongs to this branch. Without a
    // record the behaviour is unchanged.
    const continuationContent = appliedRecord
      ? internalState.kind === 'none'
        ? undefined
        : formatInterruptedTurnContinuation(appliedRecord)
      : internalState.kind === 'interrupted_turn'
        ? 'Continue from where you left off.'
        : undefined

    let turnInterruptionState: TurnInterruptionState
    if (continuationContent !== undefined) {
      const [continuationMessage] = normalizeMessages([
        createUserMessage({
          content: continuationContent,
          isMeta: true,
        }),
      ])
      filteredMessages.push(continuationMessage!)
      turnInterruptionState = {
        kind: 'interrupted_prompt',
        message: continuationMessage!,
      }
    } else {
      // interrupted_turn always produced a continuation above, so the remaining
      // kinds are exactly TurnInterruptionState.
      turnInterruptionState =
        internalState.kind === 'interrupted_turn'
          ? { kind: 'none' }
          : internalState
    }

    // Append a synthetic assistant sentinel after the last user message so
    // the conversation is API-valid if no resume action is taken. Skip past
    // trailing system/progress messages and insert right after the user
    // message so removeInterruptedMessage's splice(idx, 2) removes the
    // correct pair.
    const lastRelevantIdx = filteredMessages.findLastIndex(
      m => m.type !== 'system' && m.type !== 'progress',
    )
    if (
      lastRelevantIdx !== -1 &&
      filteredMessages[lastRelevantIdx]!.type === 'user'
    ) {
      const sentinel = createAssistantMessage({
        content: NO_RESPONSE_REQUESTED,
      }) as NormalizedMessage
      if (sentinel.type === 'assistant') {
        sentinel.isInternalNoResponseSentinel = true
      }
      filteredMessages.splice(
        lastRelevantIdx + 1,
        0,
        sentinel,
      )
    }

    return {
      messages: filteredMessages,
      turnInterruptionState,
      interruptedTurn: interruptedTurn ?? null,
    }
  } catch (error) {
    logError(error as Error)
    throw error
  }
}

/**
 * Internal 3-way result from detection, before transforming interrupted_turn
 * into interrupted_prompt with a synthetic continuation message.
 */
type InternalInterruptionState =
  | TurnInterruptionState
  | { kind: 'interrupted_turn' }

/**
 * Determines whether the conversation was interrupted mid-turn based on the
 * last message after filtering. An assistant as last message (after filtering
 * unresolved tool_uses) is treated as a completed turn because stop_reason is
 * always null on persisted messages in the streaming path.
 *
 * System and progress messages are skipped when finding the last turn-relevant
 * message — they are bookkeeping artifacts that should not mask a genuine
 * interruption. Attachments are kept as part of the turn.
 */
function detectTurnInterruption(
  messages: NormalizedMessage[],
): InternalInterruptionState {
  if (messages.length === 0) {
    return { kind: 'none' }
  }

  // Find the last semantic turn message. Recovery/API bookkeeping can trail a
  // real prompt, especially after /compact, but it is not user intent. Error
  // assistants are already filtered before API send (normalizeMessagesForAPI)
  // — skipping them here lets auto-resume fire after retry exhaustion instead
  // of reading the error as a completed turn.
  const lastMessageIdx = messages.findLastIndex(
    m =>
      m.type !== 'system' &&
      m.type !== 'progress' &&
      !(m.type === 'assistant' && m.isApiErrorMessage) &&
      !(
        m.type === 'user' &&
        (m.isMeta ||
          m.isCompactSummary ||
          isLocalCommandBookkeepingMessage(m))
      ),
  )
  const lastMessage =
    lastMessageIdx !== -1 ? messages[lastMessageIdx] : undefined

  if (!lastMessage) {
    return { kind: 'none' }
  }

  if (lastMessage.type === 'assistant') {
    // In the streaming path, stop_reason is always null on persisted messages
    // because messages are recorded at content_block_stop time, before
    // message_delta delivers the stop_reason. After filterUnresolvedToolUses
    // has removed assistant messages with unmatched tool_uses, an assistant as
    // the last message means the turn most likely completed normally.
    return { kind: 'none' }
  }

  if (lastMessage.type === 'user') {
    if (isToolUseResultMessage(lastMessage)) {
      // Brief mode (#20467) drops the trailing assistant text block, so a
      // completed brief-mode turn legitimately ends on SendUserMessage's
      // tool_result. Without this check, resume misclassifies every
      // brief-mode session as interrupted mid-turn and injects a phantom
      // "Continue from where you left off." before the user's real next
      // prompt. Look back one step for the originating tool_use.
      if (isTerminalToolResult(lastMessage, messages, lastMessageIdx)) {
        return { kind: 'none' }
      }
      return { kind: 'interrupted_turn' }
    }
    // Plain text user prompt — CC hadn't started responding
    return { kind: 'interrupted_prompt', message: lastMessage }
  }

  if (lastMessage.type === 'attachment') {
    // Attachments are part of the user turn — the user provided context but
    // the assistant never responded.
    return { kind: 'interrupted_turn' }
  }

  return { kind: 'none' }
}

const LOCAL_COMMAND_BOOKKEEPING_TAGS = [
  COMMAND_NAME_TAG,
  COMMAND_MESSAGE_TAG,
  COMMAND_ARGS_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
  LOCAL_COMMAND_STDERR_TAG,
] as const

/** Local slash-command records are transcript bookkeeping, not user intent. */
function isLocalCommandBookkeepingMessage(
  message: NormalizedUserMessage,
): boolean {
  const content = message.message.content
  const texts =
    typeof content === 'string'
      ? [content]
      : content.flatMap(block => (block.type === 'text' ? [block.text] : []))
  return texts.some(rawText => {
    const text = rawText.trimStart()
    return LOCAL_COMMAND_BOOKKEEPING_TAGS.some(tag =>
      text.startsWith(`<${tag}`),
    )
  })
}

/**
 * Is this tool_result the output of a tool that legitimately terminates a
 * turn? SendUserMessage is the canonical case: in brief mode, calling it is
 * the turn's final act — there is no follow-up assistant text (#20467
 * removed it). A transcript ending here means the turn COMPLETED, not that
 * it was killed mid-tool.
 *
 * Walks back to find the assistant tool_use that this result belongs to and
 * checks its name. The matching tool_use is typically the immediately
 * preceding relevant message (filterUnresolvedToolUses has already dropped
 * unpaired ones), but we walk just in case system/progress noise is
 * interleaved.
 */
function isTerminalToolResult(
  result: NormalizedUserMessage,
  messages: NormalizedMessage[],
  resultIdx: number,
): boolean {
  const content = result.message.content
  if (!Array.isArray(content)) return false
  const block = content[0]
  if (block?.type !== 'tool_result') return false
  const toolUseId = block.tool_use_id

  for (let i = resultIdx - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.type !== 'assistant') continue
    for (const b of msg.message.content) {
      if (b.type === 'tool_use' && b.id === toolUseId) {
        return (
          b.name === BRIEF_TOOL_NAME ||
          b.name === LEGACY_BRIEF_TOOL_NAME ||
          b.name === SEND_USER_FILE_TOOL_NAME ||
          // An accepted project jump deliberately ends the source turn. Its
          // destination has a separate admission, not an interrupted task.
          ((b.name === 'JumpToProject' || b.name === 'JumpWorkspace') &&
            !block.is_error &&
            (block.content === PROJECT_JUMP_ACCEPTED_MESSAGE ||
              block.content === 'Workspace jump accepted. Work will continue after the conversation moves.'))
        )
      }
    }
  }
  return false
}

/**
 * Restores skill state from invoked_skills attachments in messages.
 * This ensures that skills are preserved across resume after compaction.
 * Without this, if another compaction happens after resume, the skills would be lost
 * because STATE.invokedSkills would be empty.
 * @internal Exported for testing - use loadConversationForResume instead
 */
export function restoreSkillStateFromMessages(messages: Message[]): void {
  const visibleMessages = new Set(getMessagesAfterCompactBoundary(messages))
  const skillListings: string[] = []
  for (const message of messages) {
    if (message.type !== 'attachment') {
      continue
    }
    const archivedAttachment = message.attachment as Attachment
    const projectedAttachment = getWorkspaceResumeAttachmentView(archivedAttachment)
    if (projectedAttachment === null) continue
    const attachment = projectedAttachment ?? archivedAttachment
    if (attachment.type === 'invoked_skills') {
      for (const skill of attachment.skills) {
        if (skill.name && skill.path && skill.content &&
            shouldRestoreSkill(skill, { attachment: archivedAttachment })) {
          // Resume only happens for the main session, so agentId is null
          addInvokedSkill(skill.name, skill.path, skill.content, null, skill)
        }
      }
    }
    if (
      attachment.type === 'skill_listing' &&
      visibleMessages.has(message) &&
      typeof attachment.content === 'string'
    ) {
      skillListings.push(attachment.content)
    }
  }
  restoreSkillListingState(skillListings)
}

/**
 * Chain-walk a transcript jsonl by path. Same sequence loadFullLog runs
 * internally: loadTranscriptFile, select the durable active tip or newest
 * non-sidechain leaf, then remove transcript-only fields.
 *
 * leafUuids is populated by loadTranscriptFile as "uuids that no other
 * message's parentUuid points at". There can be several (sidechains, orphans).
 */
export async function loadMessagesFromJsonlPath(path: string): Promise<{
  messages: SerializedMessage[]
  sessionId: UUID | undefined
  threadGoal: ThreadGoal | null
}> {
  const {
    messages: byUuid,
    leafUuids,
    threadGoals,
    activeConversationTip,
  } = await loadTranscriptFile(path)
  const active = selectActiveConversation(
    byUuid,
    leafUuids,
    activeConversationTip,
  )
  const sessionId = active.sessionId
  if (!sessionId) {
    return { messages: [], sessionId: undefined, threadGoal: null }
  }
  return {
    messages: removeExtraFields(active.messages),
    sessionId,
    threadGoal:
      sessionId && threadGoals.has(sessionId)
        ? (threadGoals.get(sessionId) ?? null)
        : null,
  }
}

/**
 * Loads a conversation for resume from various sources.
 * This is the centralized function for loading and deserializing conversations.
 *
 * @param source - The source to load from:
 *   - undefined: load most recent conversation
 *   - string: session ID to load
 *   - LogOption: already loaded conversation
 * @param sourceJsonlFile - Alternate: path to a transcript jsonl.
 *   Used when --resume receives a .jsonl path (cli/print.ts routes
 *   on suffix), typically for cross-directory resume where the
 *   transcript lives outside the current project dir.
 * @returns Object containing the deserialized messages and the original log, or null if not found
 */
export async function loadConversationForResume(
  source: string | LogOption | undefined,
  sourceJsonlFile: string | undefined,
  options?: { interruptedTurn?: 'consume' | 'defer' | 'ignore'; mutable?: boolean },
): Promise<{
  tailRecovery?: TailRecoveryState
  recoveryReviewRequired?: boolean
  messages: Message[]
  turnInterruptionState: TurnInterruptionState
  interruptedTurn: InterruptedTurnMatch | null
  interruptedTurnRecord?: InterruptedTurnRecordV1
  fileHistorySnapshots?: FileHistorySnapshot[]
  attributionSnapshots?: AttributionSnapshotMessage[]
  contentReplacements?: ContentReplacementRecord[]
  contextCollapseCommits?: ContextCollapseCommitEntry[]
  contextCollapseSnapshot?: ContextCollapseSnapshotEntry
  threadGoal?: ThreadGoal | null
  sessionId: UUID | undefined
  // Session metadata for restoring agent context
  agentName?: string
  agentColor?: string
  agentSetting?: string
  customTitle?: string
  tag?: string
  mode?: 'agent' | 'coordinator' | 'normal'
  worktreeSession?: PersistedWorktreeSession | null
  prNumber?: number
  prUrl?: string
  prRepository?: string
  // Full path to the session file (for cross-directory resume)
  fullPath?: string
} | null> {
  try {
    const requestedId = sourceJsonlFile ? basename(sourceJsonlFile, '.jsonl')
      : typeof source === 'string' ? source : source ? getSessionIdFromLog(source) : undefined
    if (requestedId) assertSessionNotMoving(requestedId)
    let log: LogOption | null = null
    let messages: Message[] | null = null
    let sessionId: UUID | undefined
    let threadGoal: ThreadGoal | null | undefined

    if (source === undefined) {
      // --continue: most recent session, skipping live --bg/daemon sessions
      // that are actively writing their own transcript.
      const logsPromise = loadMessageLogs()
      let skip = new Set<string>()
      if (feature('BG_SESSIONS')) {
        try {
          const { listAllLiveSessions } = await import('./udsClient.js')
          const live = await listAllLiveSessions()
          skip = new Set(
            live.flatMap(s =>
              s.kind && s.kind !== 'interactive' && s.sessionId
                ? [s.sessionId]
                : [],
            ),
          )
        } catch {
          // UDS unavailable — treat all sessions as continuable
        }
      }
      const logs = await logsPromise
      log =
        logs.find(l => {
          const id = getSessionIdFromLog(l)
          return !id || !skip.has(id)
        }) ?? null
    } else if (sourceJsonlFile) {
      // --resume with a .jsonl path (cli/print.ts routes on suffix).
      // Same chain walk as the sid branch below — only the starting
      // path differs.
      log = await loadTranscriptFromFile(sourceJsonlFile)
    } else if (typeof source === 'string') {
      // Load specific session by ID
      log = await getLastSessionLog(source as UUID)
      sessionId = source as UUID
    } else {
      // Already have a LogOption
      log = source
    }

    if (!log && !messages) {
      return null
    }

    if (log) {
      const targetId = sessionId ?? getSessionIdFromLog(log)
      const targetPath = sourceJsonlFile ?? log.fullPath ??
        (targetId && (typeof source === 'string' || source === undefined || options?.mutable) ? getTranscriptPathForSession(targetId) : undefined)
      if (targetId && targetPath) {
        if (options?.mutable && !isSessionPersistenceDisabled()) {
          await activateTranscriptLease(targetId)
          await prepareOwnedTranscriptForResume(targetId, targetPath)
          log = await loadTranscriptFromFile(targetPath)
          if (!log) throw new Error('Recovered transcript could not be loaded')
        } else {
          const fd = openPrivateTranscript(targetPath, fsConstants.O_RDONLY, false)
          try {
            if (scanTranscriptDescriptor(fd).suffix.length) {
              throw new Error('Transcript has an incomplete record; owned mutable resume is required')
            }
          } finally { closeSync(fd) }
        }
      }
      // Load full messages for lite logs
      if (isLiteLog(log)) {
        log = await loadFullLog(log)
      }

      // Determine sessionId first so we can pass it to copy functions
      if (!sessionId) {
        sessionId = getSessionIdFromLog(log) as UUID
      }
      if (sessionId) assertSessionNotMoving(sessionId)
      // Pass the original session ID to ensure the plan slug is associated with
      // the session we're resuming, not the temporary session ID before resume
      if (sessionId && !sourceJsonlFile) {
        await copyPlanForResume(log, asSessionId(sessionId))
      }

      // Copy file history for resume
      if (!sourceJsonlFile) void copyFileHistoryForResume(log)

      // An explicitly imported transcript may contain engine-only fields.
      // Resume by session ID retains evidence from the local transcript owner.
      messages = sourceJsonlFile ? log.messages.map(message => {
        if (message.type !== 'user' || message.toolExecutionEvidence === undefined) return message
        const sanitized = { ...message }
        delete sanitized.toolExecutionEvidence
        return sanitized
      }) : log.messages
      threadGoal = log.threadGoal
      checkResumeConsistency(messages)
    }

    // Restore skill state from invoked_skills attachments before deserialization.
    // This ensures skills survive multiple compaction cycles after resume.
    // Keep the archived transcript and fixed V1 proof intact. The attachment
    // view is applied only when restoring prompt skill state or rendering an
    // attachment for the provider.
    if (sessionId) {
      markWorkspaceResumeAttachments(messages!, sessionId)
      rememberCompletedSkillGoals(sessionId, log?.completedGoalIds ?? [])
      if (threadGoal?.status === 'complete') rememberCompletedSkillGoals(sessionId, [threadGoal.goalId])
      for (const message of messages!) {
        if (message.type !== 'attachment') continue
        const attachment = message.attachment as Attachment
        if (attachment?.type === 'invoked_skills') bindArchivedSkillAttachment(attachment, sessionId)
      }
    }
    restoreSkillStateFromMessages(messages!)

    const borrowed = log?.worktreeSession?.borrowed
    if (borrowed) {
      if (borrowed.checkout !== log?.worktreeSession?.worktreePath) throw new Error('Invalid saved worktree binding.')
      await verifyBorrowedWorktree(borrowed)
    }
    const recoveryPath = sourceJsonlFile ?? log?.fullPath ?? (sessionId ? getTranscriptPathForSession(sessionId) : undefined)
    const tailRecovery = sessionId && recoveryPath ? readTailRecoveryState(recoveryPath, sessionId) : null
    const interruptedTurnPolicy = tailRecovery?.reviewRequired ? 'ignore' : options?.interruptedTurn ?? 'consume'
    const interruptedTurnRecord =
      interruptedTurnPolicy === 'ignore'
        ? null
        : interruptedTurnPolicy === 'defer'
          ? await readInterruptedTurnRecord(sessionId)
          : await takeInterruptedTurnRecord(sessionId)

    // Deserialize messages to handle unresolved tool uses and ensure proper format
    const deserialized = deserializeMessagesWithInterruptDetection(
      messages!,
      interruptedTurnRecord,
    )
    messages = deserialized.messages

    const recoveryReviewRequired = !!tailRecovery?.reviewRequired || deserialized.turnInterruptionState.kind !== 'none'
    // Process session start hooks for resume
    // Account recovery needs the management server, not authenticated hooks.
    const accountRouteBlocked = getSessionAccountRouteBlock('anthropic') || getSessionAccountRouteBlock('openai')
    const runResumeHooks = () => processSessionStartHooks('resume', { sessionId })
    const hookMessages = recoveryReviewRequired || accountRouteBlocked ? [] : await (
      borrowed ? runWithCwdOverride(borrowed.checkout, runResumeHooks) : runResumeHooks()
    )

    // Append hook messages to the conversation
    messages.push(...hookMessages)

    return {
      tailRecovery,
      recoveryReviewRequired,
      messages,
      turnInterruptionState: tailRecovery?.reviewRequired ? { kind: 'none' } : deserialized.turnInterruptionState,
      interruptedTurn: deserialized.interruptedTurn,
      interruptedTurnRecord: interruptedTurnRecord ?? undefined,
      fileHistorySnapshots: log?.fileHistorySnapshots,
      attributionSnapshots: log?.attributionSnapshots,
      contentReplacements: log?.contentReplacements,
      contextCollapseCommits: log?.contextCollapseCommits,
      contextCollapseSnapshot: log?.contextCollapseSnapshot,
      threadGoal,
      sessionId,
      // Include session metadata for restoring agent context on resume
      agentName: log?.agentName,
      agentColor: log?.agentColor,
      agentSetting: log?.agentSetting,
      customTitle: log?.customTitle,
      tag: log?.tag,
      mode: log?.mode,
      worktreeSession: log?.worktreeSession,
      prNumber: log?.prNumber,
      prUrl: log?.prUrl,
      prRepository: log?.prRepository,
      // Include full path for cross-directory resume
      fullPath: sourceJsonlFile ?? log?.fullPath,
    }
  } catch (error) {
    logError(error as Error)
    throw error
  }
}

export async function adoptInterruptedTurnForResume(result: {
  sessionId: UUID | undefined
  interruptedTurnRecord?: InterruptedTurnRecordV1
}): Promise<void> {
  if (!result.interruptedTurnRecord) return
  await consumeInterruptedTurnRecord(
    result.sessionId,
    result.interruptedTurnRecord,
  )
}
