import { rememberCompletedSkillGoals } from './skillRestoration.js'
import { isLoggableMessage } from './isLoggableMessage.js'
import { assertSessionNotMoving, readSessionRelocation } from './sessionRelocationState.js'
import { parsePriorAssistantContext } from './permissions/priorAssistantContext.js'
import { feature } from 'bun:bundle'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { randomUUID, createHash } from 'crypto'
import type { UUID } from 'crypto'
import { constants as fsConstants, type BigIntStats, type Dirent } from 'fs'
// Sync fs primitives for readFileTailSync — separate from fs/promises
// imports above. Named (not wildcard) per CLAUDE.md style; no collisions
// with the async-suffixed names.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'fs'
import {
  open as fsOpen,
  mkdir,
  readdir,
  readFile,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { basename, dirname, join } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  getOriginalCwd,
  getPlanSlugCache,
  getPromptId,
  getSessionId,
  getSessionProjectDir,
  isSessionPersistenceDisabled,
  isFreshSession,
  switchSession,
} from '../bootstrap/state.js'
import { builtInCommandNames } from '../commands.js'
import { COMMAND_NAME_TAG, TICK_TAG } from '../constants/xml.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { isBoundedCodeModeReceiptAttachment } from '../services/compact/codeModeReceipts.js'
import type { CodexArgumentStats } from '../services/api/codexArgumentDiagnostics.js'
import * as sessionIngress from '../services/api/sessionIngress.js'
import {
  type AgentId,
  asAgentId,
  asSessionId,
  type SessionId,
} from '../types/ids.js'
import type { AttributionSnapshotMessage } from '../types/logs.js'
import type { SessionBinding } from '../../app/shared/sessionBinding.js'
import { isSessionBinding } from '../../app/shared/sessionBinding.js'
import {
  type ActiveConversationTipEntry,
  type ContentReplacementEntry,
  type ContextCollapseCommitEntry,
  type ContextCollapseSnapshotEntry,
  type DeferredContinuationResultEntryV1,
  type Entry,
  type FileHistorySnapshotMessage,
  type LegacySessionMode,
  type LogOption,
  type PersistedWorktreeSession,
  normalizeSessionMode,
  type SessionMode,
  type SerializedMessage,
  sortLogs,
  type SubagentSpawnedMessage,
  type SubagentTerminalMessage,
  type TranscriptMessage,
} from '../types/logs.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  SystemCompactBoundaryMessage,
  SystemMessage,
  UserMessage,
} from '../types/message.js'
import type { QueueOperationMessage } from '../types/messageQueueTypes.js'
import { uniq } from './array.js'
import { getActiveSubagentTranscriptPath, registerCleanup } from './cleanupRegistry.js'
import { updateSessionName } from './concurrentSessions.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import { logForDiagnosticsNoPII } from './diagLogs.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from './envUtils.js'
import { isFsInaccessible } from './errors.js'
import type { FileHistorySnapshot } from './fileHistory.js'
import { formatFileSize } from './format.js'
import { getFsImplementation } from './fsOperations.js'
import { getWorktreePaths } from './getWorktreePaths.js'
import { getBranch } from './git.js'
import { gracefulShutdownSync, isShuttingDown } from './gracefulShutdown.js'
import { parseJSONL } from './json.js'
import { canonicalResumeJson, resumeProjectionV1, resumeProjectionSha256, resumeProjectionV2,
  resumeProjectionV2Sha256, verifyResumeProjectionV2, preflightResumeIdentities, type ResumeCheckpoint, type ResumeCheckpointV2 } from './resumeCheckpoint.js'
import { isResumeCheckpoint } from '../../app/shared/workspaceHandoff.js'
import { logError } from './log.js'
import { extractTag, isCompactBoundaryMessage } from './messages.js'
import { sanitizePath } from './path.js'
import {
  AUTO_MODE_OBSERVATION_SCHEMA_VERSION,
  parseAutoModeObservationEvent,
  type AutoModeObservationEvent,
} from './permissions/autoModeObservation.js'
import { writeFileSyncAndFlush_DEPRECATED } from './file.js'
import {
  activateTranscriptLease,
  assertActiveTranscriptLease,
  withTranscriptHydrationLease,
} from './transcriptLease.js'
import {
  extractJsonStringField,
  extractLastJsonStringField,
  extractSessionDisplayMetadata,
  LITE_READ_BUF_SIZE,
  readHeadAndTail,
  readTranscriptForLoad,
  readDisplayTranscriptTail,
  SKIP_PRECOMPACT_THRESHOLD,
} from './sessionStoragePortable.js'
import { getSettings_DEPRECATED } from './settings/settings.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import type { ContentReplacementRecord } from './toolResultStorage.js'
import { parseThreadGoal, type ThreadGoal } from './threadGoal.js'
import { validateUuid } from './uuid.js'
import { appendFramedTranscript, appendFramedTranscriptSync, replacePrivateTranscriptWithinGuard, sameTranscriptFileVersion, watchTranscriptAppends, withTranscriptAppendGuard, withTranscriptReadGuard } from './transcriptAppendGuard.js'
import { prepareOwnedTranscriptTail, type TailRecoveryState } from './transcriptTailRecovery.js'
import { isAcceptedInputBatch } from './queuedInputReceipts.js'

// Capture build-time defines at module evaluation to work around bun --define
// in async contexts (https://github.com/oven-sh/bun/issues/26168). Direct-source
// desktop sidecars have no define, so their runtime MACRO is resolved lazily
// instead of freezing `unknown` before initialization.
function readBundledBuildVersion(): string | undefined {
  try {
    // Bun replaces this property access with the build-time literal even
    // though it does not define a runtime MACRO object.
    return MACRO.VERSION || undefined
  } catch {
    return undefined
  }
}
const bundledBuildVersion = readBundledBuildVersion()
let runningBuildVersion: string | undefined
function getRunningBuildVersion(): string {
  if (runningBuildVersion !== undefined) return runningBuildVersion
  const runtimeVersion = (
    globalThis as typeof globalThis & { MACRO?: { VERSION?: string } }
  ).MACRO?.VERSION
  const resolved = bundledBuildVersion ?? runtimeVersion
  if (!resolved) return 'unknown'
  runningBuildVersion = resolved
  return runningBuildVersion
}

function transcriptMessageVersion(message: Message): string {
  const source = message as Partial<SerializedMessage>
  if (typeof source.version === 'string' && source.version !== '') {
    return source.version
  }
  // A loaded serialized row is historical even when a legacy/corrupt source
  // omitted its version. Do not relabel it as if the current build executed it.
  if (
    'version' in message ||
    'sessionId' in message ||
    'cwd' in message ||
    'userType' in message
  ) {
    return 'unknown'
  }
  return getRunningBuildVersion()
}

type Transcript = (
  | UserMessage
  | AssistantMessage
  | AttachmentMessage
  | SystemMessage
)[]

function setLatestMapValue<K, V>(map: Map<K, V>, key: K, value: V): void {
  // Map.set does not move an existing key. Delete first so iteration order
  // continues to represent transcript append order across legacy ID rotations.
  map.delete(key)
  map.set(key, value)
}

function applyThreadGoalEntry(
  threadGoals: Map<UUID, ThreadGoal | null>,
  entry: Entry,
  completedGoalIds?: Set<string>,
): void {
  if (entry.type === 'thread-goal-updated') {
    const goal = parseThreadGoal(entry.goal)
    if (!goal || goal.threadId !== entry.sessionId) {
      return
    }
    setLatestMapValue(threadGoals, entry.sessionId, goal)
    if (goal.status === 'complete') completedGoalIds?.add(goal.goalId)
    return
  }

  if (entry.type === 'thread-goal-cleared') {
    setLatestMapValue(threadGoals, entry.sessionId, null)
  }
}

// Use getOriginalCwd() at each call site instead of capturing at module load
// time. getCwd() at import time may run before bootstrap resolves symlinks via
// realpathSync, causing a different sanitized project directory than what
// getOriginalCwd() returns after bootstrap. This split-brain made sessions
// saved under one path invisible when loaded via the other.

/**
 * Pre-compiled regex to skip non-meaningful messages when extracting first prompt.
 * Matches anything starting with a lowercase XML-like tag (IDE context, hook
 * output, task notifications, channel messages, etc.) or a synthetic interrupt
 * marker. Kept in sync with sessionStoragePortable.ts — generic pattern avoids
 * an ever-growing allowlist that falls behind as new notification types ship.
 */
// 50MB — prevents OOM in the tombstone slow path which reads + rewrites the
// entire session file. Session files can grow to multiple GB (inc-3930).
const MAX_TOMBSTONE_REWRITE_BYTES = 50 * 1024 * 1024
const ACTIVE_CONVERSATION_TIP_TYPE = 'active-conversation-tip'

const SKIP_FIRST_PROMPT_PATTERN =
  /^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/

/**
 * Type guard to check if an entry is a transcript message.
 * Transcript messages include user, assistant, attachment, and system messages.
 * IMPORTANT: This is the single source of truth for what constitutes a transcript message.
 * loadTranscriptFile() uses this to determine which messages to load into the chain.
 *
 * Progress messages are NOT transcript messages. They are ephemeral UI state
 * and must not be persisted to the JSONL or participate in the parentUuid
 * chain. Including them caused chain forks that orphaned real conversation
 * messages on resume (see #14373, #23537).
 */
export function isTranscriptMessage(entry: Entry): entry is TranscriptMessage {
  return (
    entry.type === 'user' ||
    entry.type === 'assistant' ||
    entry.type === 'attachment' ||
    entry.type === 'system'
  )
}

/**
 * Entries that participate in the parentUuid chain. Used on the write path
 * (insertMessageChain, useLogMessages) to skip progress when assigning
 * parentUuid. Old transcripts with progress already in the chain are handled
 * by the progressBridge rewrite in loadTranscriptFile.
 */
export function isChainParticipant(m: Pick<Message, 'type'>): boolean {
  return m.type !== 'progress'
}

function parseActiveConversationTipEntry(
  entry: unknown,
): ActiveConversationTipEntry | null {
  if (
    typeof entry !== 'object' ||
    entry === null ||
    !('type' in entry) ||
    entry.type !== ACTIVE_CONVERSATION_TIP_TYPE ||
    !('sessionId' in entry) ||
    !('tipUuid' in entry)
  ) {
    return null
  }
  const sessionId = validateUuid(entry.sessionId)
  const tipUuid = entry.tipUuid === null ? null : validateUuid(entry.tipUuid)
  if (!sessionId || (entry.tipUuid !== null && !tipUuid)) return null
  return {
    type: ACTIVE_CONVERSATION_TIP_TYPE,
    sessionId,
    tipUuid,
  }
}

type LegacyProgressEntry = {
  type: 'progress'
  uuid: UUID
  parentUuid: UUID | null
}

/**
 * Progress entries in transcripts written before PR #24099. They are not
 * in the Entry type union anymore but still exist on disk with uuid and
 * parentUuid fields. loadTranscriptFile bridges the chain across them.
 */
function isLegacyProgressEntry(entry: unknown): entry is LegacyProgressEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'progress' &&
    'uuid' in entry &&
    typeof entry.uuid === 'string'
  )
}

/**
 * High-frequency tool progress ticks (1/sec for Sleep, per-chunk for Bash).
 * These are UI-only: not sent to the API, not rendered after the tool
 * completes. Used by REPL.tsx to replace-in-place instead of appending, and
 * by loadTranscriptFile to skip legacy entries from old transcripts.
 */
const EPHEMERAL_PROGRESS_TYPES = new Set([
  'bash_progress',
  'powershell_progress',
  'mcp_progress',
  ...(feature('PROACTIVE') || feature('KAIROS')
    ? (['sleep_progress'] as const)
    : []),
])
export function isEphemeralToolProgress(dataType: unknown): boolean {
  return typeof dataType === 'string' && EPHEMERAL_PROGRESS_TYPES.has(dataType)
}

export function getProjectsDir(): string {
  return join(getClaudeConfigHomeDir(), 'projects')
}

// Memoized: called 12+ times per turn via hooks.ts createBaseHookInput
// (PostToolUse path, 5×/turn) + various save* functions. Input is a cwd
// string; homedir/env/regex are all session-invariant so the result is
// stable for a given input. Worktree switches just change the key — no
// cache clear needed.
export const getProjectDir = memoize((projectDir: string): string => {
  return join(getProjectsDir(), sanitizePath(projectDir))
})

export function getTranscriptPath(): string {
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  return join(projectDir, `${getSessionId()}.jsonl`)
}

/**
 * Latch the current session's transcript to the project dir it resolves to
 * right now, so a later `setOriginalCwd` can't move it.
 *
 * Callers that chdir the session mid-flight (EnterWorktreeTool) leave
 * `Project.sessionFile` pointing at the file materialized under the ORIGINAL
 * project dir while `getTranscriptPath()` — and everything derived from it:
 * `getAgentTranscriptPath`, `getAgentTranscriptPathForSession`,
 * `listAgentMetadataForSession`, the remote-agents dir, and the hook payload's
 * `transcript_path` — would start resolving under the new cwd's project dir,
 * a file nobody writes.
 *
 * This is the same fix resume/branch already has (see the comment on
 * `getTranscriptPathForSession`): pin `sessionProjectDir` rather than let the
 * path derive from a cwd that moved. `switchSession` is the only setter, by
 * design (CC-34); re-passing the current session id makes its subscribers
 * no-ops (`setCodexPromptCacheKey` skips on unchanged key, the PID file
 * rewrites the same id).
 */
export function pinSessionProjectDir(): void {
  switchSession(
    getSessionId(),
    getSessionProjectDir() ?? getProjectDir(getOriginalCwd()),
    { fresh: isFreshSession() },
  )
}

export function getTranscriptPathForSession(sessionId: string): string {
  // When asking for the CURRENT session's transcript, honor sessionProjectDir
  // the same way getTranscriptPath() does. Without this, hooks get a
  // transcript_path computed from originalCwd while the actual file was
  // written to sessionProjectDir (set by switchActiveSession on resume/branch)
  // — different directories, so the hook sees MISSING (gh-30217). CC-34
  // made sessionId + sessionProjectDir atomic precisely to prevent this
  // kind of drift; this function just wasn't updated to read both.
  //
  // For OTHER session IDs we can only guess via originalCwd — we don't
  // track a sessionId→projectDir map. Callers wanting a specific other
  // session's path should pass fullPath explicitly (most save* functions
  // already accept this).
  if (sessionId === getSessionId()) {
    return getTranscriptPath()
  }
  const projectDir = getProjectDir(getOriginalCwd())
  return join(projectDir, `${sessionId}.jsonl`)
}

// 50 MB — session JSONL can grow to multiple GB (inc-3930). Callers that
// read the raw transcript must bail out above this threshold to avoid OOM.
export const MAX_TRANSCRIPT_READ_BYTES = 50 * 1024 * 1024

/**
 * Number of sessions to enrich on the initial load of the resume picker.
 * Each enrichment reads up to 128 KB per file (head + tail), so 50 sessions
 * means ~6.4 MB of I/O — fast on any modern filesystem while giving users
 * a much better initial view than the previous default of 10.
 */
const INITIAL_ENRICH_COUNT = 50

// In-memory map of agentId → subdirectory for grouping related subagent
// transcripts (e.g. workflow runs write to subagents/workflows/<runId>/).
// Populated before the agent runs; consulted by getAgentTranscriptPath.
const agentTranscriptSubdirs = new Map<string, string>()

/**
 * Gets message UUIDs for a specific session without loading all sessions.
 * Memoized to avoid re-reading the same session file multiple times.
 */
const getSessionMessages = memoize(
  async (sessionId: UUID): Promise<Set<UUID>> => {
    const { messages } = await loadSessionFile(sessionId)
    return new Set(messages.keys())
  },
  (sessionId: UUID) => sessionId,
)

export function setAgentTranscriptSubdir(
  agentId: string,
  subdir: string,
): void {
  agentTranscriptSubdirs.set(agentId, subdir)
}

export function clearAgentTranscriptSubdir(agentId: string): void {
  agentTranscriptSubdirs.delete(agentId)
}

export function getAgentTranscriptPath(agentId: AgentId): string {
  // Same sessionProjectDir consistency as getTranscriptPathForSession —
  // subagent transcripts live under the session dir, so if the session
  // transcript is at sessionProjectDir, subagent transcripts are too.
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  const sessionId = getSessionId()
  const subdir = agentTranscriptSubdirs.get(agentId)
  const base = subdir
    ? join(projectDir, sessionId, 'subagents', subdir)
    : join(projectDir, sessionId, 'subagents')
  return join(base, `agent-${agentId}.jsonl`)
}

export function getAgentTranscriptPathForSession(
  sessionId: string,
  agentId: AgentId,
): string {
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  return join(projectDir, sessionId, 'subagents', `agent-${agentId}.jsonl`)
}

function getAgentMetadataPath(agentId: AgentId): string {
  return getAgentTranscriptPath(agentId).replace(/\.jsonl$/, '.meta.json')
}

function getAgentMetadataPathForSession(
  sessionId: string,
  agentId: AgentId,
): string {
  return getAgentTranscriptPathForSession(sessionId, agentId).replace(
    /\.jsonl$/,
    '.meta.json',
  )
}

export type AgentMetadata = {
  agentType: string
  /** Callable tool names at launch. Older workers have no recorded ceiling. */
  originalToolNames?: string[]
  /** Dispatch route; older files resume using their transcript's actual model. */
  model?: string
  provider?: import('./model/providers.js').APIProvider
  /** Explicit launch override only, not the resolved definition or parent effort. */
  effortOverride?: import('./effort.js').EffortLevel
  /** Friendly system/user-facing name for targeting this subagent. */
  agentName?: string
  /** Assigned cwd for this worker (mutually exclusive with worktree isolation). */
  assignedCwd?: string
  /** The parent checkout this non-isolated worker was launched in. */
  parentWorktreePath?: string
  parentWorktreeIdentity?: import('./borrowedWorktree.js').BorrowedWorktreeIdentity
  /** Worktree path if the agent was spawned with isolation: "worktree" */
  worktreePath?: string
  /** Original task description from the AgentTool input. Persisted so a
   * resumed agent's notification can show the original description instead
   * of a placeholder. Optional — older metadata files lack this field. */
  description?: string
  /** Parent session that spawned this subagent. Optional — older files lack this. */
  parentSessionId?: string
  /** Agent tool_use block id in the parent transcript. Optional — older files lack this. */
  parentToolUseId?: string
  /** ISO timestamp when this subagent was spawned. Optional — older files lack this. */
  spawnedAt?: string
  /**
   * Every run of this agent in start order: the original launch, then each
   * resume. The sidechain file holds all of them as one chain, and
   * `parentToolUseId` above names only the latest, so this is what lets a
   * restore put each step back under the card of the run that produced it.
   * `firstMessageUuid` is absent for a run recorded before this field existed;
   * such a run starts at the chain head when it is first, and is otherwise
   * not attributable. Older files lack the whole field.
   */
  runs?: AgentRunRecord[]
}

export type AgentRunRecord = {
  parentToolUseId: string
  firstMessageUuid?: string
  /** Effective filesystem origin captured for this run, not a resume override. */
  cwd?: string
}

/** Runs older than this window fold into the earliest kept one. */
export const MAX_AGENT_RUN_RECORDS = 64

/**
 * The run list to extend when a new run of `previous` starts. Field types are
 * re-checked because `readAgentMetadata` parses with an unchecked cast. A file
 * written before `runs` existed contributes its one known run, with no start.
 */
export function previousAgentRuns(previous: AgentMetadata | null): AgentRunRecord[] {
  if (!previous) return []
  const cwdFields = (value: unknown): { cwd?: string } =>
    typeof value === 'string' && value.startsWith('/') &&
    value.length <= 4096 && !value.includes('\0') ? { cwd: value } : {}
  const legacyCwd = previous.assignedCwd ?? previous.worktreePath
  if (Array.isArray(previous.runs)) {
    return previous.runs.filter((run): run is AgentRunRecord =>
      typeof run?.parentToolUseId === 'string' && run.parentToolUseId.length > 0 &&
      (run.firstMessageUuid === undefined || typeof run.firstMessageUuid === 'string'))
      .map(run => ({
        ...(run.firstMessageUuid === undefined
          ? { parentToolUseId: run.parentToolUseId }
          : { parentToolUseId: run.parentToolUseId, firstMessageUuid: run.firstMessageUuid }),
        ...cwdFields(run.cwd ?? legacyCwd),
      }))
  }
  return typeof previous.parentToolUseId === 'string' && previous.parentToolUseId.length > 0
    ? [{ parentToolUseId: previous.parentToolUseId, ...cwdFields(legacyCwd) }]
    : []
}

/**
 * Persist the agentType used to launch a subagent. Read by resume to
 * route correctly when subagent_type is omitted — without this, resuming
 * a fork silently degrades to general-purpose (4KB system prompt, no
 * inherited history). Sidecar file avoids JSONL schema changes.
 *
 * Also stores an explicit assignedCwd (when provided), and the worktreePath
 * when the agent was spawned with worktree isolation, enabling resume to
 * restore the correct cwd.
 */
export async function writeAgentMetadata(
  agentId: AgentId,
  metadata: AgentMetadata,
): Promise<void> {
  const path = getAgentMetadataPath(agentId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(metadata))
}

export async function readAgentMetadata(
  agentId: AgentId,
): Promise<AgentMetadata | null> {
  const path = getAgentMetadataPath(agentId)
  try {
    const raw = await readFile(path, 'utf-8')
    return JSON.parse(raw) as AgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export async function readAgentMetadataForSession(
  sessionId: string,
  agentId: AgentId,
): Promise<AgentMetadata | null> {
  const path = getAgentMetadataPathForSession(sessionId, agentId)
  try {
    const raw = await readFile(path, 'utf-8')
    return JSON.parse(raw) as AgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export async function listAgentMetadataForSession(
  sessionId: string,
): Promise<Array<{ agentId: AgentId; metadata: AgentMetadata }>> {
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  const dir = join(projectDir, sessionId, 'subagents')
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (isFsInaccessible(e)) return []
    throw e
  }

  const results: Array<{ agentId: AgentId; metadata: AgentMetadata }> = []
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !entry.name.startsWith('agent-') ||
      !entry.name.endsWith('.meta.json')
    ) {
      continue
    }

    const agentId = entry.name.slice(
      'agent-'.length,
      -'.meta.json'.length,
    ) as AgentId
    try {
      const raw = await readFile(join(dir, entry.name), 'utf-8')
      results.push({ agentId, metadata: JSON.parse(raw) as AgentMetadata })
    } catch (e) {
      logForDebugging(
        `listAgentMetadataForSession: skipping ${entry.name}: ${String(e)}`,
      )
    }
  }
  return results
}

/**
 * Append a subagent-spawned entry to the parent session transcript. Synchronous.
 */
export function appendSubagentSpawned(
  parentTranscriptPath: string,
  entry: Omit<SubagentSpawnedMessage, 'type'>,
): void {
  appendEntryToFile(parentTranscriptPath, { type: 'subagent-spawned', ...entry })
}

/**
 * Append a subagent-terminal entry to the parent session transcript.
 * Sync so it can be called from process-exit cleanup handlers.
 */
export function appendSubagentTerminal(
  parentTranscriptPath: string,
  entry: Omit<SubagentTerminalMessage, 'type'>,
): void {
  appendEntryToFile(parentTranscriptPath, { type: 'subagent-terminal', ...entry })
}

/**
 * The transcript path a live session has taken ownership of, or `null` when
 * none has. `Project.sessionFile` stays null until the first user/assistant
 * message materializes the file (`materializeSessionFile`) or
 * `--continue`/`--resume` adopts an existing one (`adoptResumedSessionFile`),
 * so this is the same signal that already keeps metadata-only transcripts off
 * disk — and it inherits `shouldSkipPersistence()` (test env,
 * `--no-session-persistence`, `cleanupPeriodDays: 0`) for free.
 *
 * Diagnostic appenders MUST resolve their target through this rather than
 * `getTranscriptPath()`: that helper derives a path from the current session
 * id whether or not anything owns it, so an unowned write mints an orphan
 * transcript — 162 of 514 files on one machine, which then polluted `/resume`
 * and the desktop sidebar. Reads the singleton directly instead of via
 * `getProject()` so a diagnostic never constructs the Project (and registers
 * its cleanup handler) as a side effect.
 */
function getOwnedTranscriptPath(): string | null {
  return project?.sessionFile ?? null
}

/** Read-only preflight inside the jump tool; durability is verified after pairing. */
export function canPersistHandoffTranscript(): boolean {
  if (!getOwnedTranscriptPath() || isSessionPersistenceDisabled() ||
    getSettings_DEPRECATED()?.cleanupPeriodDays === 0 ||
    isEnvTruthy(process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY) ||
    (getNodeEnv() === 'test' && !isEnvTruthy(process.env.TEST_ENABLE_SESSION_PERSISTENCE))) return false
  try { assertActiveTranscriptLease(getSessionId()); return true } catch { return false }
}

/**
 * Shared body of the diagnostic appenders below: resolve the owning transcript,
 * stamp the standard `system` envelope, append, and swallow any failure.
 *
 * The lease assertion runs OUTSIDE the try on purpose, so a lease violation
 * still throws to the caller instead of disappearing into the best-effort
 * catch. `agentId` picks the agent-owned transcript when the record belongs to
 * a subagent; a null path means nothing owns a transcript, so nothing is
 * written (a diagnostic must never mint an orphan transcript).
 */
function appendSystemDiagnostic(
  subtype: string,
  entry: Record<string, unknown>,
  options?: { agentId?: AgentId; includeSessionId?: boolean },
): void {
  assertActiveTranscriptLease(getSessionId())
  try {
    const transcriptPath = options?.agentId
      ? getOwnedAgentTranscriptPath(options.agentId)
      : getOwnedTranscriptPath()
    if (transcriptPath === null) return
    appendEntryToFile(transcriptPath, {
      type: 'system',
      subtype,
      ...(options?.includeSessionId ? { sessionId: getSessionId() } : {}),
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
      version: getRunningBuildVersion(),
    })
  } catch {
    // Best-effort — don't let diagnostic writes crash the API path.
  }
}

const autoModeCapabilityPaths = new Set<string>()

function appendAutoModeCapabilityToPath(transcriptPath: string): void {
  if (
    !feature('TRANSCRIPT_CLASSIFIER') ||
    autoModeCapabilityPaths.has(transcriptPath)
  ) {
    return
  }
  try {
    appendEntryToFile(transcriptPath, {
      type: 'system',
      subtype: 'auto_permission_capability',
      schema_version: AUTO_MODE_OBSERVATION_SCHEMA_VERSION,
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      version: getRunningBuildVersion(),
    })
    autoModeCapabilityPaths.add(transcriptPath)
  } catch {
    // Best-effort metadata must not affect transcript persistence.
  }
}

function ensureAutoModeCapability(agentId?: AgentId): void {
  if (!feature('TRANSCRIPT_CLASSIFIER')) return
  assertActiveTranscriptLease(getSessionId())
  try {
    const transcriptPath = agentId
      ? getOwnedAgentTranscriptPath(agentId)
      : getOwnedTranscriptPath()
    if (transcriptPath === null || autoModeCapabilityPaths.has(transcriptPath)) {
      return
    }
    appendAutoModeCapabilityToPath(transcriptPath)
  } catch {
    // Best-effort metadata must not affect permission behavior.
  }
}

/**
 * Persist one validated, metadata-only auto-mode permission observation.
 * Invalid input is ignored before the transcript appender sees it.
 */
export function recordAutoModeObservation(
  entry: unknown,
  agentId?: AgentId,
): void {
  const parsed: AutoModeObservationEvent | null =
    parseAutoModeObservationEvent(entry)
  if (parsed === null) return
  ensureAutoModeCapability(agentId)
  appendSystemDiagnostic('auto_mode_observation', parsed, { agentId })
}

/**
 * Append a codex_request_start diagnostic entry to the current session JSONL.
 *
 * The start-side counterpart of `recordCodexSendPath` /
 * `recordCodexStreamSurface`: both of those write when a stream ENDS, so a
 * provider request that hangs forever writes nothing at all and the absence of
 * a record cannot distinguish "no request was made" from "a request never
 * finished" — the ambiguity that cost the 2026-08-10 overnight hang hours
 * (`docs/reports/2026-08-10-overnight-turn-hang-investigation.md`,
 * `docs/migration/decisions/OBSERVABILITY-MINIMUM.md` §2).
 *
 * Metadata only: the transport this request dispatches on, prefixes, and the
 * model. Never the request body, message content, or a full conversation id
 * (OBSERVABILITY-MINIMUM §5). Log-only — nothing here bounds, aborts, or
 * retries the request, because killing a hung request destroys the state that
 * explains it (§3).
 *
 * One record per request dispatch, never per chunk, frame, or WS→HTTP
 * fallback: a request that starts on the websocket and finishes over HTTP is
 * one request and pairs with the one `codex_stream_surface` it ends with.
 *
 * No-op unless a real session owns the transcript — see
 * `getOwnedTranscriptPath()`.
 *
 * Sync and best-effort — never throws. Safe to call from the API path.
 */
export function recordCodexRequestStart(entry: {
  mode: 'websocket' | 'http'
  conversation_id_prefix: string | null
  account_id_prefix: string | null
  model: string
}): void {
  appendSystemDiagnostic('codex_request_start', entry)
}

/**
 * Append a codex_send_path diagnostic entry to the current session JSONL.
 * Records the WS send-path decision (incremental/full/prewarm/stale_retry)
 * and associated metadata so post-hoc analysis of cache misses doesn't
 * require cross-referencing debug logs.
 *
 * No-op unless a real session owns the transcript — see
 * `getOwnedTranscriptPath()`. Prewarm sends in particular fire before the
 * first user message, when nothing owns the file yet.
 *
 * Sync and best-effort — never throws. Safe to call from the API path.
 */
export function recordCodexSendPath(entry: {
  mode: 'incremental' | 'full' | 'prewarm' | 'stale_retry'
  prev_response_id_prefix: string | null
  sent_items: number
  prev_sent_items: number
  instructions_hash: string
  effort: string | null
  prompt_cache_key_prefix: string | null
  session_id_prefix: string | null
  account_id_prefix: string | null
  ttfb_ms?: number
  total_stream_ms?: number
  cached_tokens?: number
  input_tokens?: number
  route_headers?: Record<string, string>
}): void {
  appendSystemDiagnostic('codex_send_path', entry)
}

// A stream that never terminates has no codex_stream_surface record.
export function recordCodexArgumentCheckpoint(entry: CodexArgumentStats & {
  model: string
  conversation_id_prefix: string | null
  elapsed_ms: number
}): void {
  appendSystemDiagnostic('codex_argument_checkpoint', entry)
}

/**
 * Append a codex_stream_surface diagnostic entry to the current session JSONL.
 * Records raw Codex event timing at the adapter boundary so transport latency,
 * hidden reasoning, and visible-output gaps can be separated post-hoc.
 *
 * No-op unless a real session owns the transcript — see
 * `getOwnedTranscriptPath()`.
 *
 * Sync and best-effort — never throws. Safe to call from the API path.
 */
export function recordCodexStreamSurface(entry: {
  transport: 'websocket' | 'http'
  transport_path: 'websocket' | 'http' | 'websocket_then_http'
  conversation_id_prefix: string | null
  account_id_prefix: string | null
  model: string
  response_headers_ms?: number
  first_raw_event_ms?: number
  first_reasoning_delta_ms?: number
  first_reasoning_done_ms?: number
  first_text_delta_ms?: number
  first_visible_ms?: number
  completed_ms?: number
  input_tokens?: number
  cached_tokens?: number
  output_tokens?: number
  raw_event_count: number
  raw_event_types: Record<string, number>
  argument_stats?: CodexArgumentStats
  had_visible_output: boolean
  had_tool_calls: boolean
  completed: boolean
  error_name?: string
  fallback_error_name?: string
}): void {
  appendSystemDiagnostic('codex_stream_surface', entry)
}

export type ModelAttemptMode = 'streaming' | 'non_streaming'
export type ModelAttemptOutcome =
  | 'succeeded'
  | 'failed'
  | 'cancelled'

type ModelAttemptIdentity = {
  schema_version: 1
  call_id: string
  attempt_id: string
}

/** Metadata-only provider-attempt start. A retained start without a matching
 * terminal record is deliberately interpreted as incomplete. */
export function recordModelAttemptStart(
  entry: ModelAttemptIdentity & {
    attempt_index: number
    provider: 'firstParty' | 'bedrock' | 'vertex' | 'foundry' | 'openai'
    model: string
    mode: ModelAttemptMode
  },
  agentId?: AgentId,
): void {
  appendSystemDiagnostic('model_attempt_start', entry, {
    agentId,
    includeSessionId: true,
  })
}

/** First non-empty model text observed by the shared provider stream. */
export function recordModelAttemptFirstText(
  entry: ModelAttemptIdentity & { duration_ms: number },
  agentId?: AgentId,
): void {
  appendSystemDiagnostic('model_attempt_first_text', entry, {
    agentId,
    includeSessionId: true,
  })
}

/** Terminal provider-attempt result. Durations come from a monotonic clock. */
export function recordModelAttemptEnd(
  entry: ModelAttemptIdentity & {
    outcome: ModelAttemptOutcome
    duration_ms: number
  },
  agentId?: AgentId,
): void {
  appendSystemDiagnostic('model_attempt_end', entry, {
    agentId,
    includeSessionId: true,
  })
}

type ToolExecutionIdentity = {
  schema_version: 1
  tool_use_id: string
}

/** Actual tool.call boundary; permission and hook waits are intentionally
 * outside this interval. A start without an end remains incomplete. */
export function recordToolExecutionStart(
  entry: ToolExecutionIdentity,
  agentId?: AgentId,
): void {
  appendSystemDiagnostic('tool_execution_start', entry, {
    agentId,
    includeSessionId: true,
  })
}

export function recordToolExecutionEnd(
  entry: ToolExecutionIdentity & {
    outcome: ModelAttemptOutcome
    duration_ms: number
  },
  agentId?: AgentId,
): void {
  appendSystemDiagnostic('tool_execution_end', entry, {
    agentId,
    includeSessionId: true,
  })
}

/**
 * Transcript a diagnostic may append to for `agentId`, or `null` if nothing
 * owns one.
 *
 * Order matters. A live subagent's registered path is true ownership — recorded
 * at spawn/resume, dropped at terminal. The DERIVED path is accepted only when
 * it already exists, which keeps coverage for agent-shaped callers that own a
 * transcript without registering as a subagent (a backgrounded main-session
 * task links its own at `LocalMainSessionTask.ts:101` and passes that same
 * `agentId` to the API) while preserving the property that actually matters: a
 * diagnostic never CREATES an agent transcript, so it cannot mint an orphan.
 */
function getOwnedAgentTranscriptPath(agentId: AgentId): string | null {
  const registered = getActiveSubagentTranscriptPath(agentId)
  if (registered !== null) return registered
  const derived = getAgentTranscriptPath(agentId)
  try {
    getFsImplementation().statSync(derived)
    return derived
  } catch {
    return null
  }
}

/** Last snapshot written, so an unchanged run records once rather than per request. */
let lastRunFactsSnapshot: string | null = null

/**
 * Append a run_facts snapshot — the model, permission mode, effort and context
 * window one request actually ran with — to the current session JSONL.
 *
 * These four are otherwise only recoverable as byproducts of unrelated records:
 * model from an `assistant` message, permission mode from a typed user prompt,
 * effort from Codex WS completion telemetry (`recordCodexSendPath`, hence absent
 * on Anthropic, HTTP-fallback and aborted turns), and the context window not at
 * all. A reader assembling them independently can pair facts from turns that
 * never coexisted — a synthetic assistant's model beside an earlier turn's
 * usage. Writing all four from ONE resolved request keeps the snapshot coherent
 * by construction.
 *
 * `contextWindow` is captured here rather than re-derived at read time because
 * `getContextWindowForModel()` branches on the CURRENT environment (1M betas,
 * capability data, `CLAUDE_CODE_MAX_CONTEXT_TOKENS`), so resolving a historic
 * run against today's environment reports a window that was never in force.
 *
 * No-op unless the transcript has an owner — see `getOwnedTranscriptPath()`.
 * Resolved that way rather than through `getProject()`, which would construct
 * the Project (and register its cleanup handler) as a diagnostic side effect.
 *
 * Sync and best-effort — never throws. Safe to call from the API path.
 */
export function recordRunFacts(entry: {
  model: string
  permissionMode: string
  effort: string | null
  contextWindow: number
  /** Whether the actual request used an established prompt-cache provider route. */
  cacheEstimateSupported?: boolean
}): void {
  assertActiveTranscriptLease(getSessionId())
  try {
    const transcriptPath = getOwnedTranscriptPath()
    if (transcriptPath === null) return
    const sessionId = getSessionId()
    const snapshot = JSON.stringify([
      sessionId,
      entry.model,
      entry.permissionMode,
      entry.effort,
      entry.contextWindow,
      entry.cacheEstimateSupported ?? null,
    ])
    if (snapshot === lastRunFactsSnapshot) return
    lastRunFactsSnapshot = snapshot
    appendEntryToFile(transcriptPath, {
      type: 'system',
      subtype: 'run_facts',
      sessionId,
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    })
  } catch {
    // Best-effort — don't let diagnostic writes crash the API path.
  }
}

/** Clear the dedupe so one test's writes don't depend on a prior test's. */
export function resetRunFactsDedupeForTest(): void {
  lastRunFactsSnapshot = null
}

/**
 * Append a prompt_cache_break diagnostic entry to the current session JSONL.
 * Records confirmed prompt cache misses with structured cause metadata so
 * post-hoc debugging does not rely on debug-log scraping.
 *
 * No-op unless the target transcript has an owner. Each branch asks an owner
 * for the path instead of deriving one from an id: the main session from
 * `getOwnedTranscriptPath()`, an agent from `getOwnedAgentTranscriptPath()`.
 * Deriving unconditionally (`getTranscriptPath()` / `getAgentTranscriptPath()`)
 * yields a path whether or not anything owns it, so an unowned write minted an
 * orphan transcript.
 *
 * Sync and best-effort — never throws. Safe to call from the API path.
 */
export function recordPromptCacheBreak(entry: {
  agentId?: AgentId
  querySource: string
  requestId?: string | null
  callNumber: number
  prevCacheReadTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  tokenDrop: number
  prevTotalInputTokens?: number
  totalInputTokens?: number
  prevMessageCount?: number
  messageCount: number
  timeSinceLastAssistantMsg?: number
  ttlBucket: 'under_5m' | 'over_5m' | 'over_1h' | 'unknown'
  reason: string
  contextTruncated: boolean
  staleResponseIdRetry: boolean
  systemPromptChanged: boolean
  toolSchemasChanged: boolean
  modelChanged: boolean
  fastModeChanged: boolean
  cacheControlChanged: boolean
  globalCacheStrategyChanged: boolean
  betasChanged: boolean
  autoModeChanged: boolean
  overageChanged: boolean
  cachedMCChanged: boolean
  effortChanged: boolean
  extraBodyChanged: boolean
  addedToolCount: number
  removedToolCount: number
  systemCharDelta: number
  addedTools: string[]
  removedTools: string[]
  changedToolSchemas: string[]
  addedBetas: string[]
  removedBetas: string[]
  previousModel: string
  newModel: string
  prevGlobalCacheStrategy: string
  newGlobalCacheStrategy: string
  prevEffortValue: string
  newEffortValue: string
  triggeringCommand?: string | null
}): void {
  appendSystemDiagnostic('prompt_cache_break', entry, {
    agentId: entry.agentId,
    includeSessionId: true,
  })
}

/**
 * Named awaits on the path between the final assistant message and result
 * emission. `storage_flush`, `provider_stream` and `unknown` are reserved
 * vocabulary — no call site arms them yet; see `query/postTurnStall.ts` for
 * which phases are wired.
 */
export type PostTurnStallPhase =
  | 'tool_use_summary'
  | 'reactive_compact'
  | 'stop_hooks'
  | 'computer_use_cleanup'
  | 'storage_flush'
  | 'provider_stream'
  | 'unknown'

/**
 * Append a post_turn_stall diagnostic entry to the current session JSONL.
 * Records that one named await between the final assistant message and result
 * emission has been outstanding past its threshold, so a run that never closes
 * names the phase it is stuck in instead of going silent for nine hours
 * (docs/reports/2026-08-10-overnight-turn-hang-investigation.md).
 *
 * Log only, by design: nothing here cancels the await. A timeout would unstick
 * the turn and destroy the evidence this record exists to capture — the run
 * must still be hung when someone samples the process.
 *
 * No-op unless the target transcript has an owner — the main session from
 * `getOwnedTranscriptPath()`, a subagent from `getOwnedAgentTranscriptPath()`.
 * Metadata only: no message, tool input, or hook output content.
 *
 * Sync and best-effort — never throws. Safe to call from a timer callback.
 */
export function recordPostTurnStall(entry: {
  phase: PostTurnStallPhase
  /**
   * The bar the watch was armed at. There is deliberately no elapsed figure:
   * the callback fires AT the threshold, so any "elapsed" it could report is
   * the threshold back again, and a field that reads like a stall duration
   * without being one sends the next reader down a false path.
   */
  threshold_ms: number
  turn_count: number
  query_source: string
  agentId?: AgentId
}): void {
  appendSystemDiagnostic('post_turn_stall', entry, {
    agentId: entry.agentId,
    includeSessionId: true,
  })
}

export type RemoteAgentMetadata = {
  taskId: string
  remoteTaskType: string
  /** CCR session ID — used to fetch live status from the Sessions API on resume. */
  sessionId: string
  title: string
  command: string
  spawnedAt: number
  toolUseId?: string
  isLongRunning?: boolean
  isUltraplan?: boolean
  isRemoteReview?: boolean
  remoteTaskMetadata?: Record<string, unknown>
}

function getRemoteAgentsDir(): string {
  // Same sessionProjectDir fallback as getAgentTranscriptPath — the project
  // dir (containing the .jsonl), not the session dir, so sessionId is joined.
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  return join(projectDir, getSessionId(), 'remote-agents')
}

function getRemoteAgentMetadataPath(taskId: string): string {
  return join(getRemoteAgentsDir(), `remote-agent-${taskId}.meta.json`)
}

/**
 * Persist metadata for a remote-agent task so it can be restored on session
 * resume. Per-task sidecar file (sibling dir to subagents/) survives
 * hydrateSessionFromRemote's .jsonl wipe; status is always fetched fresh
 * from CCR on restore — only identity is persisted locally.
 */
export async function writeRemoteAgentMetadata(
  taskId: string,
  metadata: RemoteAgentMetadata,
): Promise<void> {
  const path = getRemoteAgentMetadataPath(taskId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(metadata))
}

export async function readRemoteAgentMetadata(
  taskId: string,
): Promise<RemoteAgentMetadata | null> {
  const path = getRemoteAgentMetadataPath(taskId)
  try {
    const raw = await readFile(path, 'utf-8')
    return JSON.parse(raw) as RemoteAgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export async function deleteRemoteAgentMetadata(taskId: string): Promise<void> {
  const path = getRemoteAgentMetadataPath(taskId)
  try {
    await unlink(path)
  } catch (e) {
    if (isFsInaccessible(e)) return
    throw e
  }
}

/**
 * Scan the remote-agents/ directory for all persisted metadata files.
 * Used by restoreRemoteAgentTasks to reconnect to still-running CCR sessions.
 */
export async function listRemoteAgentMetadata(): Promise<
  RemoteAgentMetadata[]
> {
  const dir = getRemoteAgentsDir()
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (isFsInaccessible(e)) return []
    throw e
  }
  const results: RemoteAgentMetadata[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue
    try {
      const raw = await readFile(join(dir, entry.name), 'utf-8')
      results.push(JSON.parse(raw) as RemoteAgentMetadata)
    } catch (e) {
      // Skip unreadable or corrupt files — a partial write from a crashed
      // fire-and-forget persist shouldn't take down the whole restore.
      logForDebugging(
        `listRemoteAgentMetadata: skipping ${entry.name}: ${String(e)}`,
      )
    }
  }
  return results
}

export function sessionIdExists(sessionId: string): boolean {
  const projectDir = getProjectDir(getOriginalCwd())
  const sessionFile = join(projectDir, `${sessionId}.jsonl`)
  const fs = getFsImplementation()
  try {
    fs.statSync(sessionFile)
    return true
  } catch {
    return false
  }
}

// exported for testing
export function getNodeEnv(): string {
  return process.env.NODE_ENV || 'development'
}

// exported for testing
export function getUserType(): string {
  return process.env.USER_TYPE || 'external'
}

function getEntrypoint(): string | undefined {
  return process.env.CLAUDE_CODE_ENTRYPOINT
}

export function isCustomTitleEnabled(): boolean {
  return true
}

let project: Project | null = null
let cleanupRegistered = false

function getProject(): Project {
  if (!project) {
    project = new Project()

    // Register flush as a cleanup handler (only once)
    if (!cleanupRegistered) {
      registerCleanup(async () => {
        // Flush queued writes first, then re-append session metadata
        // (customTitle, tag) so they always appear in the last 64KB tail
        // window. readLiteMetadata only reads the tail to extract these
        // fields — if enough messages are appended after a /rename, the
        // custom-title entry gets pushed outside the window and --resume
        // shows the auto-generated firstPrompt instead.
        await project?.flush()
        try {
          project?.reAppendSessionMetadata()
        } catch {
          // Best-effort — don't let metadata re-append crash the cleanup
        }
      })
      cleanupRegistered = true
    }
  }
  return project
}

/**
 * Reset the Project singleton's flush state for testing.
 * This ensures tests don't interfere with each other via shared counter state.
 */
export function resetProjectFlushStateForTesting(): void {
  project?._resetFlushState()
}

/**
 * Reset the entire Project singleton for testing.
 * This ensures tests with different CLAUDE_CONFIG_DIR values
 * don't share stale sessionFile paths.
 */
export function resetProjectForTesting(): void {
  project = null
  runningBuildVersion = undefined
  autoModeCapabilityPaths.clear()
}

export function setSessionFileForTesting(path: string): void {
  getProject().sessionFile = path
}

type InternalEventWriter = (
  eventType: string,
  payload: Record<string, unknown>,
  options?: { isCompaction?: boolean; agentId?: string },
) => Promise<void>

/**
 * Register a CCR v2 internal event writer for transcript persistence.
 * When set, transcript messages are written as internal worker events
 * instead of going through v1 Session Ingress.
 */
export function setInternalEventWriter(writer: InternalEventWriter): void {
  getProject().setInternalEventWriter(writer)
}

type InternalEventReader = () => Promise<
  { payload: Record<string, unknown>; agent_id?: string }[] | null
>

/**
 * Register a CCR v2 internal event reader for session resume.
 * When set, hydrateFromCCRv2InternalEvents() can fetch foreground and
 * subagent internal events to reconstruct conversation state on reconnection.
 */
export function setInternalEventReader(
  reader: InternalEventReader,
  subagentReader: InternalEventReader,
): void {
  getProject().setInternalEventReader(reader)
  getProject().setInternalSubagentEventReader(subagentReader)
}

/**
 * Set the remote ingress URL on the current Project for testing.
 * This simulates what hydrateRemoteSession does in production.
 */
export function setRemoteIngressUrlForTesting(url: string): void {
  getProject().setRemoteIngressUrl(url)
}

const REMOTE_FLUSH_INTERVAL_MS = 10

class Project {
  // Minimal cache for current session only (not all sessions)
  currentSessionTag: string | undefined
  /** Archive is a user-hidden flag, not a delete: the transcript is untouched. */
  currentSessionArchived: boolean | undefined
  currentSessionTitle: string | undefined
  currentSessionAgentName: string | undefined
  currentSessionAgentColor: string | undefined
  currentSessionLastPrompt: string | undefined
  currentSessionAgentSetting: string | undefined
  currentSessionMode: SessionMode | undefined
  // Tri-state: undefined = no goal metadata seen yet, null = cleared,
  // object = current goal state. reAppendSessionMetadata writes null so
  // resume preserves a cleared goal across compaction and exit.
  currentSessionThreadGoal: ThreadGoal | null | undefined
  // Tri-state: undefined = never touched (don't write), null = exited worktree,
  // object = currently in worktree. reAppendSessionMetadata writes null so
  // --resume knows the session exited (vs. crashed while inside).
  currentSessionWorktree: PersistedWorktreeSession | null | undefined
  currentSessionPrNumber: number | undefined
  currentSessionPrUrl: string | undefined
  currentSessionPrRepository: string | undefined

  sessionFile: string | null = null
  // Entries buffered while sessionFile is null. Flushed by materializeSessionFile
  // on the first user/assistant message — prevents metadata-only session files.
  private pendingEntries: Entry[] = []
  private remoteIngressUrl: string | null = null
  private internalEventWriter: InternalEventWriter | null = null
  private internalEventReader: InternalEventReader | null = null
  private internalSubagentEventReader: InternalEventReader | null = null
  private pendingWriteCount: number = 0
  private flushResolvers: Array<() => void> = []
  // Per-file write queues. Each entry carries a resolve callback so
  // callers of enqueueWrite can optionally await their specific write.
  private writeQueues = new Map<
    string,
    Array<{ entry: Entry; resolve: () => void }>
  >()
  private pendingWorkerBlocks = new Map<string, PendingWorkerBlock>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private activeDrain: Promise<void> | null = null
  private appendFailure: unknown = null
  // Every mutation of one transcript must serialize with queued appends and
  // with other tombstone removals. A counter (`trackWrite`) only tells flush()
  // that work exists; it cannot protect the read-modify-write filesystem span.
  private fileOperationChains = new Map<string, Promise<void>>()
  private FLUSH_INTERVAL_MS = 100
  private readonly MAX_CHUNK_BYTES = 100 * 1024 * 1024

  constructor() {}

  /** @internal Reset flush/queue state for testing. */
  _resetFlushState(): void {
    this.pendingWriteCount = 0
    this.flushResolvers = []
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    this.activeDrain = null
    this.appendFailure = null
    this.writeQueues = new Map()
    this.pendingWorkerBlocks.clear()
    this.fileOperationChains = new Map()
  }

  private incrementPendingWrites(): void {
    this.pendingWriteCount++
  }

  private decrementPendingWrites(): void {
    this.pendingWriteCount--
    if (this.pendingWriteCount === 0) {
      // Resolve all waiting flush promises
      for (const resolve of this.flushResolvers) {
        resolve()
      }
      this.flushResolvers = []
    }
  }

  private async trackWrite<T>(fn: () => Promise<T>): Promise<T> {
    this.incrementPendingWrites()
    try {
      return await fn()
    } finally {
      this.decrementPendingWrites()
    }
  }

  private serializeFileOperation<T>(
    filePath: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.fileOperationChains.get(filePath) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(operation)
    const completion = result.then(
      () => undefined,
      () => undefined,
    )
    this.fileOperationChains.set(filePath, completion)
    void completion.then(() => {
      if (this.fileOperationChains.get(filePath) === completion) {
        this.fileOperationChains.delete(filePath)
      }
    })
    return result
  }

  private enqueueWrite(filePath: string, entry: Entry): Promise<void> {
    return new Promise<void>(resolve => {
      let queue = this.writeQueues.get(filePath)
      if (!queue) {
        queue = []
        this.writeQueues.set(filePath, queue)
      }
      queue.push({ entry, resolve })
      this.scheduleDrain()
    })
  }

  private scheduleDrain(): void {
    if (this.flushTimer) {
      return
    }
    this.flushTimer = setTimeout(async () => {
      this.flushTimer = null
      try {
        await this.startDrain()
      } catch (err) {
        logForDebugging(
          `Failed to flush transcript queue: ${err instanceof Error ? err.message : String(err)}`,
          { level: 'warn' },
        )
      }
      // If more items arrived during drain, schedule again
      if (this.writeQueues.size > 0 && !this.appendFailure) {
        this.scheduleDrain()
      }
    }, this.FLUSH_INTERVAL_MS)
  }

  private async appendToFile(filePath: string, data: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    await appendFramedTranscript(filePath, data)
  }

  private startDrain(): Promise<void> {
    if (this.activeDrain) return this.activeDrain
    const drain = this.drainWriteQueue().finally(() => {
      if (this.activeDrain === drain) this.activeDrain = null
    })
    this.activeDrain = drain
    return drain
  }

  private async drainWriteQueue(): Promise<void> {
    if (this.appendFailure) throw this.appendFailure
    for (const [filePath, queue] of this.writeQueues) {
      if (queue.length === 0) {
        continue
      }
      const batch = queue.splice(0)

      try {
        if (filePath === this.sessionFile) {
          assertActiveTranscriptLease(getSessionId())
        }
        await this.serializeFileOperation(filePath, async () => {
          let content = ''
          const resolvers: Array<() => void> = []

          for (const { entry, resolve } of batch) {
            const line = jsonStringify(entry) + '\n'
            // The provider can finish a worker response after this drain. Mark
            // the actual serialization point, before any asynchronous file IO.
            if (entry.type === 'assistant' && entry.isSidechain) {
              const queued = this.pendingWorkerBlocks.get(entry.uuid)?.queued
              if (queued?.entry === entry) queued.serialized = true
            }

            if (content.length + line.length >= this.MAX_CHUNK_BYTES) {
              // Flush chunk and resolve its entries before starting a new one.
              await this.appendToFile(filePath, content)
              for (const r of resolvers) r()
              resolvers.length = 0
              content = ''
            }

            content += line
            resolvers.push(resolve)
          }

          if (content.length > 0) {
            await this.appendToFile(filePath, content)
            for (const r of resolvers) r()
          }
        })
      } catch (err) {
        // Retain uncertain work, but never replay a possibly partial append.
        // Further flushes fail until a new writer is constructed.
        queue.unshift(...batch)
        this.appendFailure = err
        throw err
      }
    }

    // Clean up empty queues
    for (const [filePath, queue] of this.writeQueues) {
      if (queue.length === 0) {
        this.writeQueues.delete(filePath)
      }
    }
  }

  resetSessionFile(): void {
    this.sessionFile = null
    this.pendingEntries = []
  }

  /**
   * Re-append cached session metadata to the end of the transcript file.
   * This ensures metadata stays within the tail window that readLiteMetadata
   * reads during progressive loading.
   *
   * Called from two contexts with different file-ordering implications:
   * - During compaction (compact.ts, reactiveCompact.ts): writes metadata
   *   just before the boundary marker is emitted - these entries end up
   *   before the boundary and are recovered by scanPreBoundaryMetadata.
   * - On session exit (cleanup handler): writes metadata at EOF after all
   *   boundaries - this is what enables loadTranscriptFile's pre-compact
   *   skip to find metadata without a forward scan.
   *
   * External-writer safety for SDK-mutable fields (custom-title, tag):
   * before re-appending, refresh the cache from the tail scan window. If an
   * external process (SDK renameSession/tagSession) wrote a fresher value,
   * our stale cache absorbs it and the re-append below persists it — not
   * the stale CLI value. If no entry is in the tail (evicted, or never
   * written by the SDK), the cache is the only source of truth and is
   * re-appended as-is.
   *
   * Re-append is unconditional (even when the value is already in the
   * tail): during compaction, a title 40KB from EOF is inside the current
   * tail window but will fall out once the post-compaction session grows.
   * Skipping the re-append would defeat the purpose of this call. Fields
   * the SDK cannot touch (last-prompt, agent-*, mode, pr-link) have no
   * external-writer concern — their caches are authoritative.
   */
  reAppendSessionMetadata(skipTitleRefresh = false): void {
    if (!this.sessionFile) return
    const sessionId = getSessionId() as UUID
    if (!sessionId) return

    // One sync tail read to refresh SDK-mutable fields. Same
    // LITE_READ_BUF_SIZE window readLiteMetadata uses. Empty string on
    // failure → extract returns null → cache is the only source of truth.
    const tail = readFileTailSync(this.sessionFile)

    // Absorb any fresher SDK-written title/tag into our cache. If the SDK
    // wrote while we had the session open, our cache is stale — the tail
    // value is authoritative. If the tail has nothing (evicted or never
    // written externally), the cache stands.
    //
    // Filter with startsWith to match only top-level JSONL entries (col 0)
    // and not "type":"tag" appearing inside a nested tool_use input that
    // happens to be JSON-serialized into a message.
    const tailLines = tail.split('\n')
    if (!skipTitleRefresh) {
      const titleLine = tailLines.findLast(l =>
        l.startsWith('{"type":"custom-title"'),
      )
      if (titleLine) {
        const tailTitle = extractLastJsonStringField(titleLine, 'customTitle')
        // `!== undefined` distinguishes no-match from empty-string match.
        // renameSession rejects empty titles, but the CLI is defensive: an
        // external writer with customTitle:"" should clear the cache so the
        // re-append below skips it (instead of resurrecting a stale title).
        if (tailTitle !== undefined) {
          this.currentSessionTitle = tailTitle || undefined
        }
      }
    }
    const tagLine = tailLines.findLast(l => l.startsWith('{"type":"tag"'))
    if (tagLine) {
      const tailTag = extractLastJsonStringField(tagLine, 'tag')
      // Same: tagSession(id, null) writes `tag:""` to clear.
      if (tailTag !== undefined) {
        this.currentSessionTag = tailTag || undefined
      }
    }
    // Archive is a boolean, so it cannot reuse extractLastJsonStringField's
    // empty-string-means-cleared convention: un-archiving writes `false`, which
    // is a value, not an absence. The last entry wins either way.
    const archivedLine = tailLines.findLast(l =>
      l.startsWith('{"type":"archived"'),
    )
    if (archivedLine) {
      this.currentSessionArchived = /"archived":\s*true/.test(archivedLine)
    }

    // lastPrompt is re-appended so readLiteMetadata can show what the
    // user was most recently doing. Written first so customTitle/tag/etc
    // land closer to EOF (they're the more critical fields for tail reads).
    if (this.currentSessionLastPrompt) {
      appendEntryToFile(this.sessionFile, {
        type: 'last-prompt',
        lastPrompt: this.currentSessionLastPrompt,
        sessionId,
      })
    }
    // Unconditional: cache was refreshed from tail above; re-append keeps
    // the entry at EOF so compaction-pushed content doesn't evict it.
    if (this.currentSessionTitle) {
      appendEntryToFile(this.sessionFile, {
        type: 'custom-title',
        customTitle: this.currentSessionTitle,
        sessionId,
      })
    }
    if (this.currentSessionTag) {
      appendEntryToFile(this.sessionFile, {
        type: 'tag',
        tag: this.currentSessionTag,
        sessionId,
      })
    }
    // Re-appended only when archived: the absence of the entry is the default,
    // so an un-archived session writes nothing here and stays cheap.
    if (this.currentSessionArchived) {
      appendEntryToFile(this.sessionFile, {
        type: 'archived',
        archived: true,
        sessionId,
      })
    }
    if (this.currentSessionAgentName) {
      appendEntryToFile(this.sessionFile, {
        type: 'agent-name',
        agentName: this.currentSessionAgentName,
        sessionId,
      })
    }
    if (this.currentSessionAgentColor) {
      appendEntryToFile(this.sessionFile, {
        type: 'agent-color',
        agentColor: this.currentSessionAgentColor,
        sessionId,
      })
    }
    if (this.currentSessionAgentSetting) {
      appendEntryToFile(this.sessionFile, {
        type: 'agent-setting',
        agentSetting: this.currentSessionAgentSetting,
        sessionId,
      })
    }
    if (this.currentSessionMode) {
      appendEntryToFile(this.sessionFile, {
        type: 'mode',
        mode: this.currentSessionMode,
        sessionId,
      })
    }
    if (this.currentSessionThreadGoal !== undefined) {
      if (this.currentSessionThreadGoal === null) {
        appendEntryToFile(this.sessionFile, {
          type: 'thread-goal-cleared',
          sessionId,
          timestamp: new Date().toISOString(),
        })
      } else {
        appendEntryToFile(this.sessionFile, {
          type: 'thread-goal-updated',
          sessionId,
          goal: this.currentSessionThreadGoal,
          timestamp: new Date().toISOString(),
        })
      }
    }
    if (this.currentSessionWorktree !== undefined) {
      appendEntryToFile(this.sessionFile, {
        type: 'worktree-state',
        worktreeSession: this.currentSessionWorktree,
        sessionId,
      })
    }
    if (
      this.currentSessionPrNumber !== undefined &&
      this.currentSessionPrUrl &&
      this.currentSessionPrRepository
    ) {
      appendEntryToFile(this.sessionFile, {
        type: 'pr-link',
        sessionId,
        prNumber: this.currentSessionPrNumber,
        prUrl: this.currentSessionPrUrl,
        prRepository: this.currentSessionPrRepository,
        timestamp: new Date().toISOString(),
      })
    }
  }

  trackWorkerBlock(agentId: AgentId, message: AssistantMessage): () => void {
    const pending: PendingWorkerBlock = { agentId }
    this.pendingWorkerBlocks.set(message.uuid, pending)
    return () => {
      if (this.pendingWorkerBlocks.get(message.uuid) !== pending) return
      this.pendingWorkerBlocks.delete(message.uuid)
      const { queued } = pending
      if (!queued || message.message.stop_reason == null || project !== this) return
      // Most queued rows observe the provider's writeback directly. Tools
      // that expand observable input can instead have a separate message.
      const { entry } = queued
      if (!queued.serialized && entry.message === message.message) return
      if (entry.sessionId !== getSessionId() || queued.filePath !== getAgentTranscriptPath(agentId) ||
          this.shouldSkipPersistence()) return
      const { usage, stop_reason, stop_sequence } = message.message
      const body = { ...entry.message, usage, stop_reason, stop_sequence }
      // As for resume checkpoints, replace a serialized row by UUID without
      // advancing the chain or publishing a second tool step.
      if (queued.serialized) void this.enqueueWrite(queued.filePath, { ...entry, message: body })
      else entry.message = body
    }
  }

  async appendFinalizedAssistantMetadata(entries: TranscriptMessage[]): Promise<void> {
    assertActiveTranscriptLease(getSessionId())
    if (!this.sessionFile) throw new Error('No owned transcript')
    for (const entry of entries) void this.enqueueWrite(this.sessionFile, entry)
    await this.flush()
  }

  async flush(): Promise<void> {
    for (;;) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer)
        this.flushTimer = null
      }
      // Concurrent flushers must join the same drain, including after a shared
      // predecessor settles. An empty drain must never hide an in-flight write.
      await this.startDrain()
      if (this.activeDrain || [...this.writeQueues.values()].some(queue => queue.length > 0)) continue
      if (this.pendingWriteCount > 0) {
        await new Promise<void>(resolve => { this.flushResolvers.push(resolve) })
        continue
      }
      return
    }
  }

  /**
   * Remove a message from the transcript by UUID.
   * Used for tombstoning orphaned messages from failed streaming attempts.
   *
   * The target is almost always the most recently appended entry, so we
   * read only the tail, locate the line, and splice it out with a
   * positional write + truncate instead of rewriting the whole file.
   */
  async removeMessageByUuid(targetUuid: UUID): Promise<void> {
    const sessionFile = this.sessionFile
    if (sessionFile === null) return

    // Move entries already queued for this transcript ahead of the removal.
    // Any later drain joins the same per-file operation chain below, so it
    // cannot append inside the removal's read-modify-write window.
    await this.drainWriteQueue()

    return this.trackWrite(() =>
      this.serializeFileOperation(sessionFile, () => withTranscriptAppendGuard(sessionFile, async () => {
      try {
        let fileSize = 0
        const fh = await fsOpen(sessionFile, 'r+')
        try {
          const { size } = await fh.stat()
          fileSize = size
          if (size === 0) return

          const chunkLen = Math.min(size, LITE_READ_BUF_SIZE)
          const tailStart = size - chunkLen
          const buf = Buffer.allocUnsafe(chunkLen)
          const { bytesRead } = await fh.read(buf, 0, chunkLen, tailStart)
          const tail = buf.subarray(0, bytesRead)

          // Entries are serialized via JSON.stringify (no key-value
          // whitespace). Search for the full `"uuid":"..."` pattern, not
          // just the bare UUID, so we do not match the same value sitting
          // in `parentUuid` of a child entry. UUIDs are pure ASCII so a
          // byte-level search is correct.
          const needle = `"uuid":"${targetUuid}"`
          const matchIdx = tail.lastIndexOf(needle)

          if (matchIdx >= 0) {
            // 0x0a never appears inside a UTF-8 multi-byte sequence, so
            // byte-scanning for line boundaries is safe even if the chunk
            // starts mid-character.
            const prevNl = tail.lastIndexOf(0x0a, matchIdx)
            // If the preceding newline is outside our chunk and we did not
            // read from the start of the file, the line is longer than the
            // window - fall through to the slow path.
            if (prevNl >= 0 || tailStart === 0) {
              const lineStart = prevNl + 1 // 0 when prevNl === -1
              const nextNl = tail.indexOf(0x0a, matchIdx + needle.length)
              const lineEnd = nextNl >= 0 ? nextNl + 1 : bytesRead

              const absLineStart = tailStart + lineStart
              const afterLen = bytesRead - lineEnd
              // Truncate first, then re-append the trailing lines. In the
              // common case (target is the last entry) afterLen is 0 and
              // this is a single ftruncate.
              await fh.truncate(absLineStart)
              if (afterLen > 0) {
                await fh.write(tail, lineEnd, afterLen, absLineStart)
              }
              return
            }
          }
        } finally {
          await fh.close()
        }

        // Slow path: target was not in the last 64KB. Rare - requires many
        // large entries to have landed between the write and the tombstone.
        if (fileSize > MAX_TOMBSTONE_REWRITE_BYTES) {
          logForDebugging(
            `Skipping tombstone removal: session file too large (${formatFileSize(fileSize)})`,
            { level: 'warn' },
          )
          return
        }
        const content = await readFile(sessionFile, { encoding: 'utf-8' })
        const lines = content.split('\n').filter((line: string) => {
          if (!line.trim()) return true
          try {
            const entry = jsonParse(line)
            return entry.uuid !== targetUuid
          } catch {
            return true // Keep malformed lines
          }
        })
        writeFileSyncAndFlush_DEPRECATED(sessionFile, lines.join('\n'), {
          encoding: 'utf8',
          mode: 0o600,
        })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          logForDebugging(
            `Failed to remove tombstoned transcript message: ${err instanceof Error ? err.message : String(err)}`,
            { level: 'warn' },
          )
        }
      }
      })),
    )
  }

  /**
   * True when test env / cleanupPeriodDays=0 / --no-session-persistence /
   * CLAUDE_CODE_SKIP_PROMPT_HISTORY should suppress all transcript writes.
   * Shared guard for appendEntry and materializeSessionFile so both skip
   * consistently. The env var is set by tmuxSocket.ts so Tungsten-spawned
   * test sessions don't pollute the user's --resume list.
   */
  private shouldSkipPersistence(): boolean {
    const allowTestPersistence = isEnvTruthy(
      process.env.TEST_ENABLE_SESSION_PERSISTENCE,
    )
    return (
      (getNodeEnv() === 'test' && !allowTestPersistence) ||
      getSettings_DEPRECATED()?.cleanupPeriodDays === 0 ||
      isSessionPersistenceDisabled() ||
      isEnvTruthy(process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY)
    )
  }

  /**
   * Create the session file, write cached startup metadata, and flush
   * buffered entries. Called on the first user/assistant message.
   */
  private async materializeSessionFile(): Promise<void> {
    // Guard here too — reAppendSessionMetadata writes via appendEntryToFile
    // (not appendEntry) so it would bypass the per-entry persistence check
    // and create a metadata-only file despite --no-session-persistence.
    if (this.shouldSkipPersistence()) return
    await activateTranscriptLease(getSessionId())
    this.ensureCurrentSessionFile()
    ensureAutoModeCapability()
    // mode/agentSetting are cache-only pre-materialization; write them now.
    this.reAppendSessionMetadata()
    if (this.pendingEntries.length > 0) {
      const buffered = this.pendingEntries
      this.pendingEntries = []
      for (const entry of buffered) {
        await this.appendEntry(entry)
      }
    }
  }

  async insertMessageChain(
    messages: Transcript,
    isSidechain: boolean = false,
    agentId?: string,
    startingParentUuid?: UUID | null,
    teamInfo?: { teamName?: string; agentName?: string },
  ) {
    return this.trackWrite(async () => {
      let parentUuid: UUID | null = startingParentUuid ?? null

      // First user/assistant message materializes the session file.
      // Hook progress/attachment messages alone stay buffered.
      if (
        this.sessionFile === null &&
        messages.some(m => m.type === 'user' || m.type === 'assistant')
      ) {
        await this.materializeSessionFile()
      }

      // Get current git branch once for this message chain
      let gitBranch: string | undefined
      try {
        gitBranch = await getBranch()
      } catch {
        // Not in a git repo or git command failed
        gitBranch = undefined
      }

      // Get slug if one exists for this session (used for plan files, etc.)
      const sessionId = getSessionId()
      const slug = getPlanSlugCache().get(sessionId)

      for (const message of messages) {
        const isCompactBoundary = isCompactBoundaryMessage(message)
        // Keep the session binding near the start of the serialized row so
        // lite catalog readers can recover it from their bounded head scan,
        // even when the first message has a very large body. Source bindings
        // on resumed/forked messages must not override this session's binding.
        const {
          sessionBinding: _sourceSessionBinding,
          ...sourceMessageFields
        } = message

        // Modern results keep chronological ancestry, including intervening
        // guest audits and background/ordinary turns. Pairing and refusal
        // authentication use sourceToolAssistantUUID, not the history edge.
        // Legacy builds retain their original tool-result topology.
        let effectiveParentUuid = parentUuid
        if (
          !feature('CODE_MODE') &&
          message.type === 'user' &&
          'sourceToolAssistantUUID' in message &&
          message.sourceToolAssistantUUID &&
          Array.isArray(message.message.content) &&
          message.message.content.some(block => block.type === 'tool_result')
        ) {
          effectiveParentUuid = message.sourceToolAssistantUUID
        }

        const transcriptMessage: TranscriptMessage = {
          sessionBinding: readSessionBindingFromEnv(),
          parentUuid: isCompactBoundary ? null : effectiveParentUuid,
          logicalParentUuid: isCompactBoundary ? parentUuid : undefined,
          isSidechain,
          teamName: teamInfo?.teamName,
          agentName: teamInfo?.agentName,
          promptId:
            message.type === 'user' ? (getPromptId() ?? undefined) : undefined,
          agentId,
          ...sourceMessageFields,
          // Session-stamp fields MUST come after the spread. On --fork-session
          // and --resume, messages arrive as SerializedMessage (carries source
          // sessionId/cwd/etc. because removeExtraFields only strips parentUuid
          // and isSidechain). If sessionId isn't re-stamped, FRESH.jsonl ends up
          // with messages stamped sessionId=A but content-replacement entries
          // stamped sessionId=FRESH (from insertContentReplacement), and
          // loadFullLog's sessionId-keyed contentReplacements lookup misses →
          // replacement records lost → FROZEN misclassification.
          userType: getUserType(),
          entrypoint: getEntrypoint(),
          cwd: getCwd(),
          sessionId,
          // Loaded/forked messages carry their source build. Preserve it while
          // re-stamping session-local identity fields such as cwd/sessionId.
          version: transcriptMessageVersion(message),
          gitBranch,
          slug,
        }
        await this.appendEntry(transcriptMessage)
        if (isChainParticipant(message)) {
          parentUuid = message.uuid
        }
      }

      // Cache this turn's user prompt for reAppendSessionMetadata —
      // the --resume picker shows what the user was last doing.
      // Overwritten every turn by design.
      if (!isSidechain) {
        const text = getFirstMeaningfulUserMessageTextContent(messages)
        if (text) {
          const flat = text.replace(/\n/g, ' ').trim()
          this.currentSessionLastPrompt =
            flat.length > 200 ? flat.slice(0, 200).trim() + '…' : flat
        }
      }
    })
  }

  async insertFileHistorySnapshot(
    messageId: UUID,
    snapshot: FileHistorySnapshot,
    isSnapshotUpdate: boolean,
  ) {
    return this.trackWrite(async () => {
      const fileHistoryMessage: FileHistorySnapshotMessage = {
        type: 'file-history-snapshot',
        messageId,
        snapshot,
        isSnapshotUpdate,
      }
      await this.appendEntry(fileHistoryMessage)
    })
  }

  async insertQueueOperation(queueOp: QueueOperationMessage) {
    return this.trackWrite(async () => {
      await this.appendEntry(queueOp)
    })
  }

  async insertQuestionLifecycle(entry: import('./pendingQuestions.js').QuestionJournalEntry) {
    return this.trackWrite(async () => {
      await this.appendEntry({ ...entry, sessionId: getSessionId(), timestamp: new Date().toISOString() })
    })
  }

  async insertAttributionSnapshot(snapshot: AttributionSnapshotMessage) {
    return this.trackWrite(async () => {
      await this.appendEntry(snapshot)
    })
  }

  async insertContentReplacement(
    replacements: ContentReplacementRecord[],
    agentId?: AgentId,
  ) {
    return this.trackWrite(async () => {
      const entry: ContentReplacementEntry = {
        type: 'content-replacement',
        sessionId: getSessionId() as UUID,
        agentId,
        replacements,
      }
      await this.appendEntry(entry)
    })
  }

  async markActiveConversationTip(tipUuid: UUID | null): Promise<void> {
    if (this.shouldSkipPersistence()) return
    await activateTranscriptLease(getSessionId())
    this.ensureCurrentSessionFile()
    await this.appendEntry({
      type: ACTIVE_CONVERSATION_TIP_TYPE,
      sessionId: getSessionId() as UUID,
      tipUuid,
    })
  }

  async appendEntry(entry: Entry, sessionId: UUID = getSessionId() as UUID) {
    if (this.shouldSkipPersistence()) {
      return
    }

    const currentSessionId = getSessionId() as UUID
    const isCurrentSession = sessionId === currentSessionId

    let sessionFile: string
    if (isCurrentSession) {
      // Buffer until materializeSessionFile runs (first user/assistant message).
      if (this.sessionFile === null) {
        this.pendingEntries.push(entry)
        return
      }
      sessionFile = this.sessionFile
      assertActiveTranscriptLease(currentSessionId)
    } else {
      const existing = await this.getExistingSessionFile(sessionId)
      if (!existing) {
        logError(
          new Error(
            `appendEntry: session file not found for other session ${sessionId}`,
          ),
        )
        return
      }
      sessionFile = existing
    }

    // Only load current session messages if needed
    if (entry.type === 'summary') {
      // Summaries can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'custom-title') {
      // Custom titles can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'ai-title') {
      // AI titles can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'last-prompt') {
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'task-summary') {
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'tag') {
      // Tags can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'agent-name') {
      // Agent names can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'agent-color') {
      // Agent colors can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'agent-setting') {
      // Agent settings can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'pr-link') {
      // PR links can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'file-history-snapshot') {
      // File history snapshots can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'attribution-snapshot') {
      // Attribution snapshots can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'speculation-accept') {
      // Speculation accept entries can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'mode') {
      // Mode entries can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'worktree-state') {
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'content-replacement') {
      // Content replacement records can always be appended. Subagent records
      // go to the sidechain file (for AgentTool resume); main-thread
      // records go to the session file (for /resume).
      const targetFile = entry.agentId
        ? getAgentTranscriptPath(entry.agentId)
        : sessionFile
      void this.enqueueWrite(targetFile, entry)
    } else if (entry.type === 'marble-origami-commit') {
      // Always append. Commit order matters for restore (later commits may
      // reference earlier commits' summary messages), so these must be
      // written in the order received and read back sequentially.
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'marble-origami-snapshot') {
      // Always append. Last-wins on restore — later entries supersede.
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'deferred-continuation-result') {
      void this.enqueueWrite(sessionFile, entry)
    } else {
      const messageSet = await getSessionMessages(sessionId)
      if (entry.type === 'queue-operation') {
        // Queue operations are always appended to the session file
        void this.enqueueWrite(sessionFile, entry)
      } else if (!isTranscriptMessage(entry)) {
        // Restoring `messageQueueTypes.ts` un-`any`ed `Entry` and showed this
        // branch was reading `.uuid`, `.isSidechain` and `.agentId` off a union
        // that still admits subagent-spawned/terminal and thread-goal entries.
        // Unreachable today — those reach disk through `appendEntryToFile`
        // (`:452`, `:463`), never here — but the old code would not have failed
        // loudly if one arrived: `.uuid` is `undefined`, the first would write,
        // and every later one would dedup against `undefined` and be DROPPED.
        // Route it like any other non-transcript entry instead of assuming.
        void this.enqueueWrite(sessionFile, entry)
      } else {
        const isAgentSidechain =
          entry.isSidechain && entry.agentId !== undefined
        const targetFile = isAgentSidechain
          ? getAgentTranscriptPath(asAgentId(entry.agentId!))
          : sessionFile
        if (isAgentSidechain) {
          appendAutoModeCapabilityToPath(targetFile)
          if (entry.type === 'assistant') {
            const pending = this.pendingWorkerBlocks.get(entry.uuid)
            if (pending && pending.agentId === entry.agentId) {
              pending.queued = { filePath: targetFile, entry, serialized: false }
            }
          }
        }

        // For message entries, check if UUID already exists in current session.
        // Skip dedup for agent sidechain LOCAL writes — they go to a separate
        // file, and fork-inherited parent messages share UUIDs with the main
        // session transcript. Deduping against the main session's set would
        // drop them, leaving the persisted sidechain transcript incomplete
        // (resume-of-fork loads a 10KB file instead of the full 85KB inherited
        // context).
        //
        // The sidechain bypass applies ONLY to the local file write — remote
        // persistence (session-ingress) uses a single Last-Uuid chain per
        // sessionId, so re-POSTing a UUID it already has 409s and eventually
        // exhausts retries → gracefulShutdownSync(1). See inc-4718.
        const isNewUuid = !messageSet.has(entry.uuid)
        if (isAgentSidechain || isNewUuid) {
          // Enqueue write — appendToFile handles ENOENT by creating directories
          void this.enqueueWrite(targetFile, entry)

          if (!isAgentSidechain) {
            // messageSet is main-file-authoritative. Sidechain entries go to a
            // separate agent file — adding their UUIDs here causes recordTranscript
            // to skip them on the main thread (line ~1270), so the message is never
            // written to the main session file. The next main-thread message then
            // chains its parentUuid to a UUID that only exists in the agent file,
            // and --resume's buildConversationChain terminates at the dangling ref.
            // Same constraint for remote (inc-4718 above): sidechain persisting a
            // UUID the main thread hasn't written yet → 409 when main writes it.
            messageSet.add(entry.uuid)

            if (isTranscriptMessage(entry)) {
              await this.persistToRemote(sessionId, entry)
            }
          }
        }
      }
    }
  }

  /**
   * Loads the sessionFile variable.
   * Do not need to create session files until they are written to.
   */
  private ensureCurrentSessionFile(): string {
    if (this.sessionFile === null) {
      this.sessionFile = getTranscriptPath()
    }

    return this.sessionFile
  }

  /**
   * Returns the session file path if it exists, null otherwise.
   * Used for writing to sessions other than the current one.
   * Caches positive results so we only stat once per session.
   */
  private existingSessionFiles = new Map<string, string>()
  private async getExistingSessionFile(
    sessionId: UUID,
  ): Promise<string | null> {
    const cached = this.existingSessionFiles.get(sessionId)
    if (cached) return cached

    const targetFile = getTranscriptPathForSession(sessionId)
    try {
      await stat(targetFile)
      this.existingSessionFiles.set(sessionId, targetFile)
      return targetFile
    } catch (e) {
      if (isFsInaccessible(e)) return null
      throw e
    }
  }

  private async persistToRemote(sessionId: UUID, entry: TranscriptMessage) {
    if (isShuttingDown()) {
      return
    }

    // CCR v2 path: write as internal worker event
    if (this.internalEventWriter) {
      try {
        await this.internalEventWriter(
          'transcript',
          entry as unknown as Record<string, unknown>,
          {
            ...(isCompactBoundaryMessage(entry) && { isCompaction: true }),
            ...(entry.agentId && { agentId: entry.agentId }),
          },
        )
      } catch {
        logEvent('tengu_session_persistence_failed', {})
        logForDebugging('Failed to write transcript as internal event')
      }
      return
    }

    // v1 Session Ingress path
    if (
      !isEnvTruthy(process.env.ENABLE_SESSION_PERSISTENCE) ||
      !this.remoteIngressUrl
    ) {
      return
    }

    const success = await sessionIngress.appendSessionLog(
      sessionId,
      entry,
      this.remoteIngressUrl,
    )

    if (!success) {
      logEvent('tengu_session_persistence_failed', {})
      gracefulShutdownSync(1, 'other')
    }
  }

  setRemoteIngressUrl(url: string): void {
    this.remoteIngressUrl = url
    logForDebugging(`Remote persistence enabled with URL: ${url}`)
    if (url) {
      // If using CCR, don't delay messages by any more than 10ms.
      this.FLUSH_INTERVAL_MS = REMOTE_FLUSH_INTERVAL_MS
    }
  }

  setInternalEventWriter(writer: InternalEventWriter): void {
    this.internalEventWriter = writer
    logForDebugging(
      'CCR v2 internal event writer registered for transcript persistence',
    )
    // Use fast flush interval for CCR v2
    this.FLUSH_INTERVAL_MS = REMOTE_FLUSH_INTERVAL_MS
  }

  setInternalEventReader(reader: InternalEventReader): void {
    this.internalEventReader = reader
    logForDebugging(
      'CCR v2 internal event reader registered for session resume',
    )
  }

  setInternalSubagentEventReader(reader: InternalEventReader): void {
    this.internalSubagentEventReader = reader
    logForDebugging(
      'CCR v2 subagent event reader registered for session resume',
    )
  }

  getInternalEventReader(): InternalEventReader | null {
    return this.internalEventReader
  }

  getInternalSubagentEventReader(): InternalEventReader | null {
    return this.internalSubagentEventReader
  }
}

export type TeamInfo = {
  teamName?: string
  agentName?: string
}

// Filter out already-recorded messages before passing to insertMessageChain.
// Without this, after compaction messagesToKeep (same UUIDs as pre-compact
// messages) are dedup-skipped by appendEntry but still advance the parentUuid
// cursor in insertMessageChain, causing new messages to chain from pre-compact
// UUIDs instead of the post-compact summary — orphaning the compact boundary.
//
// `startingParentUuidHint`: used by useLogMessages to pass the parent from
// the previous incremental slice, avoiding an O(n) scan to rediscover it.
//
// Skip-tracking: already-recorded messages are tracked as the parent ONLY if
// they form a PREFIX (appear before any new message). This handles both cases:
//  - Growing-array callers (QueryEngine, queryHelpers, LocalMainSessionTask,
//    trajectory): recorded messages are always a prefix → tracked → correct
//    parent chain for new messages.
//  - Compaction (useLogMessages): new CB/summary appear FIRST, then recorded
//    messagesToKeep → not a prefix → not tracked → CB gets parentUuid=null
//    (correct: truncates --continue chain at compact boundary).
export async function recordTranscript(
  messages: Message[],
  teamInfo?: TeamInfo,
  startingParentUuidHint?: UUID,
  allMessages?: readonly Message[],
): Promise<UUID | null> {
  const cleanedMessages = cleanMessagesForLogging(messages, allMessages)
  const sessionId = getSessionId() as UUID
  const messageSet = await getSessionMessages(sessionId)
  const newMessages: typeof cleanedMessages = []
  let startingParentUuid: UUID | undefined = startingParentUuidHint
  let seenNewMessage = false
  let unseenRecovery = false
  for (const m of cleanedMessages) {
    // Historical growing arrays can contain a deferred recovery before already
    // persisted work. Prefix-only dedup would bypass that work on the next
    // append. Refuse before queuing any rows; preserve the separate compaction
    // contract, where a new boundary precedes already-recorded kept messages.
    if (isCompactBoundaryMessage(m)) unseenRecovery = false
    if (messageSet.has(m.uuid as UUID)) {
      if (unseenRecovery && isChainParticipant(m)) {
        throw new Error('Unsafe transcript append: deferred recovery precedes persisted work')
      }
      // Only track skipped messages that form a prefix. After compaction,
      // messagesToKeep appear AFTER new CB/summary, so this skips them.
      if (!seenNewMessage && isChainParticipant(m)) {
        startingParentUuid = m.uuid as UUID
      }
    } else {
      if (m.type === 'system' &&
        (m.subtype === 'transport_recovery' || m.subtype === 'api_error')) {
        unseenRecovery = true
      }
      newMessages.push(m)
      seenNewMessage = true
    }
  }
  if (newMessages.length > 0) {
    await getProject().insertMessageChain(
      newMessages,
      false,
      undefined,
      startingParentUuid,
      teamInfo,
    )
  }
  // insertMessageChain is deliberately a no-op when persistence is disabled.
  // Do not report its intended UUID as an acceptance receipt in that case.
  if (getOwnedTranscriptPath() === null) return null
  // Return the last ACTUALLY recorded chain-participant's UUID, OR the
  // prefix-tracked UUID if no new chain participants were recorded. This lets
  // callers (useLogMessages) maintain the correct parent chain even when the
  // slice is all-recorded (rewind, /resume scenarios where every message is
  // already in messageSet). Progress is skipped — it's written to the JSONL
  // but nothing chains TO it (see isChainParticipant).
  const lastRecorded = newMessages.findLast(isChainParticipant)
  return (lastRecorded?.uuid as UUID | undefined) ?? startingParentUuid ?? null
}

type PendingWorkerBlock = {
  agentId: AgentId
  queued?: { filePath: string; entry: Extract<TranscriptMessage, { type: 'assistant' }>; serialized: boolean }
}

export function trackWorkerTranscriptBlock(agentId: AgentId, message: AssistantMessage): () => void {
  return getProject().trackWorkerBlock(agentId, message)
}

export async function recordSidechainTranscript(
  messages: Message[],
  agentId?: string,
  startingParentUuid?: UUID | null,
) {
  await getProject().insertMessageChain(
    cleanMessagesForLogging(messages),
    true,
    agentId,
    startingParentUuid,
  )
}

export async function recordQueueOperation(queueOp: QueueOperationMessage) {
  await getProject().insertQueueOperation(queueOp)
}

export async function recordQuestionLifecycle(entry: import('./pendingQuestions.js').QuestionJournalEntry): Promise<void> {
  await getProject().insertQuestionLifecycle(entry)
  await flushCurrentTranscriptDurably()
}

/**
 * Remove a message from the transcript by UUID.
 * Used when a tombstone is received for an orphaned message.
 */
export async function removeTranscriptMessage(targetUuid: UUID): Promise<void> {
  await getProject().removeMessageByUuid(targetUuid)
}

export async function recordFileHistorySnapshot(
  messageId: UUID,
  snapshot: FileHistorySnapshot,
  isSnapshotUpdate: boolean,
) {
  await getProject().insertFileHistorySnapshot(
    messageId,
    snapshot,
    isSnapshotUpdate,
  )
}

export async function recordAttributionSnapshot(
  snapshot: AttributionSnapshotMessage,
) {
  await getProject().insertAttributionSnapshot(snapshot)
}

export async function recordContentReplacement(
  replacements: ContentReplacementRecord[],
  agentId?: AgentId,
) {
  await getProject().insertContentReplacement(replacements, agentId)
}

/**
 * Reset the session file pointer after switchSession/regenerateSessionId.
 * The new file is created lazily on the first user/assistant message.
 */
export async function resetSessionFilePointer() {
  getProject().resetSessionFile()
}

/**
 * Adopt the existing session file after --continue/--resume (non-fork).
 * Call after switchSession + resetSessionFilePointer + restoreSessionMetadata:
 * getTranscriptPath() now derives the resumed file's path from the switched
 * sessionId, and the cache holds the final metadata (--name title, resumed
 * mode/tag/agent).
 *
 * Setting sessionFile here — instead of waiting for materializeSessionFile
 * on the first user message — lets the exit cleanup handler's
 * reAppendSessionMetadata run (it bails when sessionFile is null). Without
 * this, `-c -n foo` + quit-before-message drops the title on the floor:
 * the in-memory cache is correct but never written. The resumed file
 * already exists on disk (we loaded from it), so this can't create an
 * orphan the way a fresh --name session would.
 *
 * skipTitleRefresh: restoreSessionMetadata populated the cache from the
 * same disk read microseconds ago, so refreshing from the tail here is a
 * no-op — unless --name was used, in which case it would clobber the fresh
 * CLI title with the stale disk value. After this write, disk == cache and
 * later calls (compaction, exit cleanup) absorb SDK writes normally.
 */
export function adoptResumedSessionFile(): void {
  const project = getProject()
  project.sessionFile = getTranscriptPath()
  project.reAppendSessionMetadata(true)
}

/**
 * Append a context-collapse commit entry to the transcript. One entry per
 * commit, in commit order. On resume these are collected into an ordered
 * array and handed to restoreFromEntries() which rebuilds the commit log.
 */
export async function recordContextCollapseCommit(commit: {
  collapseId: string
  summaryUuid: string
  summaryContent: string
  summary: string
  firstArchivedUuid: string
  lastArchivedUuid: string
}): Promise<void> {
  const sessionId = getSessionId() as UUID
  if (!sessionId) return
  await getProject().appendEntry({
    type: 'marble-origami-commit',
    sessionId,
    ...commit,
  })
}

/**
 * Snapshot the staged queue + spawn state. Written after each ctx-agent
 * spawn resolves (when staged contents may have changed). Last-wins on
 * restore — the loader keeps only the most recent snapshot entry.
 */
export async function recordContextCollapseSnapshot(snapshot: {
  staged: Array<{
    startUuid: string
    endUuid: string
    summary: string
    risk: number
    stagedAt: number
  }>
  armed: boolean
  lastSpawnTokens: number
}): Promise<void> {
  const sessionId = getSessionId() as UUID
  if (!sessionId) return
  await getProject().appendEntry({
    type: 'marble-origami-snapshot',
    sessionId,
    ...snapshot,
  })
}

export async function flushSessionStorage(): Promise<void> {
  await getProject().flush()
}

export async function markActiveConversationTip(
  tipUuid: UUID | null,
): Promise<void> {
  await getProject().markActiveConversationTip(tipUuid)
  await flushCurrentTranscriptDurably()
}

const DEFERRED_CONTINUATION_RESULT_OUTCOMES = new Set<
  DeferredContinuationResultEntryV1['outcome']
>([
  'completed',
  'quota_exhausted',
  'account_recovery',
  'transient_network',
  'ambiguous_rate_limit',
  'permission_required',
  'context_window',
  'max_turns',
  'max_budget',
  'session_restore',
  'aborted',
  'unknown',
])

export async function recordDeferredContinuationResult(
  entry: DeferredContinuationResultEntryV1,
): Promise<void> {
  const keys = Object.keys(entry).sort()
  if (
    keys.join(',') !==
      'attemptUuid,observedAt,outcome,sessionId,type,version' ||
    entry.type !== 'deferred-continuation-result' ||
    entry.version !== 1 ||
    entry.sessionId !== getSessionId() ||
    !validateUuid(entry.attemptUuid) ||
    !DEFERRED_CONTINUATION_RESULT_OUTCOMES.has(entry.outcome) ||
    !Number.isFinite(entry.observedAt) ||
    entry.observedAt < 0
  ) {
    throw new Error('Invalid deferred continuation result entry')
  }
  await getProject().appendEntry(entry)
}

export async function flushCurrentTranscriptDurably(
  expectedUuid?: string,
): Promise<void> {
  await flushSessionStorage()
  // Resolve through the owned path, not getTranscriptPath(): under
  // `cleanupPeriodDays: 0` / `--no-session-persistence` no `.jsonl` is ever
  // created, so deriving a path from the session id and opening it raised a
  // bare ENOENT at the deferred-continuation callsites. Nothing was written,
  // so there is nothing to make durable.
  const transcriptPath = getOwnedTranscriptPath()
  if (transcriptPath === null) {
    if (expectedUuid) throw new Error('Expected transcript UUID has no owned transcript')
    return
  }
  await withTranscriptReadGuard(transcriptPath, async () => {
  const handle = await fsOpen(
    transcriptPath,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
  )
  try {
    if (expectedUuid) {
      const info = await handle.stat({ bigint: true })
      const cached = await extendCompactedReceiptIndex(transcriptPath, getSessionId(), handle, info)
      if (!cached?.appendedUuids.has(expectedUuid)) {
        const loaded = await loadTranscriptFile(transcriptPath, {
          keepAllLeaves: true, strict: true, prefixBytes: Number(info.size),
        })
        if (loaded.sourceTruncated || !loaded.messages.has(expectedUuid as UUID)) {
          throw new Error('Deferred continuation UUID is not durable')
        }
      }
    }
    // The final sync must follow observation of the expected record. A sync
    // before the read cannot certify bytes appended while that read starts.
    await handle.sync()
  } finally {
    await handle.close()
  }
  const parent = await fsOpen(dirname(transcriptPath), fsConstants.O_RDONLY)
  try {
    await parent.sync()
  } finally {
    await parent.close()
  }
  })
}

type CompactedReceiptIndex = {
  path: string
  sessionId: string
  leafPruning: boolean
  matchesFile: (version: BigIntStats) => boolean
  offset: number
  sources: Set<string>
  knownUuids: Set<string>
  appendedUuids: Set<string>
  relinkAnchors: Set<string>
  tip: string
  tail: string
  competingLeafTime: number
}

let compactedReceiptIndex: CompactedReceiptIndex | undefined
const MAX_RECEIPT_INDEX_APPEND_BYTES = 2 * 1024 * 1024
const usesReceiptLeafPruning = () => getFeatureValue_CACHED_MAY_BE_STALE('tengu_pebble_leaf_prune', false)

/** Reuse the archive proof only across a small, validated extension of the same branch. */
async function extendCompactedReceiptIndex(
  path: string,
  sessionId: string,
  handle: FileHandle,
  info: BigIntStats,
): Promise<CompactedReceiptIndex | undefined> {
  const cached = compactedReceiptIndex
  if (!cached || cached.path !== path || cached.sessionId !== sessionId ||
      cached.leafPruning !== usesReceiptLeafPruning() || !cached.matchesFile(info)) return
  const size = Number(info.size)
  const appendedBytes = size - cached.offset
  if (!appendedBytes) return cached
  if (appendedBytes < 0 || appendedBytes > MAX_RECEIPT_INDEX_APPEND_BYTES) return
  const tailBuffer = Buffer.allocUnsafe(appendedBytes)
  let read = 0
  while (read < appendedBytes) {
    const { bytesRead } = await handle.read(tailBuffer, read, appendedBytes - read, cached.offset + read)
    if (!bytesRead) return
    read += bytesRead
  }
  if (tailBuffer.at(-1) !== 10 || !sameTranscriptFileVersion(info, await handle.stat({ bigint: true })) ||
      cached.leafPruning !== usesReceiptLeafPruning()) return

  let { tip, tail } = cached
  const added = new Set<string>()
  const newMessageUuids = new Set<string>()
  try {
    for (const line of tailBuffer.toString('utf8').split('\n')) {
      if (!line.trim()) continue
      const entry = JSON.parse(line) as Entry
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          isLegacyProgressEntry(entry) || entry.type === ACTIVE_CONVERSATION_TIP_TYPE || 'snipMetadata' in entry) return
      if (!isTranscriptMessage(entry)) continue
      const uuid = validateUuid(entry.uuid)
      if (!uuid || cached.knownUuids.has(uuid) || added.has(uuid) || isCompactBoundaryMessage(entry)) return
      added.add(uuid)
      // Detached system diagnostics have no effect on conversation selection.
      if (entry.type === 'system' && entry.parentUuid === undefined) continue
      if (entry.sessionId !== sessionId || entry.isSidechain ||
          (entry.parentUuid && cached.relinkAnchors.has(entry.parentUuid)) ||
          (entry.parentUuid !== tail && entry.parentUuid !== tip)) return
      tail = uuid
      if (entry.type === 'assistant' || entry.type === 'user') {
        const content = entry.message?.content
        if (Array.isArray(content) ? content.some(block => !block) : entry.type === 'assistant' || typeof content !== 'string') return
        const time = Date.parse(entry.timestamp)
        // Legacy selection breaks timestamp ties by insertion order. When a
        // child supersedes this tip, a tied sibling leaf could become active.
        if (!Number.isFinite(time) || time <= cached.competingLeafTime) return
        tip = uuid
      }
      newMessageUuids.add(uuid)
    }
  } catch {
    return
  }
  for (const uuid of added) cached.knownUuids.add(uuid)
  for (const uuid of newMessageUuids) cached.appendedUuids.add(uuid)
  Object.assign(cached, { offset: size, tip, tail })
  return cached
}

/** Recover a late tool result's owner through compaction on the active branch only. */
export async function hasCompactedToolReceiptSource(sourceUuid: UUID): Promise<boolean> {
  const sessionId = getSessionId()
  await flushSessionStorage()
  const path = getOwnedTranscriptPath()
  if (!path) return false
  return withTranscriptReadGuard(path, async () => {
    const handle = await fsOpen(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    try {
      const info = await handle.stat({ bigint: true })
      const cached = await extendCompactedReceiptIndex(path, sessionId, handle, info)
      if (cached) return cached.sources.has(sourceUuid)

      const leafPruning = usesReceiptLeafPruning()
      const loaded = await loadTranscriptFile(path, { keepAllLeaves: true, keepCompactedHistory: true, strict: true })
      if (loaded.sourceTruncated) return false
      const { tip } = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
      const seen = new Set<string>()
      const sources = new Set<string>()
      let cursor: TranscriptMessage | undefined = tip ?? undefined
      let crossedCompaction = false
      while (cursor && cursor.sessionId === sessionId && !cursor.isSidechain && !seen.has(cursor.uuid)) {
        if (crossedCompaction && cursor.type === 'assistant' && cursor.message.content.some(block => block.type === 'tool_use')) {
          sources.add(cursor.uuid)
        }
        seen.add(cursor.uuid)
        const compactBoundary = isCompactBoundaryMessage(cursor)
        crossedCompaction ||= compactBoundary
        const parent = cursor.parentUuid ?? (compactBoundary ? cursor.logicalParentUuid : undefined)
        cursor = parent ? loaded.messages.get(parent) : undefined
      }
      if (crossedCompaction && leafPruning === usesReceiptLeafPruning() && tip && Number.isFinite(Date.parse(tip.timestamp)) &&
          ![...loaded.messages.values()].some(row => 'snipMetadata' in row)) {
        const size = Number(info.size)
        const last = Buffer.allocUnsafe(1)
        if (size && (await handle.read(last, 0, 1, size - 1)).bytesRead === 1 && last[0] === 10 &&
            sameTranscriptFileVersion(info, await handle.stat({ bigint: true }))) {
          const knownUuids = new Set<string>(loaded.messages.keys())
          for (const uuid of loaded.legacyProgressUuids ?? []) knownUuids.add(uuid)
          const relinkAnchors = new Set<string>()
          const explicitlySelected = loaded.activeConversationTip?.tipUuid === tip.uuid &&
            loaded.activeConversationTip.sessionId === tip.sessionId
          let competingLeafTime = -Infinity
          for (const row of loaded.messages.values()) {
            if (row.parentUuid) knownUuids.add(row.parentUuid)
            if (row.logicalParentUuid) knownUuids.add(row.logicalParentUuid)
            if (!explicitlySelected && !row.isSidechain && row.uuid !== tip.uuid && loaded.leafUuids.has(row.uuid as UUID)) {
              const time = Date.parse(row.timestamp)
              if (Number.isFinite(time)) competingLeafTime = Math.max(competingLeafTime, time)
            }
            if (!isCompactBoundaryMessage(row)) continue
            // The display reader can reparent new children of an old anchor.
            // Also reserve endpoints so appends cannot repair an old missing segment.
            const explicitSegment = resolvePreservedSegment(row)
            for (const segment of [explicitSegment, row.compactMetadata?.preservedSegment]) {
              if (!segment) continue
              relinkAnchors.add(segment.anchorUuid)
              knownUuids.add(segment.anchorUuid)
              knownUuids.add(segment.headUuid)
              knownUuids.add(segment.tailUuid)
            }
            for (const uuid of explicitSegment?.durableUuids ?? []) knownUuids.add(uuid)
          }
          compactedReceiptIndex = { path, sessionId, leafPruning, offset: size, sources, knownUuids, appendedUuids: new Set(),
            relinkAnchors, tip: tip.uuid, tail: tip.uuid, competingLeafTime, matchesFile: watchTranscriptAppends(path, info) }
        }
      }
      return sources.has(sourceUuid)
    } finally {
      await handle.close()
    }
  })
}

/** Verify the live chain, not UUIDs left behind by rewind or tombstones. */
export async function verifyHandoffTranscriptDurably(
  expected: { tip_uuid: string; tool_use_id: string; exchange_uuids: string[] },
): Promise<import('../app-runtime/handoff.js').HandoffBoundary> {
  await flushCurrentTranscriptDurably()
  const transcriptPath = getOwnedTranscriptPath()
  if (!transcriptPath) throw new Error('Workspace handoff requires persisted conversation ownership')
  const loaded = await loadTranscriptFile(transcriptPath, { keepAllLeaves: true })
  if (loaded.sourceTruncated) throw new Error('Workspace handoff transcript is incomplete')
  const active = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  if (active.tip?.uuid !== expected.tip_uuid || active.sessionId !== getSessionId()) {
    throw new Error('Workspace handoff transcript boundary is no longer active')
  }
  const activeUuids = new Set(active.messages.map(m => m.uuid))
  if (!expected.exchange_uuids.length || expected.exchange_uuids.some(uuid => !activeUuids.has(uuid))) {
    throw new Error('Workspace handoff exchange is not in the active conversation')
  }
  const uses = new Set<string>()
  const results = new Set<string>()
  let sawHandoff = false
  for (const message of active.messages) {
    if (!expected.exchange_uuids.includes(message.uuid) || !('message' in message) || !Array.isArray(message.message.content)) continue
    for (const block of message.message.content) {
      if (block.type === 'tool_use') {
        if (uses.has(block.id)) throw new Error('Duplicate handoff tool call')
        uses.add(block.id)
      } else if (block.type === 'tool_result') {
        if (!uses.has(block.tool_use_id) || results.has(block.tool_use_id)) throw new Error('Invalid handoff tool result')
        results.add(block.tool_use_id)
        if (block.tool_use_id === expected.tool_use_id && block.is_error !== true) sawHandoff = true
      }
    }
  }
  if (!sawHandoff || uses.size !== results.size) throw new Error('Workspace handoff exchange is incomplete')
  return { tip_uuid: expected.tip_uuid, tool_use_id: expected.tool_use_id }
}

function loggedResumeRows(messages: Message[]): Message[] {
  return cleanMessagesForLogging(messages).map(message => {
    if (message.type !== 'system' || message.subtype !== 'api_error') return message
    // The existing JSONL writer serializes SDK APIError/Error/Headers objects
    // in these two fields to their enumerable JSON representation. Apply that
    // exact logging transform before canonicalization; message content and all
    // other fields still reject non-JSON values.
    const jsonErrorField = (value: unknown) => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
    const fields = message as typeof message & { error?: unknown; cause?: unknown }
    return { ...message, error: jsonErrorField(fields.error), cause: jsonErrorField(fields.cause) }
  })
}

/** Checkpoint intent uses logging transforms and the normal active selection.
 * Trailing non-user/assistant rows do not anchor resume and are excluded.
 */
export function intendedResumeProjection(messages: Message[]): Message[] {
  const logged = loggedResumeRows(messages)
  const end = logged.findLastIndex(message => message.type === 'user' || message.type === 'assistant')
  return logged.slice(0, end + 1)
}

async function hashTranscriptPrefix(path: string, prefixBytes: number): Promise<string> {
  const handle = await fsOpen(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size < prefixBytes) throw new Error('Transcript prefix is unavailable')
    const hash = createHash('sha256')
    const chunk = Buffer.alloc(64 * 1024)
    for (let offset = 0; offset < prefixBytes;) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, prefixBytes - offset), offset)
      if (!bytesRead) throw new Error('Incomplete transcript prefix')
      hash.update(chunk.subarray(0, bytesRead))
      offset += bytesRead
    }
    return hash.digest('hex')
  } finally { await handle.close() }
}

export async function verifyResumeCheckpoint(checkpoint: ResumeCheckpoint, transcriptPath = getOwnedTranscriptPath(), expectedSessionId: string = getSessionId()): Promise<void> {
  if (!isResumeCheckpoint(checkpoint)) throw new Error('Invalid resume checkpoint')
  if (!transcriptPath) throw new Error('Persisted conversation ownership is required')
  if (await hashTranscriptPrefix(transcriptPath, checkpoint.prefixBytes) !== checkpoint.prefixSha256) {
    throw new Error('Transcript prefix digest differs')
  }
  const loaded = await loadTranscriptFile(transcriptPath, { keepAllLeaves: true, prefixBytes: checkpoint.prefixBytes, strict: true })
  const active = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  const messageCount = checkpoint.version === 1 ? active.messages.length : resumeProjectionV2(active.messages).length
  const projectionSha256 = checkpoint.version === 1 ? resumeProjectionSha256(active.messages) : resumeProjectionV2Sha256(active.messages)
  if (loaded.sourceTruncated || active.sessionId !== expectedSessionId || active.tip?.uuid !== checkpoint.activeTipUuid ||
    messageCount !== checkpoint.messageCount || projectionSha256 !== checkpoint.projectionSha256) {
    throw new Error('Transcript resume projection differs')
  }
}

/** Must run after ownership and before resume hooks or adoption metadata. */
export async function prepareOwnedTranscriptForResume(sessionId: string, path = getTranscriptPathForSession(sessionId)): Promise<TailRecoveryState> {
  if (isSessionPersistenceDisabled()) throw new Error('Transcript recovery is unavailable while session persistence is disabled')
  const result = await prepareOwnedTranscriptTail(path, sessionId, {
    verifyCheckpoint: checkpoint => verifyResumeCheckpoint(checkpoint, path, sessionId),
    validateRetained: async prefixBytes => {
      const loaded = await loadTranscriptFile(path, { keepAllLeaves: true, strict: true, prefixBytes })
      const active = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
      if (loaded.sourceTruncated || active.sessionId !== sessionId || !active.tip || !active.messages.length ||
        active.messages.some(message => message.parentUuid && !loaded.messages.has(message.parentUuid))) {
        throw new Error('An intact retained conversation could not be established')
      }
      return active.tip.uuid
    },
  })
  if (result) clearSessionMessagesCache()
  return result
}

/** Explicit replacement may discard duplicate emissions, never unique or conflicting
 * retained work. This read creates no checkpoint and never repairs the archive. */
export async function verifyWorkspaceRecoveryArchive(messages: Message[]): Promise<void> {
  assertActiveTranscriptLease(getSessionId())
  await flushCurrentTranscriptDurably()
  const path = getOwnedTranscriptPath()
  if (!path) throw new Error('Recovery requires transcript ownership')
  const loaded = await loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
  const active = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  if (loaded.sourceTruncated || active.sessionId !== getSessionId() || !active.tip || !active.messages.length ||
      active.messages.some(message => message.parentUuid && !loaded.messages.has(message.parentUuid))) throw new Error('Recovery history is incomplete')
  preflightResumeIdentities(active.messages)
  const archived = new Map(resumeProjectionV1(active.messages).map((row, index) => {
    const message = row as Record<string, unknown>
    return [message.uuid, { content: canonicalResumeJson(row), index }]
  }))
  const seen = new Set<string>()
  let previousIndex = -1
  for (const message of loggedResumeRows(messages)) {
    preflightResumeIdentities([message])
    const stored = archived.get(message.uuid)
    if (!stored || stored.content !== canonicalResumeJson(resumeProjectionV1([message])[0])) throw new Error('Recovery would discard retained work')
    if (!seen.has(message.uuid)) {
      if (stored.index <= previousIndex) throw new Error('Recovery retained message order differs')
      previousIndex = stored.index
      seen.add(message.uuid)
    }
  }
}

export async function sealResumeCheckpoint(expectedResumeProjection: Message[]): Promise<ResumeCheckpointV2> {
  assertActiveTranscriptLease(getSessionId())
  const expected = intendedResumeProjection(expectedResumeProjection)
  // Capture independently retained engine state before inspecting the file.
  const intended = JSON.parse(canonicalResumeJson(resumeProjectionV1(expected))) as Message[]
  preflightResumeIdentities(intended)
  const tip = expected.at(-1)
  if (!tip || (tip.type !== 'user' && tip.type !== 'assistant')) throw new Error('Resume checkpoint has no active tip')
  await flushCurrentTranscriptDurably()
  const path = getOwnedTranscriptPath()
  if (!path) throw new Error('Persisted conversation ownership is required')
  const before = await loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
  const updates: TranscriptMessage[] = []
  for (const message of expected) {
    if (message.type !== 'assistant') continue
    const persisted = before.messages.get(message.uuid as UUID)
    if (!persisted || persisted.type !== 'assistant') throw new Error('Assistant message was not persisted')
    const withoutFinalMetadata = (value: unknown) => {
      const projected = resumeProjectionV1([value])[0] as Record<string, unknown>
      const body = { ...(projected.message as Record<string, unknown>) }
      delete body.usage; delete body.stop_reason; delete body.stop_sequence
      return { ...projected, message: body }
    }
    if (canonicalResumeJson(withoutFinalMetadata(message)) !== canonicalResumeJson(withoutFinalMetadata(persisted))) {
      throw new Error('Persisted assistant content differs')
    }
    if (resumeProjectionSha256([message]) !== resumeProjectionSha256([persisted])) {
      // The provider mutates these fields after streamed blocks are emitted.
      // Preserve the stored topology and content while publishing their final values.
      updates.push({ ...persisted, message: { ...persisted.message,
        usage: message.message.usage, stop_reason: message.message.stop_reason,
        stop_sequence: message.message.stop_sequence } })
    }
  }
  if (updates.length) await getProject().appendFinalizedAssistantMetadata(updates)
  await markActiveConversationTip(tip.uuid as UUID)
  await flushCurrentTranscriptDurably()
  return withTranscriptReadGuard(path, async () => {
  const info = await stat(path)
  const prefixSha256 = await hashTranscriptPrefix(path, info.size)
  const loaded = await loadTranscriptFile(path, { keepAllLeaves: true, strict: true, prefixBytes: info.size })
  const active = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  if (loaded.sourceTruncated || active.sessionId !== getSessionId() || active.tip?.uuid !== tip.uuid) {
    throw new Error('Transcript resume projection differs')
  }
  let proof: ReturnType<typeof verifyResumeProjectionV2>
  try { proof = verifyResumeProjectionV2(intended, active.messages) }
  catch (cause) { throw new Error('Transcript resume projection differs', { cause }) }
  const checkpoint: ResumeCheckpointV2 = { version: 2, prefixBytes: info.size,
    prefixSha256, activeTipUuid: tip.uuid, ...proof }
  await verifyResumeCheckpoint(checkpoint, path)
  const handle = await fsOpen(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  try { await handle.sync() } finally { await handle.close() }
  return checkpoint
  })
}

/** Used for trusted outcomes and genuine-user reconciliation admission. */
export async function verifyActiveTranscriptTipDurably(tipUuid: string, requiredUserInputUuid?: string): Promise<void> {
  await flushCurrentTranscriptDurably()
  const transcriptPath = getOwnedTranscriptPath()
  if (!transcriptPath) throw new Error('Persisted conversation ownership is required')
  const loaded = await loadTranscriptFile(transcriptPath, { keepAllLeaves: true })
  const active = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  if (loaded.sourceTruncated || active.tip?.uuid !== tipUuid || active.sessionId !== getSessionId()) {
    throw new Error('Trusted outcome is not the durable active transcript tip')
  }
  if (requiredUserInputUuid) {
    const input = active.messages.find(message => message.uuid === requiredUserInputUuid)
    if (input?.type !== 'user' || input.isMeta || input.origin || input.isVirtual ||
      input.sourceToolAssistantUUID || input.toolUseResult !== undefined ||
      (Array.isArray(input.message.content) && input.message.content.some(block => block.type === 'tool_result'))) {
      throw new Error('Workspace reconciliation input is not in the durable active conversation')
    }
  }
}

export async function findHandoffOutcomeInActiveTranscript(operationId: string): Promise<{
  outcome: import('../app-runtime/handoff.js').HandoffTerminalOutcome
  messages: Message[]
} | null> {
  const transcriptPath = getOwnedTranscriptPath()
  if (!transcriptPath) return null
  await flushCurrentTranscriptDurably()
  const loaded = await loadTranscriptFile(transcriptPath, { keepAllLeaves: true })
  if (loaded.sourceTruncated) throw new Error('Handoff outcome history is incomplete')
  const active = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  const { readHandoffOutcomeData, isHandoffTerminalPrompt } = await import('../app-runtime/handoff.js')
  for (let index = active.messages.length - 1; index >= 0; index--) {
    const display = active.messages[index]!
    if (display.type !== 'system' || display.subtype !== 'workspace_handoff_outcome') continue
    const data = readHandoffOutcomeData(display.data)
    if (data?.operationId !== operationId) continue
    const context = active.messages[index + 1]
    if (context?.type !== 'user' || !context.isMeta || !isHandoffTerminalPrompt(context.message.content, data.outcome)) {
      throw new Error('Handoff outcome exchange is incomplete')
    }
    return { outcome: data.outcome, messages: [display, context] }
  }
  return null
}

export async function hydrateRemoteSession(
  sessionId: string,
  ingressUrl: string,
): Promise<boolean> {
  return withTranscriptHydrationLease(sessionId, async assertHealthy => {
    switchSession(asSessionId(sessionId))

    const project = getProject()

    try {
      const remoteLogs =
        (await sessionIngress.getSessionLogs(sessionId, ingressUrl)) || []

      // Ensure the project directory and session file exist
      const projectDir = getProjectDir(getOriginalCwd())
      await mkdir(projectDir, { recursive: true, mode: 0o700 })

      const sessionFile = getTranscriptPathForSession(sessionId)

      // Replace only a private regular target while lease ownership is current.
      const content = remoteLogs.map(e => jsonStringify(e) + '\n').join('')
      await withTranscriptAppendGuard(sessionFile, async () => replacePrivateTranscriptWithinGuard(sessionFile, content, assertHealthy))

      logForDebugging(`Hydrated ${remoteLogs.length} entries from remote`)
      return remoteLogs.length > 0
    } catch (error) {
      logForDebugging(`Error hydrating session from remote: ${error}`)
      logForDiagnosticsNoPII('error', 'hydrate_remote_session_fail')
      return false
    } finally {
      // Set remote ingress URL after hydrating the remote session
      // to ensure we've always synced with the remote session
      // prior to enabling persistence
      project.setRemoteIngressUrl(ingressUrl)
    }
  })
}

/**
 * Hydrate session state from CCR v2 internal events.
 * Fetches foreground and subagent events via the registered readers,
 * extracts transcript entries from payloads, and writes them to the
 * local transcript files (main + per-agent).
 * The server handles compaction filtering — it returns events starting
 * from the latest compaction boundary.
 */
export async function hydrateFromCCRv2InternalEvents(
  sessionId: string,
): Promise<boolean> {
  return withTranscriptHydrationLease(sessionId, async assertHealthy => {
    const startMs = Date.now()
    switchSession(asSessionId(sessionId))

    const project = getProject()
    const reader = project.getInternalEventReader()
    if (!reader) {
      logForDebugging('No internal event reader registered for CCR v2 resume')
      return false
    }

    try {
      // Fetch foreground events
      const events = await reader()
      if (!events) {
        logForDebugging('Failed to read internal events for resume')
        logForDiagnosticsNoPII('error', 'hydrate_ccr_v2_read_fail')
        return false
      }

      const projectDir = getProjectDir(getOriginalCwd())
      await mkdir(projectDir, { recursive: true, mode: 0o700 })

      // Write foreground transcript
      const sessionFile = getTranscriptPathForSession(sessionId)
      const fgContent = events.map(e => jsonStringify(e.payload) + '\n').join('')
      await withTranscriptAppendGuard(sessionFile, async () => replacePrivateTranscriptWithinGuard(sessionFile, fgContent, assertHealthy))

      logForDebugging(
        `Hydrated ${events.length} foreground entries from CCR v2 internal events`,
      )

      // Fetch and write subagent events
      let subagentEventCount = 0
      const subagentReader = project.getInternalSubagentEventReader()
      if (subagentReader) {
        const subagentEvents = await subagentReader()
        if (subagentEvents && subagentEvents.length > 0) {
          subagentEventCount = subagentEvents.length
          // Group by agent_id
          const byAgent = new Map<string, Record<string, unknown>[]>()
          for (const e of subagentEvents) {
            const agentId = e.agent_id || ''
            if (!agentId) continue
            let list = byAgent.get(agentId)
            if (!list) {
              list = []
              byAgent.set(agentId, list)
            }
            list.push(e.payload)
          }

          // Write each agent's transcript to its own file
          for (const [agentId, entries] of byAgent) {
            const agentFile = getAgentTranscriptPath(asAgentId(agentId))
            await mkdir(dirname(agentFile), { recursive: true, mode: 0o700 })
            const agentContent = entries
              .map(p => jsonStringify(p) + '\n')
              .join('')
            await withTranscriptAppendGuard(agentFile, async () => replacePrivateTranscriptWithinGuard(agentFile, agentContent, assertHealthy))
          }

          logForDebugging(
            `Hydrated ${subagentEvents.length} subagent entries across ${byAgent.size} agents`,
          )
        }
      }

      logForDiagnosticsNoPII('info', 'hydrate_ccr_v2_completed', {
        duration_ms: Date.now() - startMs,
        event_count: events.length,
        subagent_event_count: subagentEventCount,
      })
      return events.length > 0
    } catch (error) {
      // Re-throw epoch mismatch so the worker doesn't race against gracefulShutdown
      if (
        error instanceof Error &&
        error.message === 'CCRClient: Epoch mismatch (409)'
      ) {
        throw error
      }
      logForDebugging(`Error hydrating session from CCR v2: ${error}`)
      logForDiagnosticsNoPII('error', 'hydrate_ccr_v2_fail')
      return false
    }
  })
}

function extractFirstPrompt(transcript: TranscriptMessage[]): string {
  const textContent = getFirstMeaningfulUserMessageTextContent(transcript)
  if (textContent) {
    let result = textContent.replace(/\n/g, ' ').trim()

    // Store a reasonably long version for display-time truncation
    // The actual truncation will be applied at display time based on terminal width
    if (result.length > 200) {
      result = result.slice(0, 200).trim() + '…'
    }

    return result
  }

  return 'No prompt'
}

/**
 * Gets the last user message that was processed (i.e., before any non-user message appears).
 * Used to determine if a session has valid user interaction.
 */
export function getFirstMeaningfulUserMessageTextContent<T extends Message>(
  transcript: T[],
): string | undefined {
  for (const msg of transcript) {
    if (msg.type !== 'user' || msg.isMeta) continue
    // Skip compact summary messages - they should not be treated as the first prompt
    if ('isCompactSummary' in msg && msg.isCompactSummary) continue

    const content = msg.message?.content
    if (!content) continue

    // Collect all text values. For array content (common in VS Code where
    // IDE metadata tags come before the user's actual prompt), iterate all
    // text blocks so we don't miss the real prompt hidden behind
    // <ide_selection>/<ide_opened_file> blocks.
    const texts: string[] = []
    if (typeof content === 'string') {
      texts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'text' && block.text) {
          texts.push(block.text)
        }
      }
    }

    for (const textContent of texts) {
      if (!textContent) continue

      const commandNameTag = extractTag(textContent, COMMAND_NAME_TAG)
      if (commandNameTag) {
        const commandName = commandNameTag.replace(/^\//, '')

        // If it's a built-in command, then it's unlikely to provide
        // meaningful context (e.g. `/model sonnet`)
        if (builtInCommandNames().has(commandName)) {
          continue
        } else {
          // Otherwise, for custom commands, then keep it only if it has
          // arguments (e.g. `/review reticulate splines`)
          const commandArgs = extractTag(textContent, 'command-args')?.trim()
          if (!commandArgs) {
            continue
          }
          // Return clean formatted command instead of raw XML
          return `${commandNameTag} ${commandArgs}`
        }
      }

      // Format bash input with ! prefix (as user typed it). Checked before
      // the generic XML skip so bash-mode sessions get a meaningful title.
      const bashInput = extractTag(textContent, 'bash-input')
      if (bashInput) {
        return `! ${bashInput}`
      }

      // Skip non-meaningful messages (local command output, hook output,
      // autonomous tick prompts, task notifications, pure IDE metadata tags)
      if (SKIP_FIRST_PROMPT_PATTERN.test(textContent)) {
        continue
      }

      return textContent
    }
  }
  return undefined
}

export function removeExtraFields(
  transcript: TranscriptMessage[],
): SerializedMessage[] {
  return transcript.map(m => {
    const { isSidechain, parentUuid, ...serializedMessage } = m
    return serializedMessage
  })
}

/**
 * Splice the preserved segment back into the chain after compaction.
 *
 * Preserved messages exist in the JSONL with their ORIGINAL pre-compact
 * parentUuids (recordTranscript dedup-skipped them — can't rewrite).
 * The internal chain (keep[i+1]→keep[i]) is intact; only endpoints need
 * patching: head→anchor, and anchor's other children→tail. Anchor is the
 * last summary for suffix-preserving, boundary itself for prefix-preserving.
 *
 * Only the LAST seg-boundary is relinked — earlier segs were summarized
 * into it. Everything physically before the absolute-last boundary (except
 * preservedUuids) is deleted, which handles all multi-boundary shapes
 * without special-casing.
 *
 * Mutates the Map in place.
 */
type ResolvedPreservedSegment = {
  headUuid: UUID
  anchorUuid: UUID
  tailUuid: UUID
  /** Present only on boundaries written with explicit preserved membership. */
  durableUuids?: readonly UUID[]
}

/**
 * Explicit `preservedMessages` wins over the legacy `preservedSegment`, which
 * boundaries written before that field carry alone. Endpoints come from the
 * durable list so a non-persisted head cannot name a UUID that never reached
 * the transcript.
 */
function resolvePreservedSegment(
  entry: SystemCompactBoundaryMessage,
): ResolvedPreservedSegment | undefined {
  const explicit = entry.compactMetadata?.preservedMessages
  if (explicit && explicit.durableUuids.length > 0) {
    const durableUuids = explicit.durableUuids as readonly UUID[]
    return {
      headUuid: durableUuids[0]!,
      anchorUuid: explicit.anchorUuid as UUID,
      tailUuid: durableUuids.at(-1)!,
      durableUuids,
    }
  }
  return entry.compactMetadata?.preservedSegment as
    | ResolvedPreservedSegment
    | undefined
}

function applyPreservedSegmentRelinks(
  messages: Map<UUID, TranscriptMessage>,
): void {
  // Find the absolute-last boundary and the last seg-boundary (can differ:
  // manual /compact after reactive compact → seg is stale).
  let lastSeg: ResolvedPreservedSegment | undefined
  let lastSegBoundaryIdx = -1
  let absoluteLastBoundaryIdx = -1
  const entryIndex = new Map<UUID, number>()
  let i = 0
  for (const entry of messages.values()) {
    entryIndex.set(entry.uuid, i)
    if (isCompactBoundaryMessage(entry)) {
      absoluteLastBoundaryIdx = i
      const seg = resolvePreservedSegment(entry)
      if (seg) {
        lastSeg = seg
        lastSegBoundaryIdx = i
      }
    }
    i++
  }
  // No seg anywhere → no-op. findUnresolvedToolUse etc. read the full map.
  if (!lastSeg) return

  // Seg stale (no-seg boundary came after): skip relink, still prune at
  // absolute — otherwise the stale preserved chain becomes a phantom leaf.
  const segIsLive = lastSegBoundaryIdx === absoluteLastBoundaryIdx

  // Validate tail→head BEFORE mutating so malformed metadata is a true
  // no-op (walk stops at headUuid, doesn't need the relink to run first).
  const preservedUuids = new Set<UUID>()
  let exactMembership: readonly UUID[] | undefined
  if (segIsLive) {
    const walkSeen = new Set<UUID>()
    let cur = messages.get(lastSeg.tailUuid)
    let reachedHead = false
    while (cur && !walkSeen.has(cur.uuid)) {
      walkSeen.add(cur.uuid)
      preservedUuids.add(cur.uuid)
      if (cur.uuid === lastSeg.headUuid) {
        reachedHead = true
        break
      }
      cur = cur.parentUuid ? messages.get(cur.parentUuid) : undefined
    }
    if (!reachedHead) {
      // tail→head walk broke — a UUID in the preserved segment isn't in the
      // transcript. Returning here skips the prune below, so resume loads
      // the full pre-compact history. Known cause: mid-turn-yielded
      // attachment pushed to mutableMessages but never recordTranscript'd
      // (SDK subprocess restarted before next turn's qe:420 flush).
      logEvent('tengu_relink_walk_broken', {
        tailInTranscript: messages.has(lastSeg.tailUuid),
        headInTranscript: messages.has(lastSeg.headUuid),
        anchorInTranscript: messages.has(lastSeg.anchorUuid),
        walkSteps: walkSeen.size,
        transcriptSize: messages.size,
        // Explicit membership names exactly what went missing; the walk alone
        // can only report where it stopped.
        durableCount: lastSeg.durableUuids?.length ?? -1,
        durableMissing:
          lastSeg.durableUuids?.filter(uuid => !messages.has(uuid)).length ?? -1,
      })
      return
    }

    const durable = lastSeg.durableUuids
    if (durable && durable.length < preservedUuids.size) {
      // The raw walk proves ancestry, not membership. A retained proposal
      // and reply can precede a summarized gap before the retained suffix.
      const wanted = new Set(durable)
      let next = durable.length - 1
      for (const uuid of preservedUuids) {
        if (!wanted.has(uuid)) continue
        if (uuid !== durable[next]) break
        next--
      }
      if (next === -1) {
        exactMembership = durable
        preservedUuids.clear()
      }
    }
    for (const uuid of durable ?? []) {
      if (messages.has(uuid)) preservedUuids.add(uuid)
    }
  }

  if (segIsLive) {
    let parentUuid = lastSeg.anchorUuid
    for (const uuid of exactMembership ?? [lastSeg.headUuid]) {
      const row = messages.get(uuid)!
      if (row.parentUuid !== parentUuid) messages.set(uuid, { ...row, parentUuid })
      parentUuid = uuid
    }
    // Tail-splice: anchor's other children → tail. No-op if already pointing
    // at tail (the useLogMessages race case).
    for (const [uuid, msg] of messages) {
      if (msg.parentUuid === lastSeg.anchorUuid && uuid !== lastSeg.headUuid) {
        messages.set(uuid, { ...msg, parentUuid: lastSeg.tailUuid })
      }
    }
    // Zero stale usage: on-disk input_tokens reflect pre-compact context
    // (~190K) — stripStaleUsage only patched in-memory copies that were
    // dedup-skipped. Without this, resume → immediate autocompact spiral.
    for (const uuid of preservedUuids) {
      const msg = messages.get(uuid)
      if (msg?.type !== 'assistant') continue
      messages.set(uuid, {
        ...msg,
        message: {
          ...msg.message,
          usage: {
            ...msg.message.usage,
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      })
    }
  }

  // Prune everything physically before the absolute-last boundary that
  // isn't preserved. preservedUuids empty when !segIsLive → full prune.
  const toDelete: UUID[] = []
  for (const [uuid] of messages) {
    const idx = entryIndex.get(uuid)
    if (
      idx !== undefined &&
      idx < absoluteLastBoundaryIdx &&
      !preservedUuids.has(uuid)
    ) {
      toDelete.push(uuid)
    }
  }
  for (const uuid of toDelete) messages.delete(uuid)
}

/**
 * Rebuild preserved-segment topology for archival display without pruning the
 * pre-compact prefix. Preserved messages keep their old parents on disk, so a
 * raw walk bypasses the compact boundary. Move the segment to its post-compact
 * anchor and retarget the boundary's logical parent to the segment's former
 * predecessor; this keeps every archival UUID exactly once around the seam.
 */
function applyDisplayPreservedSegmentRelinks(
  messages: Map<UUID, TranscriptMessage>,
): void {
  for (const candidate of messages.values()) {
    if (!isCompactBoundaryMessage(candidate)) continue
    const segment = candidate.compactMetadata?.preservedSegment
    if (!segment) continue

    const head = messages.get(segment.headUuid)
    if (!head || !messages.has(segment.anchorUuid)) continue

    const preservedUuids = new Set<UUID>()
    let current = messages.get(segment.tailUuid)
    let reachedHead = false
    while (current && !preservedUuids.has(current.uuid)) {
      preservedUuids.add(current.uuid)
      if (current.uuid === segment.headUuid) {
        reachedHead = true
        break
      }
      current = current.parentUuid
        ? messages.get(current.parentUuid)
        : undefined
    }
    if (!reachedHead) continue

    const archivalReverse: TranscriptMessage[] = []
    const archivalSeen = new Set<UUID>()
    let archivalCurrent = candidate.logicalParentUuid
      ? messages.get(candidate.logicalParentUuid)
      : undefined
    while (archivalCurrent && !archivalSeen.has(archivalCurrent.uuid)) {
      archivalSeen.add(archivalCurrent.uuid)
      archivalReverse.push(archivalCurrent)
      const parentUuid =
        archivalCurrent.parentUuid ??
        (isCompactBoundaryMessage(archivalCurrent)
          ? archivalCurrent.logicalParentUuid
          : undefined)
      archivalCurrent = parentUuid ? messages.get(parentUuid) : undefined
    }
    if (
      [...preservedUuids].some(uuid => !archivalSeen.has(uuid))
    ) {
      continue
    }

    const archivalChain = archivalReverse.reverse()
    const firstArchival = archivalChain[0]
    let previousUuid: UUID | null = firstArchival
      ? (firstArchival.parentUuid ??
          (isCompactBoundaryMessage(firstArchival)
            ? firstArchival.logicalParentUuid
            : null)) ?? null
      : null
    for (const message of archivalChain) {
      if (preservedUuids.has(message.uuid)) continue
      if (isCompactBoundaryMessage(message)) {
        messages.set(message.uuid, {
          ...message,
          parentUuid: null,
          logicalParentUuid: previousUuid,
        })
      } else {
        messages.set(message.uuid, {
          ...message,
          parentUuid: previousUuid,
        })
      }
      previousUuid = message.uuid
    }
    messages.set(candidate.uuid, {
      ...candidate,
      logicalParentUuid: previousUuid,
    })
    messages.set(head.uuid, {
      ...head,
      parentUuid: segment.anchorUuid,
    })
    for (const [uuid, message] of messages) {
      if (
        uuid !== head.uuid &&
        message.parentUuid === segment.anchorUuid
      ) {
        messages.set(uuid, { ...message, parentUuid: segment.tailUuid })
      }
    }
  }
}

/**
 * Delete messages that Snip executions removed from the in-memory array,
 * and relink parentUuid across the gaps.
 *
 * Unlike compact_boundary which truncates a prefix, snip removes
 * middle ranges. The JSONL is append-only, so removed messages stay on disk
 * and the surviving messages' parentUuid chains walk through them. Without
 * this filter, buildConversationChain reconstructs the full unsnipped history
 * and resume immediately PTLs (adamr-20260320-165831: 397K displayed → 1.65M
 * actual).
 *
 * Deleting alone is not enough: the surviving message AFTER a removed range
 * has parentUuid pointing INTO the gap. buildConversationChain would hit
 * messages.get(undefined) and stop, orphaning everything before the gap. So
 * after delete we relink: for each survivor with a dangling parentUuid, walk
 * backward through the removed region's own parent links to the first
 * non-removed ancestor.
 *
 * The boundary records removedUuids at execution time so we can replay the
 * exact removal on load. Older boundaries without removedUuids are skipped —
 * resume loads their pre-snip history (the pre-fix behavior).
 *
 * Mutates the Map in place.
 */
function applySnipRemovals(messages: Map<UUID, TranscriptMessage>): void {
  // Structural check — snipMetadata only exists on the boundary subtype.
  // Avoids the subtype literal which is in excluded-strings.txt
  // (HISTORY_SNIP is ant-only; the literal must not leak into external builds).
  type WithSnipMeta = { snipMetadata?: { removedUuids?: UUID[] } }
  const toDelete = new Set<UUID>()
  for (const entry of messages.values()) {
    const removedUuids = (entry as WithSnipMeta).snipMetadata?.removedUuids
    if (!removedUuids) continue
    for (const uuid of removedUuids) toDelete.add(uuid)
  }
  if (toDelete.size === 0) return

  // Capture each to-delete entry's own parentUuid BEFORE deleting so we can
  // walk backward through contiguous removed ranges. Entries not in the Map
  // (already absent, e.g. from a prior compact_boundary prune) contribute no
  // link; the relink walk will stop at the gap and pick up null (chain-root
  // behavior — same as if compact truncated there, which it did).
  const deletedParent = new Map<UUID, UUID | null>()
  let removedCount = 0
  for (const uuid of toDelete) {
    const entry = messages.get(uuid)
    if (!entry) continue
    deletedParent.set(uuid, entry.parentUuid)
    messages.delete(uuid)
    removedCount++
  }

  // Relink survivors with dangling parentUuid. Walk backward through
  // deletedParent until we hit a UUID not in toDelete (or null). Path
  // compression: after resolving, seed the map with the resolved link so
  // subsequent survivors sharing the same chain segment don't re-walk.
  const resolve = (start: UUID): UUID | null => {
    const path: UUID[] = []
    let cur: UUID | null | undefined = start
    while (cur && toDelete.has(cur)) {
      path.push(cur)
      cur = deletedParent.get(cur)
      if (cur === undefined) {
        cur = null
        break
      }
    }
    for (const p of path) deletedParent.set(p, cur)
    return cur
  }
  let relinkedCount = 0
  for (const [uuid, msg] of messages) {
    if (!msg.parentUuid || !toDelete.has(msg.parentUuid)) continue
    messages.set(uuid, { ...msg, parentUuid: resolve(msg.parentUuid) })
    relinkedCount++
  }

  logEvent('tengu_snip_resume_filtered', {
    removed_count: removedCount,
    relinked_count: relinkedCount,
  })
}

/**
 * O(n) single-pass: find the message with the latest timestamp matching a predicate.
 * Replaces the `[...values].filter(pred).sort((a,b) => Date(b)-Date(a))[0]` pattern
 * which is O(n log n) + 2n Date allocations.
 */
function findLatestMessage<T extends { timestamp: string }>(
  messages: Iterable<T>,
  predicate: (m: T) => boolean,
): T | undefined {
  let latest: T | undefined
  let maxTime = -Infinity
  for (const m of messages) {
    if (!predicate(m)) continue
    const t = Date.parse(m.timestamp)
    if (t > maxTime) {
      maxTime = t
      latest = m
    }
  }
  return latest
}

/**
 * Builds a conversation chain from a leaf message to root
 * @param messages Map of all messages
 * @param leafMessage The leaf message to start from
 * @returns Array of messages from root to leaf
 */
export function buildConversationChain(
  messages: Map<UUID, TranscriptMessage>,
  leafMessage: TranscriptMessage,
  options?: { followCompactLogicalParents?: boolean; recoverUnresolvedToolSiblings?: boolean },
): TranscriptMessage[] {
  const transcript: TranscriptMessage[] = []
  const seen = new Set<UUID>()
  let currentMsg: TranscriptMessage | undefined = leafMessage
  while (currentMsg) {
    if (seen.has(currentMsg.uuid)) {
      logError(
        new Error(
          `Cycle detected in parentUuid chain at message ${currentMsg.uuid}. Returning partial transcript.`,
        ),
      )
      logEvent('tengu_chain_parent_cycle', {})
      break
    }
    seen.add(currentMsg.uuid)
    transcript.push(currentMsg)
    const parentUuid =
      currentMsg.parentUuid ??
      (options?.followCompactLogicalParents &&
      isCompactBoundaryMessage(currentMsg)
        ? currentMsg.logicalParentUuid
        : undefined)
    currentMsg = parentUuid ? messages.get(parentUuid) : undefined
  }
  transcript.reverse()
  const recovered = recoverOrphanedParallelToolResults(messages, transcript, seen, options?.recoverUnresolvedToolSiblings)
  const recoveredIds = new Set(recovered.map(row => row.uuid))
  // A restart immediately after compaction has no newer conversation message
  // parenting the snapshots. Retain those along the selected
  // metadata branch, stopping before any discarded conversation continuation.
  const descendants = collectActiveConversationMetadataDescendants(messages.values(), leafMessage.uuid as UUID, leafMessage.isSidechain)
  for (const row of messages.values()) {
    if (!descendants.has(row.uuid as UUID) || recoveredIds.has(row.uuid) || row.type !== 'attachment' ||
      row.sessionId !== leafMessage.sessionId || row.agentId !== leafMessage.agentId) continue
    const attachment = row.attachment as { type?: unknown; compactState?: { text?: unknown } } | null
    if (isBoundedCodeModeReceiptAttachment(attachment) ||
      ((attachment?.type === 'todo_reminder' || attachment?.type === 'task_reminder') &&
        typeof attachment.compactState?.text === 'string' && attachment.compactState.text.length <= 3000)) recovered.push(row)
  }
  return recovered
}

/**
 * Rewind markers store the last user/assistant UUID, while a continuation may
 * be parented through retained attachment or system records after that UUID.
 * Only walk metadata descendants before the first main-chain user/assistant
 * child so discarded branches cannot become continuation anchors.
 */
function collectActiveConversationMetadataDescendants(
  messages: Iterable<TranscriptMessage>,
  root: UUID | null,
  sidechain = false,
): Set<UUID> {
  const descendants = new Set<UUID>()
  let rootSeen = root === null

  for (const message of messages) {
    if (Boolean(message.isSidechain) !== Boolean(sidechain)) continue
    if (message.uuid === root) {
      rootSeen = true
      continue
    }
    if (!rootSeen) continue

    const parent = message.parentUuid
    const extendsActiveBranch =
      root === null
        ? parent === null || (parent !== null && descendants.has(parent))
        : parent === root ||
          (parent !== null && descendants.has(parent))
    if (!extendsActiveBranch) continue

    if (message.type === 'user' || message.type === 'assistant') break
    descendants.add(message.uuid)
  }

  return descendants
}

export type ActiveConversationSelection = {
  messages: TranscriptMessage[]
  tip: TranscriptMessage | null
  sessionId: UUID | undefined
}

export function selectActiveConversation(
  messages: Map<UUID, TranscriptMessage>,
  leafUuids: Set<UUID>,
  activeConversationTip?: ActiveConversationTipEntry,
): ActiveConversationSelection {
  if (activeConversationTip) {
    if (activeConversationTip.tipUuid === null) {
      return {
        messages: [],
        tip: null,
        sessionId: activeConversationTip.sessionId,
      }
    }
    const tip = messages.get(activeConversationTip.tipUuid)
    if (
      tip &&
      !tip.isSidechain &&
      (tip.type === 'user' || tip.type === 'assistant') &&
      tip.sessionId === activeConversationTip.sessionId
    ) {
      return {
        messages: buildConversationChain(messages, tip),
        tip,
        sessionId: activeConversationTip.sessionId,
      }
    }
  }

  const tip = findLatestMessage(
    messages.values(),
    message =>
      !message.isSidechain &&
      leafUuids.has(message.uuid) &&
      (message.type === 'user' || message.type === 'assistant'),
  )
  if (!tip) return { messages: [], tip: null, sessionId: undefined }
  return {
    messages: buildConversationChain(messages, tip),
    tip,
    sessionId: tip.sessionId as UUID | undefined,
  }
}

/** Display-only chain walk that preserves archival history across compaction. */
export function buildDisplayConversationChain(
  messages: Map<UUID, TranscriptMessage>,
  leafMessage: TranscriptMessage,
): TranscriptMessage[] {
  return buildConversationChain(messages, leafMessage, {
    followCompactLogicalParents: true,
    recoverUnresolvedToolSiblings: true,
  })
}

/**
 * Post-pass for buildConversationChain: recover same-response assistant
 * siblings, tool_results, and their retained metadata that the single-parent
 * walk orphaned.
 *
 * Streaming (claude.ts:~2024) emits one AssistantMessage per content_block_stop
 * — N parallel tool_uses → N messages, distinct uuid, same message.id. Each
 * tool_result's sourceToolAssistantUUID points to its own one-block assistant,
 * so insertMessageChain's override (line ~894) writes each TR's parentUuid to a
 * DIFFERENT assistant. The topology is a DAG; the walk above is a linked-list
 * traversal and keeps only one branch.
 *
 * Two loss modes observed in production (both fixed here):
 *   1. Sibling assistant orphaned: walk goes prev→asstA→TR_A→next, drops asstB
 *      (same message.id, chained off asstA) and TR_B.
 *   2. Progress-fork (legacy, pre-#23537): each tool_use asst had a progress
 *      child (continued the write chain) AND a TR child. Walk followed
 *      progress; TRs were dropped. No longer written (progress removed from
 *      transcript persistence), but old transcripts still have this shape.
 *
 * Read-side fix: the write topology is already on disk for old transcripts;
 * this recovery pass handles them.
 */
function recoverOrphanedParallelToolResults(
  messages: Map<UUID, TranscriptMessage>,
  chain: TranscriptMessage[],
  seen: Set<string>,
  recoverUnresolvedToolSiblings = false,
): TranscriptMessage[] {
  type ChainAssistant = Extract<TranscriptMessage, { type: 'assistant' }>
  const chainAssistants = chain.filter(
    (m): m is ChainAssistant => m.type === 'assistant',
  )
  if (chainAssistants.length === 0) return chain

  const groupKey = (message: ChainAssistant): string => JSON.stringify([
    message.sessionId ?? null,
    message.isSidechain,
    message.agentId ?? null,
    message.message.id,
  ])
  const sameRecoveryIdentity = (a: TranscriptMessage, b: TranscriptMessage): boolean =>
    a.sessionId === b.sessionId &&
    a.isSidechain === b.isSidechain &&
    a.agentId === b.agentId

  // O(n) indexes preserve the parser's effective JSONL order, including the
  // first insertion position of duplicate UUIDs.
  const siblingsByGroup = new Map<string, ChainAssistant[]>()
  const toolResultsByAsst = new Map<string, TranscriptMessage[]>()
  const childrenByParent = new Map<string, TranscriptMessage[]>()
  const insertionOrdinalByUuid = new Map<string, number>()
  let insertionOrdinal = 0
  for (const m of messages.values()) {
    insertionOrdinalByUuid.set(m.uuid, insertionOrdinal++)
    if (m.parentUuid) {
      const children = childrenByParent.get(m.parentUuid)
      if (children) children.push(m)
      else childrenByParent.set(m.parentUuid, [m])
    }
    if (m.type === 'assistant' && m.message.id) {
      const key = groupKey(m)
      const group = siblingsByGroup.get(key)
      if (group) group.push(m)
      else siblingsByGroup.set(key, [m])
    } else if (
      m.type === 'user' &&
      m.parentUuid &&
      Array.isArray(m.message.content) &&
      m.message.content.some(b => b.type === 'tool_result')
    ) {
      const group = toolResultsByAsst.get(m.parentUuid)
      if (group) group.push(m)
      else toolResultsByAsst.set(m.parentUuid, [m])
    }
  }

  const isSupplementalToolOutput = (child: TranscriptMessage, root: TranscriptMessage): boolean => {
    if (child.type !== 'user' || root.type !== 'user' || !root.parentUuid ||
      !Array.isArray(root.message.content) || !root.message.content.some(block => block.type === 'tool_result')) return false
    if (child.sourceToolAssistantUUID) return child.sourceToolAssistantUUID === root.parentUuid
    // Older PDF reads did not stamp ownership on their extra page images or
    // document blocks (Read's persisted output types are "parts" and "pdf").
    // Recognize only their direct media child; isMeta alone also describes
    // unrelated inputs and cannot justify recovering a discarded branch.
    const result = root.toolUseResult
    return child.parentUuid === root.uuid && child.isMeta === true && !child.origin &&
      !child.isVirtual && !child.isCompactSummary &&
      typeof result === 'object' && result !== null && 'type' in result &&
      Array.isArray(child.message.content) && child.message.content.length > 0 &&
      ((result.type === 'parts' && child.message.content.every(block => block.type === 'image')) ||
        (result.type === 'pdf' && child.message.content.every(block => block.type === 'document' &&
          block.source.type === 'base64' && block.source.media_type === 'application/pdf')))
  }

  // Follow retained metadata and owned supplemental tool output. Stop at the
  // first actual conversation input/assistant, bounding recovery to the prefix
  // before a discarded continuation branch.
  const metadataByRoot = new Map<string, TranscriptMessage[]>()
  const collectMetadata = (root: TranscriptMessage): TranscriptMessage[] => {
    if (metadataByRoot.has(root.uuid)) return metadataByRoot.get(root.uuid)!
    const pending: string[] = [root.uuid]
    const visited = new Set<string>(pending)
    const metadata: TranscriptMessage[] = []
    let earliestConversationOrdinal = Number.POSITIVE_INFINITY
    for (let index = 0; index < pending.length; index++) {
      const parentUuid = pending[index]!
      for (const child of childrenByParent.get(parentUuid) ?? []) {
        if (visited.has(child.uuid) || !sameRecoveryIdentity(child, root)) continue
        const ordinal = insertionOrdinalByUuid.get(child.uuid) ?? Number.MAX_SAFE_INTEGER
        const supplemental = isSupplementalToolOutput(child, root)
        if ((child.type === 'user' && !supplemental) || child.type === 'assistant') {
          if (ordinal < earliestConversationOrdinal) earliestConversationOrdinal = ordinal
          continue
        }
        if (child.type !== 'attachment' && child.type !== 'system' && !supplemental) continue
        visited.add(child.uuid)
        metadata.push(child)
        pending.push(child.uuid)
      }
    }
    const retained = metadata.filter(
      message => (insertionOrdinalByUuid.get(message.uuid) ?? Number.MAX_SAFE_INTEGER) < earliestConversationOrdinal,
    )
    metadataByRoot.set(root.uuid, retained)
    return retained
  }

  // Map iteration reflects JSONL append order. Tool results can be persisted
  // after PostToolUse hooks, so their timestamps do not reliably encode when
  // the rows entered the transcript.
  const compareTranscriptOrder = (a: TranscriptMessage, b: TranscriptMessage) =>
    (insertionOrdinalByUuid.get(a.uuid) ?? Number.MAX_SAFE_INTEGER) -
    (insertionOrdinalByUuid.get(b.uuid) ?? Number.MAX_SAFE_INTEGER)
  const chainPositionByUuid = new Map<string, number>()
  chain.forEach((message, index) => chainPositionByUuid.set(message.uuid, index))
  const before = new Map<string, TranscriptMessage[]>()
  const after = new Map<string, TranscriptMessage[]>()
  const processedGroups = new Set<string>()
  let recoveredCount = 0
  for (const anchorAssistant of chainAssistants) {
    const msgId = anchorAssistant.message.id
    if (!msgId) continue
    const key = groupKey(anchorAssistant)
    if (processedGroups.has(key)) continue
    processedGroups.add(key)

    const group = siblingsByGroup.get(key) ?? [anchorAssistant]
    const resolvedToolUseIds = new Set<string>()
    for (const member of group) {
      for (const result of toolResultsByAsst.get(member.uuid) ?? []) {
        if (!sameRecoveryIdentity(result, anchorAssistant) || result.type !== 'user' ||
            !Array.isArray(result.message.content)) continue
        for (const block of result.message.content) {
          if (block.type === 'tool_result') resolvedToolUseIds.add(block.tool_use_id)
        }
      }
    }
    const related = new Map<string, TranscriptMessage>()
    const roots: TranscriptMessage[] = []
    const toolResults: TranscriptMessage[] = []
    for (const member of group) {
      if (!sameRecoveryIdentity(member, anchorAssistant)) continue
      const calls = member.message.content.filter(block => block.type === 'tool_use')
      // Resume can drop an unanswered sibling while retaining this response's
      // narration. Reintroducing it changes the checkpoint's runtime history.
      if (!recoverUnresolvedToolSiblings && !seen.has(member.uuid) && calls.length > 0 &&
          calls.every(call => !resolvedToolUseIds.has(call.id))) continue
      related.set(member.uuid, member)
      roots.push(member)
      for (const result of toolResultsByAsst.get(member.uuid) ?? []) {
        if (!sameRecoveryIdentity(result, anchorAssistant)) continue
        related.set(result.uuid, result)
        roots.push(result)
        toolResults.push(result)
      }
    }

    // Metadata belongs to the parallel tool topology only. Text-only
    // assistant groups keep the existing sibling recovery behavior.
    const hasToolCall = group.some(member =>
      member.message.content.some(block => block.type === 'tool_use'),
    ) || toolResults.length > 0
    if (hasToolCall) {
      for (const root of roots) {
        for (const descendant of collectMetadata(root)) related.set(descendant.uuid, descendant)
      }
    }

    const missing = [...related.values()].filter(message => !seen.has(message.uuid))
    if (missing.length === 0) continue
    missing.sort(compareTranscriptOrder)
    const relatedAnchors = [...related.values()]
      .filter(message => chainPositionByUuid.has(message.uuid))
      .sort((a, b) => chainPositionByUuid.get(a.uuid)! - chainPositionByUuid.get(b.uuid)!)
    if (relatedAnchors.length === 0) continue

    let missingIndex = 0
    let insertedCount = 0
    let lastRelatedAnchor: string | null = null
    for (const message of relatedAnchors) {
      lastRelatedAnchor = message.uuid
      const toInsert: TranscriptMessage[] = []
      while (
        missingIndex < missing.length &&
        compareTranscriptOrder(missing[missingIndex]!, message) < 0
      ) {
        const candidate = missing[missingIndex++]!
        if (seen.has(candidate.uuid)) continue
        seen.add(candidate.uuid)
        toInsert.push(candidate)
        insertedCount++
      }
      if (toInsert.length) before.set(message.uuid, [...(before.get(message.uuid) ?? []), ...toInsert])
    }
    if (missingIndex < missing.length && lastRelatedAnchor) {
      const trailing: TranscriptMessage[] = []
      while (missingIndex < missing.length) {
        const candidate = missing[missingIndex++]!
        if (seen.has(candidate.uuid)) continue
        seen.add(candidate.uuid)
        trailing.push(candidate)
        insertedCount++
      }
      if (trailing.length) after.set(lastRelatedAnchor, [...(after.get(lastRelatedAnchor) ?? []), ...trailing])
    }
    recoveredCount += insertedCount
  }

  if (recoveredCount === 0) return chain
  logEvent('tengu_chain_parallel_tr_recovered', {
    recovered_count: recoveredCount,
  })

  const result: TranscriptMessage[] = []
  for (const m of chain) {
    result.push(...(before.get(m.uuid) ?? []))
    result.push(m)
    result.push(...(after.get(m.uuid) ?? []))
  }
  return result
}

/**
 * Find the latest turn_duration checkpoint in the reconstructed chain and
 * compare its recorded messageCount against the chain's position at that
 * point. Emits tengu_resume_consistency_delta for BigQuery monitoring of
 * write→load round-trip drift — the class of bugs where snip/compact/
 * parallel-TR operations mutate in-memory but the parentUuid walk on disk
 * reconstructs a different set (adamr-20260320-165831: 397K displayed →
 * 1.65M actual on resume).
 *
 * delta > 0: resume loaded MORE than in-session (the usual failure mode)
 * delta < 0: resume loaded FEWER (chain truncation — #22453 class)
 * delta = 0: round-trip consistent
 *
 * Called from loadConversationForResume — fires once per resume, not on
 * /share or log-listing chain rebuilds.
 */
export function checkResumeConsistency(chain: Message[]): void {
  for (let i = chain.length - 1; i >= 0; i--) {
    const m = chain[i]!
    if (m.type !== 'system' || m.subtype !== 'turn_duration') continue
    const expected = m.messageCount
    if (expected === undefined) return
    // `i` is the 0-based index of the checkpoint in the reconstructed chain.
    // The checkpoint was appended AFTER messageCount messages, so its own
    // position should be messageCount (i.e., i === expected).
    const actual = i
    logEvent('tengu_resume_consistency_delta', {
      expected,
      actual,
      delta: actual - expected,
      chain_length: chain.length,
      checkpoint_age_entries: chain.length - 1 - i,
    })
    return
  }
}

/**
 * Builds a filie history snapshot chain from the conversation
 */
function buildFileHistorySnapshotChain(
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>,
  conversation: TranscriptMessage[],
): FileHistorySnapshot[] {
  const snapshots: FileHistorySnapshot[] = []
  // messageId → last index in snapshots[] for O(1) update lookup
  const indexByMessageId = new Map<string, number>()
  for (const message of conversation) {
    const snapshotMessage = fileHistorySnapshots.get(message.uuid)
    if (!snapshotMessage) {
      continue
    }
    const { snapshot, isSnapshotUpdate } = snapshotMessage
    const existingIndex = isSnapshotUpdate
      ? indexByMessageId.get(snapshot.messageId)
      : undefined
    if (existingIndex === undefined) {
      indexByMessageId.set(snapshot.messageId, snapshots.length)
      snapshots.push(snapshot)
    } else {
      snapshots[existingIndex] = snapshot
    }
  }
  return snapshots
}

/**
 * Builds an attribution snapshot chain from the conversation.
 * Unlike file history snapshots, attribution snapshots are returned in full
 * because they use generated UUIDs (not message UUIDs) and represent
 * cumulative state that should be restored on session resume.
 */
function buildAttributionSnapshotChain(
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>,
  _conversation: TranscriptMessage[],
): AttributionSnapshotMessage[] {
  // Return all attribution snapshots - they will be merged during restore
  return Array.from(attributionSnapshots.values())
}

/**
 * Loads a transcript from a JSON or JSONL file and converts it to LogOption format
 * @param filePath Path to the transcript file (.json or .jsonl)
 * @returns LogOption containing the transcript messages
 * @throws Error if file doesn't exist or contains invalid data
 */
export async function loadTranscriptFromFile(
  filePath: string,
): Promise<LogOption> {
  if (filePath.endsWith('.jsonl')) {
    const {
      messages,
      summaries,
      customTitles,
      tags,
      agentNames,
      agentColors,
      agentSettings,
      modes,
      prNumbers,
      prUrls,
      prRepositories,
      fileHistorySnapshots,
      attributionSnapshots,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
      contentReplacements,
      threadGoals,
      completedGoalIds,
      worktreeStates,
      activeConversationTip,
    } = await loadTranscriptFile(filePath)

    if (messages.size === 0) {
      throw new Error('No messages found in JSONL file')
    }

    const activeConversation = selectActiveConversation(
      messages,
      leafUuids,
      activeConversationTip,
    )
    const leafMessage = activeConversation.tip

    if (!leafMessage) {
      throw new Error('No valid conversation chain found in JSONL file')
    }

    const transcript = activeConversation.messages

    const summary = summaries.get(leafMessage.uuid)
    const customTitle = customTitles.get(leafMessage.sessionId as UUID)
    const tag = tags.get(leafMessage.sessionId as UUID)
    const sessionId = leafMessage.sessionId as UUID
    return {
      ...convertToLogOption(
        transcript,
        0,
        summary,
        customTitle,
        buildFileHistorySnapshotChain(fileHistorySnapshots, transcript),
        tag,
        filePath,
        buildAttributionSnapshotChain(attributionSnapshots, transcript),
        undefined,
        contentReplacements.get(sessionId) ?? [],
      ),
      sessionId,
      contextCollapseCommits: contextCollapseCommits.filter(
        e => e.sessionId === sessionId,
      ),
      contextCollapseSnapshot:
        contextCollapseSnapshot?.sessionId === sessionId
          ? contextCollapseSnapshot
          : undefined,
      completedGoalIds: [...completedGoalIds],
      threadGoal: threadGoals.has(sessionId)
        ? (threadGoals.get(sessionId) ?? null)
        : undefined,
      agentName: agentNames.get(sessionId) ?? transcript[0]?.agentName,
      agentColor: agentColors.get(sessionId),
      agentSetting: agentSettings.get(sessionId),
      mode: modes.get(sessionId),
      prNumber: prNumbers.get(sessionId),
      prUrl: prUrls.get(sessionId),
      prRepository: prRepositories.get(sessionId),
      worktreeSession: worktreeStates.has(sessionId)
        ? worktreeStates.get(sessionId)
        : undefined,
    }
  }

  // json log files
  const content = await readFile(filePath, { encoding: 'utf-8' })
  let parsed: unknown

  try {
    parsed = jsonParse(content)
  } catch (error) {
    throw new Error(`Invalid JSON in transcript file: ${error}`)
  }

  let messages: TranscriptMessage[]

  if (Array.isArray(parsed)) {
    messages = parsed
  } else if (parsed && typeof parsed === 'object' && 'messages' in parsed) {
    if (!Array.isArray(parsed.messages)) {
      throw new Error('Transcript messages must be an array')
    }
    messages = parsed.messages
  } else {
    throw new Error(
      'Transcript must be an array of messages or an object with a messages array',
    )
  }

  return convertToLogOption(
    messages,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    filePath,
  )
}

/**
 * Checks if a user message has visible content (text or image, not just tool_result).
 * Tool results are displayed as part of collapsed groups, not as standalone messages.
 * Also excludes meta messages which are not shown to the user.
 */
function hasVisibleUserContent(message: TranscriptMessage): boolean {
  if (message.type !== 'user') return false

  // Meta messages are not shown to the user
  if (message.isMeta) return false

  const content = message.message?.content
  if (!content) return false

  // String content is always visible
  if (typeof content === 'string') {
    return content.trim().length > 0
  }

  // Array content: check for text or image blocks (not tool_result)
  if (Array.isArray(content)) {
    return content.some(
      block =>
        block.type === 'text' ||
        block.type === 'image' ||
        block.type === 'document',
    )
  }

  return false
}

/**
 * Checks if an assistant message has visible text content (not just tool_use blocks).
 * Tool uses are displayed as grouped/collapsed UI elements, not as standalone messages.
 */
function hasVisibleAssistantContent(message: TranscriptMessage): boolean {
  if (message.type !== 'assistant') return false

  const content = message.message?.content
  if (!content || !Array.isArray(content)) return false

  // Check for text block (not just tool_use/thinking blocks)
  return content.some(
    block =>
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.trim().length > 0,
  )
}

/**
 * Counts visible messages that would appear as conversation turns in the UI.
 * Excludes:
 * - System, attachment, and progress messages
 * - User messages with isMeta flag (hidden from user)
 * - User messages that only contain tool_result blocks (displayed as collapsed groups)
 * - Assistant messages that only contain tool_use blocks (displayed as collapsed groups)
 */
function countVisibleMessages(transcript: TranscriptMessage[]): number {
  let count = 0
  for (const message of transcript) {
    switch (message.type) {
      case 'user':
        // Count user messages with visible content (text, image, not just tool_result or meta)
        if (hasVisibleUserContent(message)) {
          count++
        }
        break
      case 'assistant':
        // Count assistant messages with text content (not just tool_use)
        if (hasVisibleAssistantContent(message)) {
          count++
        }
        break
      case 'attachment':
      case 'system':
      case 'progress':
        // These message types are not counted as visible conversation turns
        break
    }
  }
  return count
}

function convertToLogOption(
  transcript: TranscriptMessage[],
  value: number = 0,
  summary?: string,
  customTitle?: string,
  fileHistorySnapshots?: FileHistorySnapshot[],
  tag?: string,
  fullPath?: string,
  attributionSnapshots?: AttributionSnapshotMessage[],
  agentSetting?: string,
  contentReplacements?: ContentReplacementRecord[],
  threadGoal?: ThreadGoal | null,
): LogOption {
  const lastMessage = transcript.at(-1)!
  const firstMessage = transcript[0]!
  const relocation = readSessionRelocation(firstMessage.sessionId)

  // Get the first user message for the prompt
  const firstPrompt = extractFirstPrompt(transcript)

  // Create timestamps from message timestamps
  const created = new Date(firstMessage.timestamp)
  const modified = new Date(lastMessage.timestamp)

  return {
    date: lastMessage.timestamp,
    messages: removeExtraFields(transcript),
    fullPath,
    value,
    created,
    modified,
    firstPrompt,
    messageCount: countVisibleMessages(transcript),
    forked: transcript.some(message => message.forkedFrom !== undefined),
    sessionBinding: relocation?.target.binding ?? firstMessage.sessionBinding,
    isSidechain: firstMessage.isSidechain,
    teamName: firstMessage.teamName,
    agentName: firstMessage.agentName,
    agentSetting,
    leafUuid: lastMessage.uuid,
    summary,
    customTitle,
    tag,
    threadGoal,
    fileHistorySnapshots: fileHistorySnapshots,
    attributionSnapshots: attributionSnapshots,
    contentReplacements,
    gitBranch: lastMessage.gitBranch,
    projectPath: relocation?.target.cwd ?? firstMessage.cwd,
  }
}

async function trackSessionBranchingAnalytics(
  logs: LogOption[],
): Promise<void> {
  const sessionIdCounts = new Map<string, number>()
  let maxCount = 0
  for (const log of logs) {
    const sessionId = getSessionIdFromLog(log)
    if (sessionId) {
      const newCount = (sessionIdCounts.get(sessionId) || 0) + 1
      sessionIdCounts.set(sessionId, newCount)
      maxCount = Math.max(newCount, maxCount)
    }
  }

  // Early exit if no duplicates detected
  if (maxCount <= 1) {
    return
  }

  // Count sessions with branches and calculate stats using functional approach
  const branchCounts = Array.from(sessionIdCounts.values()).filter(c => c > 1)
  const sessionsWithBranches = branchCounts.length
  const totalBranches = branchCounts.reduce((sum, count) => sum + count, 0)

  logEvent('tengu_session_forked_branches_fetched', {
    total_sessions: sessionIdCounts.size,
    sessions_with_branches: sessionsWithBranches,
    max_branches_per_session: Math.max(...branchCounts),
    avg_branches_per_session: Math.round(totalBranches / sessionsWithBranches),
    total_transcript_count: logs.length,
  })
}

export async function fetchLogs(limit?: number): Promise<LogOption[]> {
  const projectDir = getProjectDir(getOriginalCwd())
  const logs = await getSessionFilesLite(projectDir, limit, getOriginalCwd())

  await trackSessionBranchingAnalytics(logs)

  return logs
}

/**
 * Append an entry to a session file. Creates the parent dir if missing.
 */
/* eslint-disable custom-rules/no-sync-fs -- sync callers (exit cleanup, materialize) */
function appendEntryToFile(
  fullPath: string,
  entry: Record<string, unknown>,
): void {
  assertActiveTranscriptLease(getSessionId())
  const line = jsonStringify(entry) + '\n'
  getFsImplementation().mkdirSync(dirname(fullPath), { mode: 0o700 })
  appendFramedTranscriptSync(fullPath, line)
}

/**
 * Sync tail read for reAppendSessionMetadata's external-writer check.
 * fstat on the already-open fd (no extra path lookup); reads the same
 * LITE_READ_BUF_SIZE window that readLiteMetadata scans. Returns empty
 * string on any error so callers fall through to unconditional behavior.
 */
export function readFileTailSync(fullPath: string): string {
  let fd: number | undefined
  try {
    fd = openSync(fullPath, 'r')
    const st = fstatSync(fd)
    const tailOffset = Math.max(0, st.size - LITE_READ_BUF_SIZE)
    const buf = Buffer.allocUnsafe(
      Math.min(LITE_READ_BUF_SIZE, st.size - tailOffset),
    )
    const bytesRead = readSync(fd, buf, 0, buf.length, tailOffset)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // closeSync can throw; swallow to preserve return '' contract
      }
    }
  }
}
/* eslint-enable custom-rules/no-sync-fs */

export async function saveCustomTitle(
  sessionId: UUID,
  customTitle: string,
  fullPath?: string,
  source: 'user' | 'auto' = 'user',
) {
  // Fall back to computed path if fullPath is not provided
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'custom-title',
    customTitle,
    sessionId,
  })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionTitle = customTitle
  }
  logEvent('tengu_session_renamed', {
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

/**
 * Persist an AI-generated title to the JSONL as a distinct `ai-title` entry.
 *
 * Writing a separate entry type (vs. reusing `custom-title`) is load-bearing:
 * - Read preference: readers prefer `customTitle` field over `aiTitle`, so
 *   a user rename always wins regardless of append order.
 * - Resume safety: `loadTranscriptFile` only populates the `customTitles`
 *   Map from `custom-title` entries, so `restoreSessionMetadata` never
 *   caches an AI title and `reAppendSessionMetadata` never re-appends one
 *   at EOF — avoiding the clobber-on-resume bug where a stale AI title
 *   overwrites a mid-session user rename.
 * - CAS semantics: VS Code's `onlyIfNoCustomTitle` check scans for the
 *   `customTitle` field only, so AI can overwrite its own previous AI
 *   title but never a user title.
 * - Metrics: `tengu_session_renamed` is not fired for AI titles.
 *
 * Because the entry is never re-appended, it scrolls out of the 64KB tail
 * window once enough messages accumulate. Readers (`readLiteMetadata`,
 * `listSessionsImpl`, VS Code `fetchSessions`) fall back to scanning the
 * head buffer for `aiTitle` in that case. Both head and tail reads are
 * bounded (64KB each via `extractLastJsonStringField`), never a full scan.
 *
 * Callers with a stale-write guard (e.g., VS Code client) should prefer
 * passing `persist: false` to the SDK control request and persisting
 * through their own rename path after the guard passes, to avoid a race
 * where the AI title lands after a mid-flight user rename.
 */
export function saveAiGeneratedTitle(sessionId: UUID, aiTitle: string): void {
  appendEntryToFile(getTranscriptPathForSession(sessionId), {
    type: 'ai-title',
    aiTitle,
    sessionId,
  })
}

/**
 * Append a periodic task summary for `claude ps`. Unlike ai-title this is
 * not re-appended by reAppendSessionMetadata — it's a rolling snapshot of
 * what the agent is doing *now*, so staleness is fine; ps reads the most
 * recent one from the tail.
 */
export function saveTaskSummary(sessionId: UUID, summary: string): void {
  appendEntryToFile(getTranscriptPathForSession(sessionId), {
    type: 'task-summary',
    summary,
    sessionId,
    timestamp: new Date().toISOString(),
  })
}

export function saveThreadGoal(goal: ThreadGoal): void {
  if (goal.status === 'complete') rememberCompletedSkillGoals(goal.threadId, [goal.goalId])
  if (goal.threadId === getSessionId()) {
    getProject().currentSessionThreadGoal = goal
  }
  appendEntryToFile(getTranscriptPathForSession(goal.threadId as UUID), {
    type: 'thread-goal-updated',
    sessionId: goal.threadId,
    goal,
    timestamp: new Date().toISOString(),
  })
}

export function clearThreadGoal(goalId?: string): void {
  const sessionId = getSessionId() as UUID
  getProject().currentSessionThreadGoal = null
  appendEntryToFile(getTranscriptPathForSession(sessionId), {
    type: 'thread-goal-cleared',
    sessionId,
    ...(goalId ? { goalId } : {}),
    timestamp: new Date().toISOString(),
  })
}

export function getCurrentThreadGoal(sessionId?: string): ThreadGoal | null {
  const resolvedSessionId = (sessionId ?? getSessionId()) as UUID | undefined
  if (!resolvedSessionId) {
    return null
  }

  try {
    const entries = parseJSONL<Entry>(
      readFileSync(getTranscriptPathForSession(resolvedSessionId)),
    )
    const threadGoals = new Map<UUID, ThreadGoal | null>()
    for (const entry of entries) {
      applyThreadGoalEntry(threadGoals, entry)
    }
    return threadGoals.get(resolvedSessionId) ?? null
  } catch {
    return null
  }
}

/**
 * Archive or un-archive a session. Archive HIDES a session from the default
 * catalog view; it never removes or rewrites the transcript, so it is fully
 * reversible and safe to apply to a session another process is reading.
 *
 * Written as an appended metadata entry, the same mechanism `saveTag` uses, so
 * it survives without a live engine for that session and the last entry wins.
 */
export async function setSessionArchived(
  sessionId: UUID,
  archived: boolean,
  fullPath?: string,
): Promise<void> {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, { type: 'archived', archived, sessionId })
  if (sessionId === getSessionId()) {
    getProject().currentSessionArchived = archived || undefined
  }
}

export async function saveTag(sessionId: UUID, tag: string, fullPath?: string) {
  // Fall back to computed path if fullPath is not provided
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, { type: 'tag', tag, sessionId })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionTag = tag
  }
  logEvent('tengu_session_tagged', {})
}

/**
 * Link a session to a GitHub pull request.
 * This stores the PR number, URL, and repository for tracking and navigation.
 */
export async function linkSessionToPR(
  sessionId: UUID,
  prNumber: number,
  prUrl: string,
  prRepository: string,
  fullPath?: string,
): Promise<void> {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'pr-link',
    sessionId,
    prNumber,
    prUrl,
    prRepository,
    timestamp: new Date().toISOString(),
  })
  // Cache for current session so reAppendSessionMetadata can re-write after compaction
  if (sessionId === getSessionId()) {
    const project = getProject()
    project.currentSessionPrNumber = prNumber
    project.currentSessionPrUrl = prUrl
    project.currentSessionPrRepository = prRepository
  }
  logEvent('tengu_session_linked_to_pr', { prNumber })
}

export function getCurrentSessionTag(sessionId: UUID): string | undefined {
  // Only returns tag for current session (the only one we cache)
  if (sessionId === getSessionId()) {
    return getProject().currentSessionTag
  }
  return undefined
}

export function getCurrentSessionTitle(
  sessionId: SessionId,
): string | undefined {
  // Only returns title for current session (the only one we cache)
  if (sessionId === getSessionId()) {
    return getProject().currentSessionTitle
  }
  return undefined
}

export function getCurrentSessionAgentColor(): string | undefined {
  return getProject().currentSessionAgentColor
}

/**
 * Restore session metadata into in-memory cache on resume.
 * Populates the cache so metadata is available for display (e.g. the
 * agent banner) and re-appended on session exit via reAppendSessionMetadata.
 */
export function restoreSessionMetadata(meta: {
  customTitle?: string
  tag?: string
  agentName?: string
  agentColor?: string
  agentSetting?: string
  mode?: LegacySessionMode
  threadGoal?: ThreadGoal | null
  worktreeSession?: PersistedWorktreeSession | null
  prNumber?: number
  prUrl?: string
  prRepository?: string
}): void {
  const project = getProject()
  // ??= so --name (cacheSessionTitle) wins over the resumed
  // session's title. REPL.tsx clears before calling, so /resume is unaffected.
  if (meta.customTitle) project.currentSessionTitle ??= meta.customTitle
  if (meta.tag !== undefined) project.currentSessionTag = meta.tag || undefined
  if (meta.agentName) project.currentSessionAgentName = meta.agentName
  if (meta.agentColor) project.currentSessionAgentColor = meta.agentColor
  if (meta.agentSetting) project.currentSessionAgentSetting = meta.agentSetting
  const mode = normalizeSessionMode(meta.mode)
  if (mode) project.currentSessionMode = mode
  if (meta.threadGoal !== undefined)
    project.currentSessionThreadGoal = meta.threadGoal
  if (meta.worktreeSession !== undefined)
    project.currentSessionWorktree = meta.worktreeSession
  if (meta.prNumber !== undefined)
    project.currentSessionPrNumber = meta.prNumber
  if (meta.prUrl) project.currentSessionPrUrl = meta.prUrl
  if (meta.prRepository) project.currentSessionPrRepository = meta.prRepository
}

/**
 * Clear all cached session metadata (title, tag, agent name/color).
 * Called when /clear creates a new session so stale metadata
 * from the previous session does not leak into the new one.
 */
export function clearSessionMetadata(): void {
  const project = getProject()
  project.currentSessionTitle = undefined
  project.currentSessionTag = undefined
  project.currentSessionAgentName = undefined
  project.currentSessionAgentColor = undefined
  project.currentSessionLastPrompt = undefined
  project.currentSessionAgentSetting = undefined
  project.currentSessionMode = undefined
  project.currentSessionThreadGoal = undefined
  project.currentSessionWorktree = undefined
  project.currentSessionPrNumber = undefined
  project.currentSessionPrUrl = undefined
  project.currentSessionPrRepository = undefined
}

/**
 * Re-append cached session metadata (custom title, tag) to the end of the
 * transcript file. Call this after compaction so the metadata stays within
 * the 16KB tail window that readLiteMetadata reads during progressive loading.
 * Without this, enough post-compaction messages can push the metadata entry
 * out of the window, causing `--resume` to show the auto-generated firstPrompt
 * instead of the user-set session name.
 */
export function reAppendSessionMetadata(): void {
  getProject().reAppendSessionMetadata()
}

export async function saveAgentName(
  sessionId: UUID,
  agentName: string,
  fullPath?: string,
  source: 'user' | 'auto' = 'user',
) {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, { type: 'agent-name', agentName, sessionId })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionAgentName = agentName
    void updateSessionName(agentName)
  }
  logEvent('tengu_agent_name_set', {
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

export async function saveAgentColor(
  sessionId: UUID,
  agentColor: string,
  fullPath?: string,
) {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'agent-color',
    agentColor,
    sessionId,
  })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionAgentColor = agentColor
  }
  logEvent('tengu_agent_color_set', {})
}

/**
 * Cache the session agent setting. Written to disk by materializeSessionFile
 * on the first user message, and re-stamped by reAppendSessionMetadata on exit.
 * Cache-only here to avoid creating metadata-only session files at startup.
 */
export function saveAgentSetting(agentSetting: string): void {
  getProject().currentSessionAgentSetting = agentSetting
}

/**
 * Cache a session title set at startup (--name). Written to disk by
 * materializeSessionFile on the first user message. Cache-only here so no
 * orphan metadata-only file is created before the session ID is finalized.
 */
export function cacheSessionTitle(customTitle: string): void {
  getProject().currentSessionTitle = customTitle
}

/**
 * Cache the session mode. Written to disk by materializeSessionFile on the
 * first user message, and re-stamped by reAppendSessionMetadata on exit.
 * Cache-only here to avoid creating metadata-only session files at startup.
 */
export function saveMode(mode: SessionMode): void {
  getProject().currentSessionMode = mode
}

/**
 * Record the session's worktree state for --resume. Written to disk by
 * materializeSessionFile on the first user message and re-stamped by
 * reAppendSessionMetadata on exit. Pass null when exiting a worktree
 * so --resume knows not to cd back into it.
 */
export function saveWorktreeState(
  worktreeSession: PersistedWorktreeSession | null,
): void {
  // Strip ephemeral fields (creationDurationMs, usedSparsePaths) that callers
  // may pass via full WorktreeSession objects — TypeScript structural typing
  // allows this, but we don't want them serialized to the transcript.
  const stripped: PersistedWorktreeSession | null = worktreeSession
    ? {
        originalCwd: worktreeSession.originalCwd,
        worktreePath: worktreeSession.worktreePath,
        worktreeName: worktreeSession.worktreeName,
        worktreeBranch: worktreeSession.worktreeBranch,
        originalBranch: worktreeSession.originalBranch,
        originalHeadCommit: worktreeSession.originalHeadCommit,
        sessionId: worktreeSession.sessionId,
        tmuxSessionName: worktreeSession.tmuxSessionName,
        hookBased: worktreeSession.hookBased,
        ...(worktreeSession.borrowed ? { borrowed: worktreeSession.borrowed } : {}),
      }
    : null
  const project = getProject()
  project.currentSessionWorktree = stripped
  // Write eagerly when the file already exists (mid-session enter/exit).
  // For --worktree startup, sessionFile is null — materializeSessionFile
  // will write it on the first message via reAppendSessionMetadata.
  if (project.sessionFile) {
    appendEntryToFile(project.sessionFile, {
      type: 'worktree-state',
      worktreeSession: stripped,
      sessionId: getSessionId(),
    })
  }
}

/**
 * Extracts the session ID from a log.
 * For lite logs, uses the sessionId field directly.
 * For full logs, extracts from the first message.
 */
export function getSessionIdFromLog(log: LogOption): UUID | undefined {
  // For lite logs, use the direct sessionId field
  if (log.sessionId) {
    return log.sessionId as UUID
  }
  // Fall back to extracting from first message (full logs)
  return log.messages[0]?.sessionId as UUID | undefined
}

/**
 * Checks if a log is a lite log that needs full loading.
 * Lite logs have messages: [] and sessionId set.
 */
export function isLiteLog(log: LogOption): boolean {
  return log.messages.length === 0 && log.sessionId !== undefined
}

/**
 * Loads full messages for a lite log by reading its JSONL file.
 * Returns a new LogOption with populated messages array.
 * If the log is already full or loading fails, returns the original log.
 */
export async function loadFullLog(log: LogOption): Promise<LogOption> {
  // If already full, return as-is
  if (!isLiteLog(log)) {
    return log
  }

  // Use the fullPath from the index entry directly
  const sessionFile = log.fullPath
  if (!sessionFile) {
    return log
  }

  try {
    const {
      messages,
      summaries,
      customTitles,
      tags,
      agentNames,
      agentColors,
      agentSettings,
      prNumbers,
      prUrls,
      prRepositories,
      modes,
      threadGoals,
      completedGoalIds,
      worktreeStates,
      fileHistorySnapshots,
      attributionSnapshots,
      contentReplacements,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
      activeConversationTip,
    } = await loadTranscriptFile(sessionFile)

    if (messages.size === 0) {
      return log
    }

    const activeConversation = selectActiveConversation(
      messages,
      leafUuids,
      activeConversationTip,
    )
    if (!activeConversation.sessionId) {
      return log
    }

    const transcript = activeConversation.messages
    const mostRecentLeaf = activeConversation.tip
    // Active tip's sessionId — forked sessions copy chain[0] from the source, but
    // metadata entries (custom-title etc.) are keyed by the current session.
    const sessionId = activeConversation.sessionId
    return {
      ...log,
      messages: removeExtraFields(transcript),
      firstPrompt:
        transcript.length > 0 ? extractFirstPrompt(transcript) : log.firstPrompt,
      messageCount: countVisibleMessages(transcript),
      summary: mostRecentLeaf ? summaries.get(mostRecentLeaf.uuid) : undefined,
      customTitle: sessionId ? customTitles.get(sessionId) : log.customTitle,
      tag: sessionId ? tags.get(sessionId) : log.tag,
      agentName: sessionId
        ? agentNames.get(sessionId) ?? transcript[0]?.agentName
        : log.agentName,
      agentColor: sessionId ? agentColors.get(sessionId) : log.agentColor,
      agentSetting: sessionId ? agentSettings.get(sessionId) : log.agentSetting,
      mode: sessionId ? modes.get(sessionId) : normalizeSessionMode(log.mode),
      completedGoalIds: [...completedGoalIds],
      threadGoal: threadGoals.has(sessionId)
        ? (threadGoals.get(sessionId) ?? null)
        : undefined,
      worktreeSession:
        sessionId && worktreeStates.has(sessionId)
          ? worktreeStates.get(sessionId)
          : log.worktreeSession,
      prNumber: sessionId ? prNumbers.get(sessionId) : log.prNumber,
      prUrl: sessionId ? prUrls.get(sessionId) : log.prUrl,
      prRepository: sessionId
        ? prRepositories.get(sessionId)
        : log.prRepository,
      gitBranch: mostRecentLeaf?.gitBranch ?? log.gitBranch,
      isSidechain: transcript[0]?.isSidechain ?? log.isSidechain,
      teamName: transcript[0]?.teamName ?? log.teamName,
      leafUuid: mostRecentLeaf?.uuid,
      fileHistorySnapshots: buildFileHistorySnapshotChain(
        fileHistorySnapshots,
        transcript,
      ),
      attributionSnapshots: buildAttributionSnapshotChain(
        attributionSnapshots,
        transcript,
      ),
      contentReplacements: sessionId
        ? (contentReplacements.get(sessionId) ?? [])
        : log.contentReplacements,
      // Filter to the resumed session's entries. loadTranscriptFile reads
      // the file sequentially so the array is already in commit order;
      // filter preserves that.
      contextCollapseCommits: sessionId
        ? contextCollapseCommits.filter(e => e.sessionId === sessionId)
        : undefined,
      contextCollapseSnapshot:
        sessionId && contextCollapseSnapshot?.sessionId === sessionId
          ? contextCollapseSnapshot
          : undefined,
    }
  } catch {
    // If loading fails, return the original log
    return log
  }
}

/**
 * Searches for sessions by custom title match.
 * Returns matches sorted by recency (newest first).
 * Uses case-insensitive matching for better UX.
 * Deduplicates by sessionId (keeps most recent per session).
 * Searches across same-repo worktrees by default.
 */
export async function searchSessionsByCustomTitle(
  query: string,
  options?: { limit?: number; exact?: boolean },
): Promise<LogOption[]> {
  const { limit, exact } = options || {}
  // Use worktree-aware loading to search across same-repo sessions
  const worktreePaths = await getWorktreePaths(getOriginalCwd())
  const allStatLogs = await getStatOnlyLogsForWorktrees(worktreePaths)
  // Enrich all logs to access customTitle metadata
  const { logs } = await enrichLogs(allStatLogs, 0, allStatLogs.length)
  const normalizedQuery = query.toLowerCase().trim()

  const matchingLogs = logs.filter(log => {
    const title = log.customTitle?.toLowerCase().trim()
    if (!title) return false
    return exact ? title === normalizedQuery : title.includes(normalizedQuery)
  })

  // Deduplicate by sessionId - multiple logs can have the same sessionId
  // if they're different branches of the same conversation. Keep most recent.
  const sessionIdToLog = new Map<UUID, LogOption>()
  for (const log of matchingLogs) {
    const sessionId = getSessionIdFromLog(log)
    if (sessionId) {
      const existing = sessionIdToLog.get(sessionId)
      if (!existing || log.modified > existing.modified) {
        sessionIdToLog.set(sessionId, log)
      }
    }
  }
  const deduplicated = Array.from(sessionIdToLog.values())

  // Sort by recency
  deduplicated.sort((a, b) => b.modified.getTime() - a.modified.getTime())

  // Apply limit if specified
  if (limit) {
    return deduplicated.slice(0, limit)
  }

  return deduplicated
}

/**
 * Metadata entry types that can appear before a compact boundary but must
 * still be loaded (they're session-scoped, not message-scoped).
 * Kept as raw JSON string markers for cheap line filtering during streaming.
 */
const METADATA_TYPE_MARKERS = [
  '"type":"summary"',
  '"type":"custom-title"',
  '"type":"tag"',
  '"type":"archived"',
  '"type":"agent-name"',
  '"type":"agent-color"',
  '"type":"agent-setting"',
  '"type":"mode"',
  '"type":"thread-goal-updated"',
  '"type":"thread-goal-cleared"',
  '"type":"worktree-state"',
  '"type":"pr-link"',
]
const METADATA_MARKER_BUFS = METADATA_TYPE_MARKERS.map(m => Buffer.from(m))
const METADATA_PREFIX_BOUND =
  1 + Math.max(...METADATA_MARKER_BUFS.map(marker => marker.length))

// null = carry spans whole chunk. Skips concat when carry provably isn't
// a metadata line (markers sit at byte 1 after `{`).
function resolveMetadataBuf(
  carry: Buffer | null,
  chunkBuf: Buffer,
): Buffer | null {
  if (carry === null || carry.length === 0) return chunkBuf
  if (carry.length < METADATA_PREFIX_BOUND) {
    return Buffer.concat([carry, chunkBuf])
  }
  if (carry[0] === 0x7b /* { */) {
    for (const m of METADATA_MARKER_BUFS) {
      if (carry.compare(m, 0, m.length, 1, 1 + m.length) === 0) {
        return Buffer.concat([carry, chunkBuf])
      }
    }
  }
  const firstNl = chunkBuf.indexOf(0x0a)
  return firstNl === -1 ? null : chunkBuf.subarray(firstNl + 1)
}

/**
 * Lightweight forward scan of [0, endOffset) collecting only metadata-entry lines.
 * Uses raw Buffer chunks and byte-level marker matching — no readline, no per-line
 * string conversion for the ~99% of lines that are message content.
 *
 * Fast path: if a chunk contains zero markers (the common case — metadata entries
 * are <50 per session), the entire chunk is skipped without line splitting.
 */
async function scanPreBoundaryMetadata(
  filePath: string,
  endOffset: number,
): Promise<string[]> {
  const { createReadStream } = await import('fs')
  const NEWLINE = 0x0a

  const stream = createReadStream(filePath, { end: endOffset - 1 })
  const metadataLines: string[] = []
  let carry: Buffer | null = null

  for await (const chunk of stream) {
    const chunkBuf = chunk as Buffer
    const buf = resolveMetadataBuf(carry, chunkBuf)
    if (buf === null) {
      carry = null
      continue
    }

    // Fast path: most chunks contain zero metadata markers. Skip line splitting.
    let hasAnyMarker = false
    for (const m of METADATA_MARKER_BUFS) {
      if (buf.includes(m)) {
        hasAnyMarker = true
        break
      }
    }

    if (hasAnyMarker) {
      let lineStart = 0
      let nl = buf.indexOf(NEWLINE)
      while (nl !== -1) {
        // Bounded marker check: only look within this line's byte range
        for (const m of METADATA_MARKER_BUFS) {
          const mIdx = buf.indexOf(m, lineStart)
          if (mIdx !== -1 && mIdx < nl) {
            metadataLines.push(buf.toString('utf-8', lineStart, nl))
            break
          }
        }
        lineStart = nl + 1
        nl = buf.indexOf(NEWLINE, lineStart)
      }
      carry = buf.subarray(lineStart)
    } else {
      // No markers in this chunk — just preserve the incomplete trailing line
      const lastNl = buf.lastIndexOf(NEWLINE)
      carry = lastNl >= 0 ? buf.subarray(lastNl + 1) : buf
    }

    // Guard against quadratic carry growth for pathological huge lines
    // (e.g., a 10 MB tool-output line with no newline). Real metadata entries
    // are <1 KB, so if carry exceeds this we're mid-message-content — drop it.
    if (carry.length > 64 * 1024) carry = null
  }

  // Final incomplete line (no trailing newline at endOffset)
  if (carry !== null && carry.length > 0) {
    for (const m of METADATA_MARKER_BUFS) {
      if (carry.includes(m)) {
        metadataLines.push(carry.toString('utf-8'))
        break
      }
    }
  }

  return metadataLines
}

// Strict readers prove every record is an object before applying any entries.
// Reuse those objects and decode only one line at a time. The normal JSONL
// reader deliberately skips malformed records, which would weaken that proof.
function parseStrictTranscriptEntries(buf: Buffer): Entry[] {
  const entries: Entry[] = []
  let start = 0
  while (start < buf.length) {
    const newline = buf.indexOf(0x0a, start)
    const end = newline === -1 ? buf.length : newline
    const line = buf.toString('utf8', start, end)
    start = end + 1
    if (!line.trim()) continue
    const entry: unknown = JSON.parse(line)
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid transcript entry')
    }
    entries.push(entry as Entry)
  }
  return entries
}

/**
 * Loads all messages, summaries, and file history snapshots from a transcript file.
 * Returns the messages, summaries, custom titles, tags, file history snapshots, and attribution snapshots.
 */
export async function loadTranscriptFile(
  filePath: string,
  opts?: {
    keepAllLeaves?: boolean
    keepCompactedHistory?: boolean
    maxReadBytes?: number
    displayStartMessageUuids?: readonly string[]
    /** Exact newline-aligned prefix for durable resume proof. */
    prefixBytes?: number
    strict?: boolean
    /** Propagate failed reads without enabling strict JSONL validation. */
    throwOnReadError?: boolean
  },
): Promise<{
  messages: Map<UUID, TranscriptMessage>
  summaries: Map<UUID, string>
  customTitles: Map<UUID, string>
  tags: Map<UUID, string>
  archived: Map<UUID, boolean>
  agentNames: Map<UUID, string>
  agentColors: Map<UUID, string>
  agentSettings: Map<UUID, string>
  prNumbers: Map<UUID, number>
  prUrls: Map<UUID, string>
  prRepositories: Map<UUID, string>
  modes: Map<UUID, SessionMode>
  threadGoals: Map<UUID, ThreadGoal | null>
  completedGoalIds: ReadonlySet<string>
  worktreeStates: Map<UUID, PersistedWorktreeSession | null>
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>
  contentReplacements: Map<UUID, ContentReplacementRecord[]>
  orderedContentReplacements: ContentReplacementRecord[]
  agentContentReplacements: Map<AgentId, ContentReplacementRecord[]>
  contextCollapseCommits: ContextCollapseCommitEntry[]
  contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
  queueOperations: SessionQueueOperation[]
  questionLifecycles: import('./pendingQuestions.js').QuestionJournalEntry[]
  leafUuids: Set<UUID>
  sourceTruncated: boolean
  sourceBytesRead: number
  activeConversationTip: ActiveConversationTipEntry | undefined
  legacyProgressUuids?: ReadonlySet<UUID>
}> {
  const relocationId = basename(filePath, '.jsonl')
  if (validateUuid(relocationId)) assertSessionNotMoving(relocationId)
  const messages = new Map<UUID, TranscriptMessage>()
  const summaries = new Map<UUID, string>()
  const customTitles = new Map<UUID, string>()
  const tags = new Map<UUID, string>()
  const archived = new Map<UUID, boolean>()
  const agentNames = new Map<UUID, string>()
  const agentColors = new Map<UUID, string>()
  const agentSettings = new Map<UUID, string>()
  const prNumbers = new Map<UUID, number>()
  const prUrls = new Map<UUID, string>()
  const prRepositories = new Map<UUID, string>()
  const modes = new Map<UUID, SessionMode>()
  const threadGoals = new Map<UUID, ThreadGoal | null>()
  const completedGoalIds = new Set<string>()
  const worktreeStates = new Map<UUID, PersistedWorktreeSession | null>()
  const fileHistorySnapshots = new Map<UUID, FileHistorySnapshotMessage>()
  const attributionSnapshots = new Map<UUID, AttributionSnapshotMessage>()
  const contentReplacements = new Map<UUID, ContentReplacementRecord[]>()
  const orderedContentReplacements: ContentReplacementRecord[] = []
  const agentContentReplacements = new Map<
    AgentId,
    ContentReplacementRecord[]
  >()
  // Array, not Map — commit order matters (nested collapses).
  const contextCollapseCommits: ContextCollapseCommitEntry[] = []
  // Last-wins — later entries supersede.
  let contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
  const queueOperations: SessionQueueOperation[] = []
  const questionLifecycles: import('./pendingQuestions.js').QuestionJournalEntry[] = []
  let sourceTruncated = false
  let sourceBytesRead = 0
  let activeConversationTip: ActiveConversationTipEntry | undefined
  let activeConversationRoot: UUID | null | undefined
  let legacyProgressUuids: Set<UUID> | undefined
  const activeConversationDescendants = new Set<UUID>()

  // Session-scoped metadata entries. Both passes below read them — the
  // pre-boundary metadata-only scan and the main entry walk — so the dispatch
  // lives here once: a new metadata entry type added to only one of the two
  // copies would load from short transcripts and silently vanish from
  // compacted ones. Returns whether the entry was one of these types.
  const applySessionMetadataEntry = (entry: Entry): boolean => {
    if (entry.type === 'summary' && entry.leafUuid) {
      summaries.set(entry.leafUuid, entry.summary)
    } else if (entry.type === 'custom-title' && entry.sessionId) {
      setLatestMapValue(customTitles, entry.sessionId, entry.customTitle)
    } else if (entry.type === 'tag' && entry.sessionId) {
      setLatestMapValue(tags, entry.sessionId, entry.tag)
    } else if (entry.type === 'archived' && entry.sessionId) {
      setLatestMapValue(archived, entry.sessionId, entry.archived === true)
    } else if (entry.type === 'agent-name' && entry.sessionId) {
      setLatestMapValue(agentNames, entry.sessionId, entry.agentName)
    } else if (entry.type === 'agent-color' && entry.sessionId) {
      setLatestMapValue(agentColors, entry.sessionId, entry.agentColor)
    } else if (entry.type === 'agent-setting' && entry.sessionId) {
      setLatestMapValue(agentSettings, entry.sessionId, entry.agentSetting)
    } else if (entry.type === 'mode' && entry.sessionId) {
      const mode = normalizeSessionMode(entry.mode)
      if (mode) setLatestMapValue(modes, entry.sessionId, mode)
    } else if (
      entry.type === 'thread-goal-updated' ||
      entry.type === 'thread-goal-cleared'
    ) {
      applyThreadGoalEntry(threadGoals, entry, completedGoalIds)
    } else if (entry.type === 'worktree-state' && entry.sessionId) {
      setLatestMapValue(worktreeStates, entry.sessionId, entry.worktreeSession)
    } else if (entry.type === 'pr-link' && entry.sessionId) {
      setLatestMapValue(prNumbers, entry.sessionId, entry.prNumber)
      setLatestMapValue(prUrls, entry.sessionId, entry.prUrl)
      setLatestMapValue(prRepositories, entry.sessionId, entry.prRepository)
    } else {
      return false
    }
    return true
  }

  try {
    // For large transcripts, avoid materializing megabytes of stale content.
    // Single forward chunked read: attribution-snapshot lines are skipped at
    // the fd level (never buffered), compact boundaries truncate the
    // accumulator in-stream. Peak allocation is the OUTPUT size, not the
    // file size — a 151 MB session that is 84% stale attr-snaps allocates
    // ~32 MB instead of 159+64 MB. This matters because mimalloc does not
    // return those pages to the OS even after JS-level GC frees the backing
    // buffers (measured: arrayBuffers=0 after Bun.gc(true) but RSS stuck at
    // ~316 MB on the old scan+strip path vs ~155 MB here).
    //
    // Pre-boundary metadata (agent-setting, mode, pr-link, etc.) is recovered
    // via a cheap byte-level forward scan of [0, boundary).
    let buf: Buffer | null = null
    let metadataLines: string[] | null = null
    if (opts?.prefixBytes !== undefined) {
      const prefixBytes = opts.prefixBytes
      if (!Number.isSafeInteger(prefixBytes) || prefixBytes <= 0) throw new Error('Invalid transcript prefix')
      const handle = await fsOpen(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size < prefixBytes) throw new Error('Transcript prefix is unavailable')
        buf = Buffer.alloc(prefixBytes)
        let offset = 0
        while (offset < prefixBytes) {
          const { bytesRead } = await handle.read(buf, offset, Math.min(64 * 1024, prefixBytes - offset), offset)
          if (!bytesRead) throw new Error('Incomplete transcript prefix')
          offset += bytesRead
        }
        if (buf[prefixBytes - 1] !== 10) throw new Error('Transcript prefix is not newline aligned')
        sourceBytesRead = prefixBytes
      } finally { await handle.close() }
    } else if (opts?.keepCompactedHistory) {
      const tail = await readDisplayTranscriptTail(
        filePath,
        opts.maxReadBytes ?? Number.MAX_SAFE_INTEGER,
        opts.displayStartMessageUuids,
      )
      buf = tail.buffer
      sourceTruncated = tail.truncated
      sourceBytesRead = tail.bytesRead
    } else if (!opts?.strict && !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP)) {
      const { size } = await stat(filePath)
      if (size > SKIP_PRECOMPACT_THRESHOLD) {
        const scan = await readTranscriptForLoad(filePath, size)
        buf = scan.postBoundaryBuf
        // >0 means we truncated pre-boundary bytes and must recover
        // session-scoped metadata from that range. A preservedSegment
        // boundary does not truncate (preserved messages are physically
        // pre-boundary), so offset stays 0 unless an EARLIER non-preserved
        // boundary already truncated — in which case the preserved messages
        // for the later boundary are post-that-earlier-boundary and were
        // kept, and we still want the metadata scan.
        if (scan.boundaryStartOffset > 0) {
          metadataLines = await scanPreBoundaryMetadata(
            filePath,
            scan.boundaryStartOffset,
          )
        }
      }
    }
    buf ??= await readFile(filePath)
    // Parse all recoverable branches before selecting a conversation. A linear
    // byte-level parent walk cannot establish the selector's leaf/timestamp
    // order or recover parallel assistant blocks and tool results. It also
    // cannot preserve last-wins duplicate payloads with first-insertion order.
    // Keep streaming attribution stripping and compaction skipping above, but
    // accept parsing dead forks rather than irreversibly dropping live content.

    // First pass: process metadata-only lines collected during the boundary scan.
    // These populate the session-scoped maps (agentSettings, modes, prNumbers,
    // etc.) for entries written before the compact boundary. Any overlap with
    // the post-boundary buffer is harmless — later values overwrite earlier ones.
    if (metadataLines && metadataLines.length > 0) {
      const metaEntries = parseJSONL<Entry>(
        Buffer.from(metadataLines.join('\n')),
      )
      for (const entry of metaEntries) {
        applySessionMetadataEntry(entry)
      }
    }

    const entries = opts?.strict
      ? parseStrictTranscriptEntries(buf)
      : parseJSONL<Entry>(buf)

    // Bridge map for legacy progress entries: progress_uuid → progress_parent_uuid.
    // PR #24099 removed progress from isTranscriptMessage, so old transcripts with
    // progress in the parentUuid chain would truncate at buildConversationChain
    // when messages.get(progressUuid) returns undefined. Since transcripts are
    // append-only (parents before children), we record each progress→parent link
    // as we see it, chain-resolving through consecutive progress entries, then
    // rewrite any subsequent message whose parentUuid lands in the bridge.
    const progressBridge = new Map<UUID, UUID | null>()

    for (const entry of entries) {
      // Legacy progress check runs before the Entry-typed else-if chain —
      // progress is not in the Entry union, so checking it after TypeScript
      // has narrowed `entry` intersects to `never`.
      if (isLegacyProgressEntry(entry)) {
        if (opts?.strict && opts.keepCompactedHistory) (legacyProgressUuids ??= new Set()).add(entry.uuid)
        // Chain-resolve through consecutive progress entries so a later
        // message pointing at the tail of a progress run bridges to the
        // nearest non-progress ancestor in one lookup.
        const parent = entry.parentUuid
        progressBridge.set(
          entry.uuid,
          parent && progressBridge.has(parent)
            ? (progressBridge.get(parent) ?? null)
            : parent,
        )
        continue
      }
      if (isTranscriptMessage(entry)) {
        const recorded = messages.get(entry.uuid as UUID)
        if (recorded?.isSidechain && entry.isSidechain && recorded.sessionId === entry.sessionId &&
            recorded.agentId === entry.agentId && recorded.type === entry.type &&
            ((entry.type === 'assistant' || entry.type === 'user') && entry.isVirtual && entry.codeMode ||
              entry.type === 'user' && entry.origin?.kind === 'task-notification' && entry.origin.taskType === 'code_mode')) {
          // Older workers could append the same Script receipt twice with a
          // new parent. Keep the original edge to recover the recorded chain.
          continue
        }
        if (entry.parentUuid && progressBridge.has(entry.parentUuid)) {
          entry.parentUuid = progressBridge.get(entry.parentUuid) ?? null
        }
        if (activeConversationTip && !entry.isSidechain) {
          // `null` is a meaningful root for an ordinary message: after a
          // rewind before the first prompt, the replacement turn starts a new
          // root chain and must advance the explicitly-null active tip. Only a
          // compact boundary may replace its physical null parent with the
          // logical pre-compaction parent.
          const parent = isCompactBoundaryMessage(entry)
            ? (entry.parentUuid ?? entry.logicalParentUuid)
            : entry.parentUuid
          // Prefix compaction's logical parent belongs to the summarized
          // prefix, while the selected tip can be in the preserved suffix.
          // Follow that boundary only when it explicitly retains this tip;
          // ancestry alone must not revive a discarded continuation.
          const preserved = isCompactBoundaryMessage(entry)
            ? resolvePreservedSegment(entry)
            : undefined
          const preservesActiveTip =
            entry.sessionId === activeConversationTip.sessionId &&
            activeConversationTip.tipUuid !== null &&
            (preserved?.durableUuids
              ? preserved.durableUuids.includes(activeConversationTip.tipUuid)
              : preserved?.tailUuid === activeConversationTip.tipUuid)
          const extendsActiveBranch =
            preservesActiveTip || (activeConversationRoot === null
              ? parent === null ||
                (parent !== null &&
                  activeConversationDescendants.has(parent))
              : parent === activeConversationRoot ||
                (parent !== null &&
                  activeConversationDescendants.has(parent)))
          if (extendsActiveBranch) {
            activeConversationDescendants.add(entry.uuid)
            if (entry.type === 'user' || entry.type === 'assistant') {
              activeConversationTip = {
                ...activeConversationTip,
                tipUuid: entry.uuid,
              }
            }
          }
        }
        messages.set(entry.uuid, entry)
        // Compact boundary: prior marble-origami-commit entries reference
        // messages that won't be in the post-boundary chain. The >5MB
        // backward-scan path discards them naturally by never reading the
        // pre-boundary bytes; the <5MB path reads everything, so discard
        // here. Without this, getStats().collapsedSpans in /context
        // overcounts (projectView silently skips the stale commits but
        // they're still in the log).
        if (isCompactBoundaryMessage(entry)) {
          contextCollapseCommits.length = 0
          contextCollapseSnapshot = undefined
        }
      } else if (entry.type === ACTIVE_CONVERSATION_TIP_TYPE) {
        activeConversationTip =
          parseActiveConversationTipEntry(entry) ?? undefined
        activeConversationRoot = activeConversationTip?.tipUuid
        activeConversationDescendants.clear()
        if (activeConversationTip) {
          for (const uuid of collectActiveConversationMetadataDescendants(
            messages.values(),
            activeConversationTip.tipUuid,
          )) {
            activeConversationDescendants.add(uuid)
          }
        }
      } else if (applySessionMetadataEntry(entry)) {
        // Handled above: session-scoped metadata shared with the pre-boundary pass.
      } else if (entry.type === 'file-history-snapshot') {
        fileHistorySnapshots.set(entry.messageId, entry)
      } else if (entry.type === 'attribution-snapshot') {
        attributionSnapshots.set(entry.messageId, entry)
      } else if (entry.type === 'content-replacement') {
        // Subagent decisions key by agentId (sidechain resume); main-thread
        // decisions key by sessionId (/resume).
        if (entry.agentId) {
          const existing = agentContentReplacements.get(entry.agentId) ?? []
          agentContentReplacements.set(entry.agentId, existing)
          existing.push(...entry.replacements)
        } else {
          const existing = contentReplacements.get(entry.sessionId) ?? []
          contentReplacements.set(entry.sessionId, existing)
          existing.push(...entry.replacements)
          orderedContentReplacements.push(...entry.replacements)
        }
      } else if (entry.type === 'marble-origami-commit') {
        contextCollapseCommits.push(entry)
      } else if (entry.type === 'marble-origami-snapshot') {
        contextCollapseSnapshot = entry
      } else if (entry.type === 'question-lifecycle') {
        questionLifecycles.push(entry)
      } else if (entry.type === 'queue-operation') {
        queueOperations.push({
          operation: entry.operation,
          ...(entry.queueVersion === 2 ? { queueVersion: 2 } : {}),
          timestamp: entry.timestamp,
          sessionId: entry.sessionId,
          ...(entry.uuid !== undefined ? { uuid: entry.uuid } : {}),
          ...(entry.agentId !== undefined ? { agentId: entry.agentId } : {}),
          ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
          ...(entry.content !== undefined ? { content: entry.content } : {}),
          ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
          ...(entry.operation === 'enqueue' ? {
            priorAssistantContext: parsePriorAssistantContext(entry.priorAssistantContext),
          } : {}),
        })
      }
    }
  } catch (error) {
    if (opts?.strict || opts?.throwOnReadError) throw error
    // File doesn't exist or can't be read
  }

  if (opts?.keepCompactedHistory) {
    applyDisplayPreservedSegmentRelinks(messages)
  } else {
    applyPreservedSegmentRelinks(messages)
  }
  applySnipRemovals(messages)

  if (activeConversationTip?.tipUuid) {
    const tip = messages.get(activeConversationTip.tipUuid)
    if (
      !tip ||
      tip.isSidechain ||
      (tip.type !== 'user' && tip.type !== 'assistant') ||
      tip.sessionId !== activeConversationTip.sessionId
    ) {
      activeConversationTip = undefined
    }
  }
  const fileSessionId = validateUuid(basename(filePath).replace(/\.jsonl$/, ''))
  if (
    activeConversationTip &&
    fileSessionId &&
    activeConversationTip.sessionId !== fileSessionId
  ) {
    activeConversationTip = undefined
  }

  // Compute leaf UUIDs once at load time
  // Only user/assistant messages should be considered as leaves for anchoring resume.
  // Other message types (system, attachment) are metadata or auxiliary and shouldn't
  // anchor a conversation chain.
  //
  // We use standard parent relationship for main chain detection, but also need to
  // handle cases where the last message is a system/metadata message.
  // For each conversation chain (identified by following parent links), the leaf
  // is the most recent user/assistant message.
  const allMessages = [...messages.values()]

  // Standard leaf computation using parent relationships
  const parentUuids = new Set(
    allMessages
      .map(msg => msg.parentUuid)
      .filter((uuid): uuid is UUID => uuid !== null),
  )

  // Find all terminal messages (messages with no children)
  const terminalMessages = allMessages.filter(msg => !parentUuids.has(msg.uuid))

  const leafUuids = new Set<UUID>()
  let hasCycle = false

  if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_pebble_leaf_prune', false)) {
    // Build a set of UUIDs that have user/assistant children
    // (these are mid-conversation nodes, not dead ends)
    const hasUserAssistantChild = new Set<UUID>()
    for (const msg of allMessages) {
      if (msg.parentUuid && (msg.type === 'user' || msg.type === 'assistant')) {
        hasUserAssistantChild.add(msg.parentUuid)
      }
    }

    // For each terminal message, walk back to find the nearest user/assistant ancestor.
    // Skip ancestors that already have user/assistant children - those are mid-conversation
    // nodes where the conversation continued (e.g., an assistant tool_use message whose
    // progress child is terminal, but whose tool_result child continues the conversation).
    for (const terminal of terminalMessages) {
      const seen = new Set<UUID>()
      let current: TranscriptMessage | undefined = terminal
      while (current) {
        if (seen.has(current.uuid)) {
          hasCycle = true
          break
        }
        seen.add(current.uuid)
        if (current.type === 'user' || current.type === 'assistant') {
          if (!hasUserAssistantChild.has(current.uuid)) {
            leafUuids.add(current.uuid)
          }
          break
        }
        current = current.parentUuid
          ? messages.get(current.parentUuid)
          : undefined
      }
    }
  } else {
    // Original leaf computation: walk back from terminal messages to find
    // the nearest user/assistant ancestor unconditionally
    for (const terminal of terminalMessages) {
      const seen = new Set<UUID>()
      let current: TranscriptMessage | undefined = terminal
      while (current) {
        if (seen.has(current.uuid)) {
          hasCycle = true
          break
        }
        seen.add(current.uuid)
        if (current.type === 'user' || current.type === 'assistant') {
          leafUuids.add(current.uuid)
          break
        }
        current = current.parentUuid
          ? messages.get(current.parentUuid)
          : undefined
      }
    }
  }

  if (hasCycle) {
    if (opts?.strict) throw new Error('Transcript parent cycle')
    logEvent('tengu_transcript_parent_cycle', {})
  }

  return {
    messages,
    summaries,
    customTitles,
    tags,
    archived,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    modes,
    threadGoals,
    completedGoalIds,
    worktreeStates,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    orderedContentReplacements,
    agentContentReplacements,
    contextCollapseCommits,
    contextCollapseSnapshot,
    queueOperations,
    questionLifecycles,
    leafUuids,
    sourceTruncated,
    sourceBytesRead,
    activeConversationTip,
    legacyProgressUuids,
  }
}

export async function loadDisplayTranscriptFromJsonlPath(
  filePath: string,
  options: { maxMessages: number; maxBytes: number; throwOnReadError?: boolean },
): Promise<{ messages: SerializedMessage[]; truncated: boolean }> {
  const loaded = await loadTranscriptFile(filePath, {
    keepCompactedHistory: true,
    maxReadBytes: options.maxBytes,
    throwOnReadError: options.throwOnReadError,
  })
  const active = selectActiveConversation(
    loaded.messages,
    loaded.leafUuids,
    loaded.activeConversationTip,
  )
  const tip = active.tip ?? undefined
  if (!tip) return { messages: [], truncated: loaded.sourceTruncated }

  const chain = buildDisplayConversationChain(loaded.messages, tip)
  const root = chain[0]
  const rootParentUuid = root
    ? root.parentUuid ??
      (isCompactBoundaryMessage(root) ? root.logicalParentUuid : undefined)
    : undefined
  const missingPredecessor = Boolean(
    rootParentUuid && !loaded.messages.has(rootParentUuid),
  )
  const capped = chain.length > options.maxMessages
  const retained = capped ? chain.slice(-options.maxMessages) : chain
  return {
    messages: removeExtraFields(retained),
    truncated:
      capped || (loaded.sourceTruncated && missingPredecessor),
  }
}

/**
 * Loads all messages, summaries, file history snapshots, and attribution snapshots from a specific session file.
 */
async function loadSessionFile(
  sessionId: UUID,
  options?: { keepAllLeaves?: boolean; keepCompactedHistory?: boolean },
): Promise<{
  messages: Map<UUID, TranscriptMessage>
  summaries: Map<UUID, string>
  customTitles: Map<UUID, string>
  tags: Map<UUID, string>
  agentNames: Map<UUID, string>
  agentColors: Map<UUID, string>
  agentSettings: Map<UUID, string>
  prNumbers: Map<UUID, number>
  prUrls: Map<UUID, string>
  prRepositories: Map<UUID, string>
  threadGoals: Map<UUID, ThreadGoal | null>
  completedGoalIds: ReadonlySet<string>
  worktreeStates: Map<UUID, PersistedWorktreeSession | null>
  modes: Map<UUID, SessionMode>
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>
  contentReplacements: Map<UUID, ContentReplacementRecord[]>
  orderedContentReplacements: ContentReplacementRecord[]
  contextCollapseCommits: ContextCollapseCommitEntry[]
  contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
  queueOperations: SessionQueueOperation[]
  leafUuids: Set<UUID>
  activeConversationTip: ActiveConversationTipEntry | undefined
}> {
  const sessionFile = join(
    getSessionProjectDir() ?? getProjectDir(getOriginalCwd()),
    `${sessionId}.jsonl`,
  )
  return loadTranscriptFile(sessionFile, options)
}

export type SessionQueueOperation = {
  queueVersion?: QueueOperationMessage['queueVersion']
  origin?: import('../types/message.js').MessageOrigin
  priorAssistantContext?: import('../types/message.js').PriorAssistantContext | null
  /**
   * Preserve reservation versus explicit cancellation verbs. A reservation
   * alone does not prove the input was accepted or had no external effects.
   */
  operation: QueueOperationMessage['operation']
  timestamp: string
  sessionId: string
  uuid?: UUID
  /**
   * Agent this notification was addressed to; undefined = main thread. Carried
   * on every operation, like `uuid` (`messageQueueManager.logOperation`).
   */
  agentId?: AgentId
  /**
   * Recorded on `enqueue` only, like `content`, and read there: it is how a
   * reader tells a user prompt from a task notification. A retraction is matched
   * by uuid alone, so repeating the mode on it told no reader anything.
   */
  mode?: string
  /**
   * Recorded on `enqueue` only. A prompt carrying images is a
   * `ContentBlockParam[]`, so this is not a string in every session. Absent for
   * a terminal prompt's pasted images, which live outside `command.value`
   * (`messageQueueManager.logOperation`).
   */
  content?: string | ContentBlockParam[]
}

/**
 * The queue-operation log in FILE order, which is call order (`enqueueWrite`
 * drains per file in push order). Order is load-bearing: one uuid can be
 * enqueued, retracted and enqueued again, so readers must replay rather than
 * fold the records into per-uuid sets (`app/sidecar/sessionResume.ts`).
 */
export async function getSessionQueueOperations(
  sessionId: string,
): Promise<{
  operations: SessionQueueOperation[]
  messageUuids: Set<UUID>
}> {
  const loaded = await loadSessionFile(sessionId as UUID, {
    keepAllLeaves: true,
    // Queue mutations can straddle compaction. Recover their whole ledger and
    // previously delivered UUIDs independently of the compacted model seed.
    keepCompactedHistory: true,
  })
  return projectSessionQueueOperations(loaded)
}

export function projectSessionQueueOperations(
  loaded: Pick<Awaited<ReturnType<typeof loadTranscriptFile>>, 'messages' | 'queueOperations'>,
): { operations: SessionQueueOperation[]; messageUuids: Set<UUID> } {
  const messageUuids = new Set(loaded.messages.keys())
  for (const message of loaded.messages.values()) {
    if (message.type === 'user' && !message.origin && !message.isVirtual && !message.sourceToolAssistantUUID &&
        isAcceptedInputBatch(message.acceptedInputUuids, message.uuid) &&
        !(Array.isArray(message.message.content) && message.message.content.some(block => block.type === 'tool_result'))) {
      for (const uuid of message.acceptedInputUuids) messageUuids.add(uuid as UUID)
    }
    if (message.type !== 'attachment') continue
    const attachment = message.attachment && typeof message.attachment === 'object' &&
      !Array.isArray(message.attachment) ? message.attachment as Record<string, unknown> : null
    if (attachment?.type !== 'queued_command' || attachment.commandMode !== 'prompt' ||
      attachment.origin || attachment.isMeta) continue
    const sourceUuid = validateUuid(attachment.source_uuid)
    if (sourceUuid) messageUuids.add(sourceUuid)
  }
  return {
    operations: loaded.queueOperations,
    messageUuids,
  }
}

/**
 * Clear the memoized session messages cache.
 * Call after compaction when old message UUIDs are no longer valid.
 */
export function clearSessionMessagesCache(): void {
  getSessionMessages.cache.clear?.()
}

/**
 * Check if a message UUID exists in the session storage
 */
export async function doesMessageExistInSession(
  sessionId: UUID,
  messageUuid: UUID,
): Promise<boolean> {
  const messageSet = await getSessionMessages(sessionId)
  return messageSet.has(messageUuid)
}

function getLatestSessionScopedValue<T>(values: Map<UUID, T>): T | undefined {
  let latest: T | undefined
  for (const value of values.values()) latest = value
  return latest
}

export async function getLastSessionLog(
  sessionId: UUID,
): Promise<LogOption | null> {
  // Single read: load all session data at once instead of reading the file twice
  const {
    messages,
    summaries,
    customTitles,
    tags,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    threadGoals,
    completedGoalIds,
    worktreeStates,
    modes,
    fileHistorySnapshots,
    attributionSnapshots,
    orderedContentReplacements,
    contextCollapseCommits,
    contextCollapseSnapshot,
    leafUuids,
    activeConversationTip,
  } = await loadSessionFile(sessionId)
  if (messages.size === 0) return null
  // Prime getSessionMessages cache so recordTranscript (called after REPL
  // mount on --resume) skips a second full file load. -170~227ms on large sessions.
  // Guard: only prime if cache is empty. Mid-session callers (e.g. IssueFeedback)
  // may call getLastSessionLog on the current session — overwriting a live cache
  // with a stale disk snapshot would lose unflushed UUIDs and break dedup.
  if (!getSessionMessages.cache.has(sessionId)) {
    getSessionMessages.cache.set(
      sessionId,
      Promise.resolve(new Set(messages.keys())),
    )
  }

  const activeConversation = selectActiveConversation(
    messages,
    leafUuids,
    activeConversationTip,
  )
  if (!activeConversation.sessionId) return null
  const transcript = activeConversation.messages
  const lastMessage = activeConversation.tip
  const fallbackMessage = findLatestMessage(
    messages.values(),
    m => !m.isSidechain && (m.type === 'user' || m.type === 'assistant'),
  )
  if (!fallbackMessage) return null

  const summary = lastMessage ? summaries.get(lastMessage.uuid) : undefined
  const leafSessionId = lastMessage?.sessionId as UUID | undefined
  if (leafSessionId && leafSessionId !== sessionId) {
    logForDebugging(
      `Transcript identity drift: file ${sessionId} contains latest message stamped ${leafSessionId}`,
      { level: 'warn' },
    )
  }
  const customTitle = getLatestSessionScopedValue(customTitles)
  const tag = getLatestSessionScopedValue(tags)
  const agentSetting = getLatestSessionScopedValue(agentSettings)
  const threadGoal = getLatestSessionScopedValue(threadGoals)
  const mixedSessionIds = new Set<UUID>([sessionId])
  for (const message of messages.values()) {
    if (message.sessionId) mixedSessionIds.add(message.sessionId as UUID)
  }
  const baseTranscript =
    transcript.length > 0
      ? transcript
      : buildConversationChain(messages, fallbackMessage)
  return {
    ...convertToLogOption(
      baseTranscript,
      0,
      summary,
      customTitle,
      buildFileHistorySnapshotChain(fileHistorySnapshots, transcript),
      tag,
      getTranscriptPathForSession(sessionId),
      buildAttributionSnapshotChain(attributionSnapshots, transcript),
      agentSetting,
      orderedContentReplacements,
      threadGoal !== undefined
        ? (threadGoal ?? null)
        : undefined,
    ),
    messages: removeExtraFields(transcript),
    messageCount: countVisibleMessages(transcript),
    completedGoalIds: [...completedGoalIds],
    leafUuid: lastMessage?.uuid,
    agentName: getLatestSessionScopedValue(agentNames) ?? baseTranscript[0]?.agentName,
    agentColor: getLatestSessionScopedValue(agentColors),
    prNumber: getLatestSessionScopedValue(prNumbers),
    prUrl: getLatestSessionScopedValue(prUrls),
    prRepository: getLatestSessionScopedValue(prRepositories),
    mode: messages.values().next().value?.type
      ? getLatestSessionScopedValue(modes)
      : undefined,
    worktreeSession: getLatestSessionScopedValue(worktreeStates),
    contextCollapseCommits: contextCollapseCommits.filter(
      e => mixedSessionIds.has(e.sessionId),
    ),
    contextCollapseSnapshot:
      contextCollapseSnapshot && mixedSessionIds.has(contextCollapseSnapshot.sessionId)
        ? contextCollapseSnapshot
        : undefined,
  }
}

/**
 * Loads the list of message logs
 * @param limit Optional limit on number of session files to load
 * @returns List of message logs sorted by date
 */
export async function loadMessageLogs(limit?: number): Promise<LogOption[]> {
  const sessionLogs = await fetchLogs(limit)
  // fetchLogs returns lite (stat-only) logs — enrich them to get metadata.
  // enrichLogs already filters out sidechains, empty sessions, etc.
  const { logs: enriched } = await enrichLogs(
    sessionLogs,
    0,
    sessionLogs.length,
  )

  // enrichLogs returns fresh unshared objects — mutate in place to avoid
  // re-spreading every 30-field LogOption just to renumber the index.
  const sorted = sortLogs(enriched)
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

/**
 * Loads message logs from all project directories.
 * @param limit Optional limit on number of session files to load per project (used when no index exists)
 * @returns List of message logs sorted by date
 */
export async function loadAllProjectsMessageLogs(
  limit?: number,
  options?: { skipIndex?: boolean; initialEnrichCount?: number },
): Promise<LogOption[]> {
  if (options?.skipIndex) {
    // Load all sessions with full message data (e.g. for /insights analysis)
    return loadAllProjectsMessageLogsFull(limit)
  }
  const result = await loadAllProjectsMessageLogsProgressive(
    limit,
    options?.initialEnrichCount ?? INITIAL_ENRICH_COUNT,
  )
  return result.logs
}

async function loadAllProjectsMessageLogsFull(
  limit?: number,
): Promise<LogOption[]> {
  const projectsDir = getProjectsDir()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const projectDirs = dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => join(projectsDir, dirent.name))

  const logsPerProject = await Promise.all(
    projectDirs.map(projectDir => getLogsWithoutIndex(projectDir, limit)),
  )
  const allLogs = logsPerProject.flat()

  // Deduplicate — same session+leaf can appear in multiple project dirs.
  // This path creates one LogOption per leaf, so use sessionId+leafUuid key.
  const deduped = new Map<string, LogOption>()
  for (const log of allLogs) {
    const key = `${log.sessionId ?? ''}:${log.leafUuid ?? ''}`
    const existing = deduped.get(key)
    if (!existing || log.modified.getTime() > existing.modified.getTime()) {
      deduped.set(key, log)
    }
  }

  // deduped values are fresh from getLogsWithoutIndex — safe to mutate
  const sorted = sortLogs([...deduped.values()])
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

export async function loadAllProjectsMessageLogsProgressive(
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
  options?: SessionLogEnrichmentOptions,
): Promise<SessionLogResult> {
  const projectsDir = getProjectsDir()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return { logs: [], allStatLogs: [], nextIndex: 0 }
  }

  const projectDirs = dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => join(projectsDir, dirent.name))

  const rawLogs: LogOption[] = []
  for (const projectDir of projectDirs) {
    rawLogs.push(...(await getSessionFilesLite(projectDir, limit)))
  }
  // Deduplicate — same session can appear in multiple project dirs
  const sorted = deduplicateLogsBySessionId(rawLogs)

  const { logs, nextIndex } = await enrichLogs(sorted, 0, initialEnrichCount, options)

  // Re-sort the enriched batch by corrected `modified` (enrichLogs replaces the
  // mtime-based value with the real last-activity timestamp). `allStatLogs`
  // stays in mtime order — nextIndex indexes into it for progressive loading.
  // enrichLogs returns fresh unshared objects — safe to mutate in place.
  const enrichedSorted = sortLogs(logs)
  enrichedSorted.forEach((log, i) => {
    log.value = i
  })
  return { logs: enrichedSorted, allStatLogs: sorted, nextIndex }
}

/**
 * Loads message logs from all worktrees of the same git repository.
 * Falls back to loadMessageLogs if no worktrees provided.
 *
 * Uses pure filesystem metadata for fast loading.
 *
 * @param worktreePaths Array of worktree paths (from getWorktreePaths)
 * @param limit Optional limit on number of session files to load per project
 * @returns List of message logs sorted by date
 */
/**
 * Result of loading session logs with progressive enrichment support.
 */
export type SessionLogResult = {
  /** Enriched logs ready for display */
  logs: LogOption[]
  /** Full stat-only list for progressive loading (call enrichLogs to get more) */
  allStatLogs: LogOption[]
  /** Index into allStatLogs where progressive loading should continue from */
  nextIndex: number
}

export async function loadSameRepoMessageLogs(
  worktreePaths: string[],
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<LogOption[]> {
  const result = await loadSameRepoMessageLogsProgressive(
    worktreePaths,
    limit,
    initialEnrichCount,
  )
  return result.logs
}

export async function loadSameRepoMessageLogsProgressive(
  worktreePaths: string[],
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<SessionLogResult> {
  logForDebugging(
    `/resume: loading sessions for cwd=${getOriginalCwd()}, worktrees=[${worktreePaths.join(', ')}]`,
  )
  const allStatLogs = await getStatOnlyLogsForWorktrees(worktreePaths, limit)
  logForDebugging(`/resume: found ${allStatLogs.length} session files on disk`)

  const { logs, nextIndex } = await enrichLogs(
    allStatLogs,
    0,
    initialEnrichCount,
  )

  // Re-sort by corrected `modified`: allStatLogs is ordered by file mtime, but
  // enrichLogs replaces mtime with the real last-activity timestamp, so the
  // enriched batch needs re-sorting. enrichLogs returns fresh unshared objects
  // — safe to mutate in place.
  const sorted = sortLogs(logs)
  sorted.forEach((log, i) => {
    log.value = i
  })
  return { logs: sorted, allStatLogs, nextIndex }
}

/**
 * Gets stat-only logs for worktree paths (no file reads).
 */
async function getStatOnlyLogsForWorktrees(
  worktreePaths: string[],
  limit?: number,
): Promise<LogOption[]> {
  const projectsDir = getProjectsDir()

  if (worktreePaths.length <= 1) {
    const cwd = getOriginalCwd()
    const projectDir = getProjectDir(cwd)
    return getSessionFilesLite(projectDir, undefined, cwd)
  }

  // On Windows, drive letter case can differ between git worktree list
  // output (e.g. C:/Users/...) and how paths were stored in project
  // directories (e.g. c:/Users/...). Use case-insensitive comparison.
  const caseInsensitive = process.platform === 'win32'

  // Sort worktree paths by sanitized prefix length (longest first) so
  // more specific matches take priority over shorter ones. Without this,
  // a short prefix like -code-myrepo could match -code-myrepo-worktree1
  // before the longer, more specific prefix gets a chance.
  const indexed = worktreePaths.map(wt => {
    const sanitized = sanitizePath(wt)
    return {
      path: wt,
      prefix: caseInsensitive ? sanitized.toLowerCase() : sanitized,
    }
  })
  indexed.sort((a, b) => b.prefix.length - a.prefix.length)

  const allLogs: LogOption[] = []
  const seenDirs = new Set<string>()

  let allDirents: Dirent[]
  try {
    allDirents = await readdir(projectsDir, { withFileTypes: true })
  } catch (e) {
    // Fall back to current project
    logForDebugging(
      `Failed to read projects dir ${projectsDir}, falling back to current project: ${e}`,
    )
    const projectDir = getProjectDir(getOriginalCwd())
    return getSessionFilesLite(projectDir, limit, getOriginalCwd())
  }

  for (const dirent of allDirents) {
    if (!dirent.isDirectory()) continue
    const dirName = caseInsensitive ? dirent.name.toLowerCase() : dirent.name
    if (seenDirs.has(dirName)) continue

    for (const { path: wtPath, prefix } of indexed) {
      if (dirName === prefix || dirName.startsWith(prefix + '-')) {
        seenDirs.add(dirName)
        allLogs.push(
          ...(await getSessionFilesLite(
            join(projectsDir, dirent.name),
            undefined,
            wtPath,
          )),
        )
        break
      }
    }
  }

  // Deduplicate by sessionId — the same session can appear in multiple
  // worktree project dirs. Keep the entry with the newest modified time.
  return deduplicateLogsBySessionId(allLogs)
}

/**
 * Retrieves the transcript for a specific agent by agentId.
 * Directly loads the agent-specific transcript file.
 * @param agentId The agent ID to search for
 * @returns The conversation chain and budget replacement records for the agent,
 *          or null if not found
 */
export async function getAgentTranscript(agentId: AgentId): Promise<{
  messages: Message[]
  contentReplacements: ContentReplacementRecord[]
} | null> {
  return getAgentTranscriptFromPath(agentId, getAgentTranscriptPath(agentId))
}

export async function getAgentTranscriptForSession(
  sessionId: string,
  agentId: AgentId,
): Promise<{
  messages: Message[]
  contentReplacements: ContentReplacementRecord[]
} | null> {
  return getAgentTranscriptFromPath(
    agentId,
    getAgentTranscriptPathForSession(sessionId, agentId),
  )
}

/**
 * Desktop display read with explicit work accounting. Agent resume continues to
 * use getAgentTranscriptForSession and never inherits these display limits.
 */
export async function getDisplayAgentTranscriptForSession(
  sessionId: string,
  agentId: AgentId,
  options: { maxBytes: number; maxMessages: number; startMessageUuids?: readonly string[] },
): Promise<{ messages: Message[]; bytesRead: number; truncated: boolean } | null> {
  try {
    const loaded = await loadTranscriptFile(
      getAgentTranscriptPathForSession(sessionId, agentId),
      {
        keepCompactedHistory: true, maxReadBytes: options.maxBytes,
        displayStartMessageUuids: options.startMessageUuids,
      },
    )
    const own = [...loaded.messages.values()].filter(
      message => message.agentId === agentId && message.isSidechain,
    )
    const parents = new Set<string | null>(own.map(message => message.parentUuid))
    const tip = findLatestMessage(own, message => !parents.has(message.uuid))
    const chain = tip
      ? buildDisplayConversationChain(loaded.messages, tip).filter(message => message.agentId === agentId)
      : []
    const startIndex = options.startMessageUuids?.length
      ? chain.findIndex(message => options.startMessageUuids!.includes(message.uuid))
      : -1
    const selected = startIndex >= 0 ? chain.slice(startIndex) : chain
    const capped = selected.length > options.maxMessages
    return {
      messages: (capped ? selected.slice(-options.maxMessages) : selected).map(
        ({ isSidechain, parentUuid, ...message }) => message,
      ),
      bytesRead: loaded.sourceBytesRead,
      // The display join reports this omission against its parent card instead
      // of presenting a suffix as a complete worker conversation.
      truncated: loaded.sourceTruncated || capped,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function getAgentTranscriptFromPath(
  agentId: AgentId,
  agentFile: string,
): Promise<{
  messages: Message[]
  contentReplacements: ContentReplacementRecord[]
} | null> {
  try {
    const { messages, agentContentReplacements } =
      await loadTranscriptFile(agentFile)

    // Find messages with matching agentId
    const agentMessages = Array.from(messages.values()).filter(
      msg => msg.agentId === agentId && msg.isSidechain,
    )

    if (agentMessages.length === 0) {
      return null
    }

    // Find the most recent leaf message with this agentId
    const parentUuids = new Set(agentMessages.map(msg => msg.parentUuid))
    const leafMessage = findLatestMessage(
      agentMessages,
      msg => !parentUuids.has(msg.uuid),
    )

    if (!leafMessage) {
      return null
    }

    // Build the conversation chain
    const transcript = buildConversationChain(messages, leafMessage)

    // Filter to only include messages with this agentId
    const agentTranscript = transcript.filter(msg => msg.agentId === agentId)

    return {
      // Convert TranscriptMessage[] to Message[]
      messages: agentTranscript.map(
        ({ isSidechain, parentUuid, ...msg }) => msg,
      ),
      contentReplacements: agentContentReplacements.get(agentId) ?? [],
    }
  } catch {
    return null
  }
}

/**
 * Extract agent IDs from progress messages in the conversation.
 * Agent/skill progress messages have type 'progress' with data.type
 * 'agent_progress' or 'skill_progress' and data.agentId.
 * This captures sync agents that emit progress messages during execution.
 */
export function extractAgentIdsFromMessages(messages: Message[]): string[] {
  const agentIds: string[] = []

  for (const message of messages) {
    if (
      message.type === 'progress' &&
      message.data &&
      typeof message.data === 'object' &&
      'type' in message.data &&
      (message.data.type === 'agent_progress' ||
        message.data.type === 'skill_progress') &&
      'agentId' in message.data &&
      typeof message.data.agentId === 'string'
    ) {
      agentIds.push(message.data.agentId)
    }
  }

  return uniq(agentIds)
}

/**
 * Extract teammate transcripts directly from AppState tasks.
 * In-process teammates store their messages in task.messages,
 * which is more reliable than loading from disk since each teammate turn
 * uses a random agentId for transcript storage.
 */
export function extractTeammateTranscriptsFromTasks(tasks: {
  [taskId: string]: {
    type: string
    identity?: { agentId: string }
    messages?: Message[]
  }
}): { [agentId: string]: Message[] } {
  const transcripts: { [agentId: string]: Message[] } = {}

  for (const task of Object.values(tasks)) {
    if (
      task.type === 'in_process_teammate' &&
      task.identity?.agentId &&
      task.messages &&
      task.messages.length > 0
    ) {
      transcripts[task.identity.agentId] = task.messages
    }
  }

  return transcripts
}

/**
 * Load subagent transcripts for the given agent IDs
 */
export async function loadSubagentTranscripts(
  agentIds: string[],
): Promise<{ [agentId: string]: Message[] }> {
  const results = await Promise.all(
    agentIds.map(async agentId => {
      try {
        const result = await getAgentTranscript(asAgentId(agentId))
        if (result && result.messages.length > 0) {
          return { agentId, transcript: result.messages }
        }
        return null
      } catch {
        // Skip if transcript can't be loaded
        return null
      }
    }),
  )

  const transcripts: { [agentId: string]: Message[] } = {}
  for (const result of results) {
    if (result) {
      transcripts[result.agentId] = result.transcript
    }
  }
  return transcripts
}

// Globs the session's subagents dir directly — unlike AppState.tasks, this survives task eviction.
export async function loadAllSubagentTranscriptsFromDisk(): Promise<{
  [agentId: string]: Message[]
}> {
  const subagentsDir = join(
    getSessionProjectDir() ?? getProjectDir(getOriginalCwd()),
    getSessionId(),
    'subagents',
  )
  let entries: Dirent[]
  try {
    entries = await readdir(subagentsDir, { withFileTypes: true })
  } catch {
    return {}
  }
  // Filename format is the inverse of getAgentTranscriptPath() — keep in sync.
  const agentIds = entries
    .filter(
      d =>
        d.isFile() && d.name.startsWith('agent-') && d.name.endsWith('.jsonl'),
    )
    .map(d => d.name.slice('agent-'.length, -'.jsonl'.length))
  return loadSubagentTranscripts(agentIds)
}

// Exported so useLogMessages can sync-compute the last loggable uuid
// without awaiting recordTranscript's return value (race-free hint tracking).
export { isLoggableMessage }

function collectReplIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>()
  const codeModeIds = new Set(messages.flatMap(m =>
    (m.type === 'assistant' || m.type === 'user') && m.codeMode
      ? [m.codeMode.cellId] : [],
  ))
  for (const m of messages) {
    if ((m.type === 'assistant' || m.type === 'user') && m.codeMode) continue
    if (m.type === 'assistant' && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (b.type === 'tool_use' && b.name === 'REPL' && !codeModeIds.has(b.id)) {
          ids.add(b.id)
        }
      }
    }
  }
  return ids
}

/**
 * For external users, make REPL invisible in the persisted transcript: strip
 * REPL tool_use/tool_result pairs and promote isVirtual messages to real. On
 * --resume the model then sees a coherent native-tool-call history (assistant
 * called Bash, got result, called Read, got result) without the REPL wrapper.
 * Ant transcripts keep the wrapper so /share training data sees REPL usage.
 *
 * replIds is pre-collected from the FULL session array, not the slice being
 * transformed — recordTranscript receives incremental slices where the REPL
 * tool_use (earlier render) and its tool_result (later render, after async
 * execution) land in separate calls. A fresh per-call Set would miss the id
 * and leave an orphaned tool_result on disk.
 */
function transformMessagesForExternalTranscript(
  messages: Transcript,
  replIds: Set<string>,
): Transcript {
  return messages.flatMap(m => {
    // Code Mode retains its wrapper and display-only children verbatim.
    if ((m.type === 'assistant' || m.type === 'user') && m.codeMode) return [m]
    if (m.type === 'assistant' && Array.isArray(m.message.content)) {
      const content = m.message.content
      const hasRepl = content.some(
        b => b.type === 'tool_use' && replIds.has(b.id),
      )
      const filtered = hasRepl
        ? content.filter(
            b => !(b.type === 'tool_use' && replIds.has(b.id)),
          )
        : content
      if (filtered.length === 0) return []
      if (m.isVirtual) {
        const { isVirtual: _omit, ...rest } = m
        return [{ ...rest, message: { ...m.message, content: filtered } }]
      }
      if (filtered !== content) {
        return [{ ...m, message: { ...m.message, content: filtered } }]
      }
      return [m]
    }
    if (m.type === 'user' && Array.isArray(m.message.content)) {
      const content = m.message.content
      const hasRepl = content.some(
        b => b.type === 'tool_result' && replIds.has(b.tool_use_id),
      )
      const filtered = hasRepl
        ? content.filter(
            b => !(b.type === 'tool_result' && replIds.has(b.tool_use_id)),
          )
        : content
      if (filtered.length === 0) return []
      if (m.isVirtual) {
        const { isVirtual: _omit, ...rest } = m
        return [{ ...rest, message: { ...m.message, content: filtered } }]
      }
      if (filtered !== content) {
        return [{ ...m, message: { ...m.message, content: filtered } }]
      }
      return [m]
    }
    // string-content user, system, attachment
    if ('isVirtual' in m && m.isVirtual) {
      const { isVirtual: _omit, ...rest } = m
      return [rest]
    }
    return [m]
  }) as Transcript
}

export function cleanMessagesForLogging(
  messages: Message[],
  allMessages: readonly Message[] = messages,
): Transcript {
  const filtered = messages.filter(isLoggableMessage) as Transcript
  // Modern REPL source/results are model history, even before any child exists
  // or when validation/permission denies execution before tool.call. Keep this
  // build-scoped so a runtime opt-out cannot rewrite already-modern history.
  if (feature('CODE_MODE')) return filtered
  return getUserType() !== 'ant'
    ? transformMessagesForExternalTranscript(
        filtered,
        collectReplIds(allMessages),
      )
    : filtered
}

/**
 * Gets a log by its index
 * @param index Index in the sorted list of logs (0-based)
 * @returns Log data or null if not found
 */
export async function getLogByIndex(index: number): Promise<LogOption | null> {
  const logs = await loadMessageLogs()
  return logs[index] || null
}

/**
 * Looks up unresolved tool uses in the transcript by tool_use_id.
 * Returns the assistant message containing the tool_use, or null if not found
 * or the tool call already has a tool_result.
 */
export async function findUnresolvedToolUse(
  toolUseId: string,
): Promise<AssistantMessage | null> {
  try {
    const transcriptPath = getTranscriptPath()
    const { messages } = await loadTranscriptFile(transcriptPath)

    let toolUseMessage = null

    // Find the tool use but make sure there's not also a result
    for (const message of messages.values()) {
      if (message.type === 'assistant') {
        const content = message.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_use' && block.id === toolUseId) {
              toolUseMessage = message
              break
            }
          }
        }
      } else if (message.type === 'user') {
        const content = message.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block.type === 'tool_result' &&
              block.tool_use_id === toolUseId
            ) {
              // Found tool result, bail out
              return null
            }
          }
        }
      }
    }

    return toolUseMessage
  } catch {
    return null
  }
}

/**
 * Gets all session JSONL files in a project directory with their stats.
 * Returns a map of sessionId → {path, mtime, ctime, size}.
 * Stats are batched via Promise.all to avoid serial syscalls in the hot loop.
 */
export async function getSessionFilesWithMtime(
  projectDir: string,
): Promise<
  Map<string, { path: string; mtime: number; ctime: number; size: number }>
> {
  const sessionFilesMap = new Map<
    string,
    { path: string; mtime: number; ctime: number; size: number }
  >()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectDir, { withFileTypes: true })
  } catch {
    // Directory doesn't exist - return empty map
    return sessionFilesMap
  }

  const candidates: Array<{ sessionId: string; filePath: string }> = []
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) continue
    const sessionId = validateUuid(basename(dirent.name, '.jsonl'))
    if (!sessionId) continue
    candidates.push({ sessionId, filePath: join(projectDir, dirent.name) })
  }

  await Promise.all(
    candidates.map(async ({ sessionId, filePath }) => {
      try {
        const st = await stat(filePath)
        sessionFilesMap.set(sessionId, {
          path: filePath,
          mtime: st.mtime.getTime(),
          ctime: st.birthtime.getTime(),
          size: st.size,
        })
      } catch {
        logForDebugging(`Failed to stat session file: ${filePath}`)
      }
    }),
  )

  return sessionFilesMap
}

type LiteMetadata = {
  firstPrompt: string
  gitBranch?: string
  entrypoint?: string
  isSidechain: boolean
  projectPath?: string
  teamName?: string
  customTitle?: string
  summary?: string
  tag?: string
  agentSetting?: string
  prNumber?: number
  prUrl?: string
  prRepository?: string
  lastTimestamp?: string
  /**
   * Whether the scanned window holds any real conversation entry (`user` /
   * `assistant`). False for a transcript that carries only bookkeeping or
   * diagnostic entries — e.g. the `codex_stream_surface`/`codex_send_path`
   * telemetry `recordCodexStreamSurface` appends when no real session owns the
   * write. Distinct from an empty `firstPrompt`: a session whose first message
   * exceeds the read window has no extractable prompt but DOES have the entry,
   * so consumers that want "is there a conversation here" must read this rather
   * than test for the `'(session)'` title fallback below.
   */
  hasConversation?: boolean
  forked: boolean
  sessionBinding?: SessionBinding
}

/**
 * Loads all logs from a single session file with full message data.
 * Builds a LogOption for each leaf message in the file.
 */
export async function loadAllLogsFromSessionFile(
  sessionFile: string,
  projectPathOverride?: string,
): Promise<LogOption[]> {
  const {
    messages,
    summaries,
    customTitles,
    tags,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    modes,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    leafUuids,
  } = await loadTranscriptFile(sessionFile, { keepAllLeaves: true })

  if (messages.size === 0) return []

  const leafMessages: TranscriptMessage[] = []
  // Build parentUuid → children index once (O(n)), so trailing-message lookup is O(1) per leaf
  const childrenByParent = new Map<UUID, TranscriptMessage[]>()
  for (const msg of messages.values()) {
    if (leafUuids.has(msg.uuid)) {
      leafMessages.push(msg)
    } else if (msg.parentUuid) {
      const siblings = childrenByParent.get(msg.parentUuid)
      if (siblings) {
        siblings.push(msg)
      } else {
        childrenByParent.set(msg.parentUuid, [msg])
      }
    }
  }

  const logs: LogOption[] = []

  for (const leafMessage of leafMessages) {
    const chain = buildConversationChain(messages, leafMessage)
    if (chain.length === 0) continue

    // Append trailing messages that are children of the leaf
    const trailingMessages = childrenByParent.get(leafMessage.uuid)
    if (trailingMessages) {
      // ISO-8601 UTC timestamps are lexically sortable
      trailingMessages.sort((a, b) =>
        a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0,
      )
      const retainedUuids = new Set(chain.map(message => message.uuid))
      chain.push(...trailingMessages.filter(message => !retainedUuids.has(message.uuid)))
    }

    const firstMessage = chain[0]!
    const sessionId = leafMessage.sessionId as UUID

    logs.push({
      date: leafMessage.timestamp,
      messages: removeExtraFields(chain),
      fullPath: sessionFile,
      value: 0,
      created: new Date(firstMessage.timestamp),
      modified: new Date(leafMessage.timestamp),
      firstPrompt: extractFirstPrompt(chain),
      messageCount: countVisibleMessages(chain),
      isSidechain: firstMessage.isSidechain ?? false,
      sessionId,
      leafUuid: leafMessage.uuid,
      summary: summaries.get(leafMessage.uuid),
      customTitle: customTitles.get(sessionId),
      tag: tags.get(sessionId),
      agentName: agentNames.get(sessionId),
      agentColor: agentColors.get(sessionId),
      agentSetting: agentSettings.get(sessionId),
      mode: modes.get(sessionId),
      prNumber: prNumbers.get(sessionId),
      prUrl: prUrls.get(sessionId),
      prRepository: prRepositories.get(sessionId),
      gitBranch: leafMessage.gitBranch,
      projectPath: projectPathOverride ?? firstMessage.cwd,
      entrypoint: firstMessage.entrypoint,
      fileHistorySnapshots: buildFileHistorySnapshotChain(
        fileHistorySnapshots,
        chain,
      ),
      attributionSnapshots: buildAttributionSnapshotChain(
        attributionSnapshots,
        chain,
      ),
      contentReplacements: contentReplacements.get(sessionId) ?? [],
    })
  }

  return logs
}

/**
 * Gets logs by loading all session files fully, bypassing the session index.
 * Use this when you need full message data (e.g., for /insights analysis).

 */
async function getLogsWithoutIndex(
  projectDir: string,
  limit?: number,
): Promise<LogOption[]> {
  const sessionFilesMap = await getSessionFilesWithMtime(projectDir)
  if (sessionFilesMap.size === 0) return []

  // If limit specified, only load N most recent files by mtime
  let filesToProcess: Array<{ path: string; mtime: number }>
  if (limit && sessionFilesMap.size > limit) {
    filesToProcess = [...sessionFilesMap.values()]
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
  } else {
    filesToProcess = [...sessionFilesMap.values()]
  }

  const logs: LogOption[] = []
  for (const fileInfo of filesToProcess) {
    try {
      const fileLogOptions = await loadAllLogsFromSessionFile(fileInfo.path)
      logs.push(...fileLogOptions)
    } catch {
      logForDebugging(`Failed to load session file: ${fileInfo.path}`)
    }
  }

  return logs
}

/**
 * Reads the first and last ~64KB of a JSONL file and extracts lite metadata.
 *
 * Head (first 64KB): isSidechain, projectPath, teamName, firstPrompt.
 * Tail (last 64KB): customTitle, tag, PR link, latest gitBranch.
 *
 * Accepts a shared buffer to avoid per-file allocation overhead.
 */
async function readLiteMetadata(
  filePath: string,
  fileSize: number,
  buf: Buffer,
  options?: SessionLogEnrichmentOptions,
): Promise<LiteMetadata | null> {
  const { head, tail } = await readHeadAndTail(filePath, fileSize, buf)
  if (!head) return { firstPrompt: '', isSidechain: false, forked: false }

  // Extract stable metadata from the first line via string search.
  // Works even when the first line is truncated (>64KB message).
  const isSidechain =
    head.includes('"isSidechain":true') || head.includes('"isSidechain": true')
  const relocationId = basename(filePath, '.jsonl')
  let relocation: ReturnType<typeof readSessionRelocation>
  try {
    relocation = validateUuid(relocationId) ? readSessionRelocation(relocationId) : null
  } catch (error) {
    if (!options?.skipUnreadableRelocations) throw error
    // Omit the row rather than falling back to an unverified former workspace.
    logForDebugging(`Session ${relocationId} filtered from catalog: unreadable relocation record`)
    return null
  }
  if (relocation?.phase === 'moving') throw new Error('Conversation move is incomplete')
  const projectPath = relocation?.target.cwd ?? extractJsonStringField(head, 'cwd')
  const entrypoint = extractJsonStringField(head, 'entrypoint')
  const teamName = extractJsonStringField(head, 'teamName')
  const agentSetting = extractJsonStringField(head, 'agentSetting')
  const sessionBinding = relocation?.target.binding ?? extractSessionBinding(head)
  const headDisplay = extractSessionDisplayMetadata(head)
  const tailDisplay = extractSessionDisplayMetadata(tail)

  // Prefer the last-prompt tail entry — captured by extractFirstPrompt at
  // write time (filtered, authoritative) and shows what the user was most
  // recently doing. Head scan is the fallback for sessions written before
  // last-prompt entries existed. Raw string scrapes of head are last resort
  // and catch array-format content blocks (VS Code <ide_selection> metadata).
  const firstPrompt =
    tailDisplay.lastPrompt ||
    extractFirstPromptFromChunk(head) ||
    extractJsonStringFieldPrefix(head, 'content', 200) ||
    extractJsonStringFieldPrefix(head, 'text', 200) ||
    ''

  // Recorded user titles win over AI titles, even when only the head retains
  // the user title. Within each window the latest owning record wins.
  const customTitle =
    tailDisplay.customTitle ??
    headDisplay.customTitle ??
    tailDisplay.aiTitle ??
    headDisplay.aiTitle
  const summary = tailDisplay.summary
  const tag = extractLastJsonStringField(tail, 'tag')
  const gitBranch =
    extractLastJsonStringField(tail, 'gitBranch') ??
    extractJsonStringField(head, 'gitBranch')

  // PR link fields — prNumber is a number not a string, so try both
  const prUrl = extractLastJsonStringField(tail, 'prUrl')
  const prRepository = extractLastJsonStringField(tail, 'prRepository')
  let prNumber: number | undefined
  const prNumStr = extractLastJsonStringField(tail, 'prNumber')
  if (prNumStr) {
    prNumber = parseInt(prNumStr, 10) || undefined
  }
  if (!prNumber) {
    const prNumMatch = tail.lastIndexOf('"prNumber":')
    if (prNumMatch >= 0) {
      const afterColon = tail.slice(prNumMatch + 11, prNumMatch + 25)
      const num = parseInt(afterColon.trim(), 10)
      if (num > 0) prNumber = num
    }
  }

  // Last in-file timestamp ≈ real last-activity time. Used to correct
  // `modified`, which the lite path otherwise sets from file mtime — and mtime
  // drifts (by days) when bookkeeping rewrites the file long after the final
  // message. This is a flat scan of the tail, so the match may be a timestamped
  // bookkeeping write (e.g. a file-history-snapshot's nested timestamp) rather
  // than the last message itself — acceptable: those land within the session,
  // always far closer to truth than a drifted mtime. Undefined if the tail has
  // no timestamp at all (then enrichLog keeps the mtime fallback).
  const lastTimestamp = extractLastJsonStringField(tail, 'timestamp')

  // Does this transcript hold any conversation at all? Both windows are already
  // in memory, so this costs no extra IO. Checked in head AND tail because a
  // long diagnostic preamble can fill the head window of a file that does go on
  // to hold real messages. Both spacing variants are matched: the transcript
  // writer emits compact JSON while the diagnostic appenders emit spaced JSON.
  const hasConversation = [head, tail].some(
    chunk =>
      chunk.includes('"type":"user"') ||
      chunk.includes('"type": "user"') ||
      chunk.includes('"type":"assistant"') ||
      chunk.includes('"type": "assistant"'),
  )
  const forked = [head, tail].some(
    chunk =>
      chunk.includes('"type":"forked-session"') ||
      chunk.includes('"type": "forked-session"') ||
      chunk.includes('"forkedFrom"'),
  )

  // Small substring fields can otherwise retain both full transcript windows for every catalog entry.
  return structuredClone({
    firstPrompt,
    hasConversation,
    forked,
    sessionBinding,
    gitBranch,
    entrypoint,
    isSidechain,
    projectPath,
    teamName,
    customTitle,
    summary,
    tag,
    agentSetting,
    prNumber,
    prUrl,
    prRepository,
    lastTimestamp,
  })
}

function readSessionBindingFromEnv(): SessionBinding {
  try {
    const parsed: unknown = JSON.parse(process.env.CATCODE_SESSION_BINDING_JSON ?? '')
    return isSessionBinding(parsed) ? parsed : { kind: 'project' }
  } catch {
    return { kind: 'project' }
  }
}

function extractSessionBinding(chunk: string): SessionBinding | undefined {
  const match = chunk.match(/"sessionBinding"\s*:\s*(\{[^}]*\})/)
  if (!match) return undefined
  try {
    const parsed: unknown = JSON.parse(match[1])
    return isSessionBinding(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Scans a chunk of text for the first meaningful user prompt.
 */
function extractFirstPromptFromChunk(chunk: string): string {
  let start = 0
  let hasTickMessages = false
  let firstCommandFallback = ''
  while (start < chunk.length) {
    const newlineIdx = chunk.indexOf('\n', start)
    const line =
      newlineIdx >= 0 ? chunk.slice(start, newlineIdx) : chunk.slice(start)
    start = newlineIdx >= 0 ? newlineIdx + 1 : chunk.length

    if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) {
      continue
    }
    if (line.includes('"tool_result"')) continue
    if (line.includes('"isMeta":true') || line.includes('"isMeta": true'))
      continue

    try {
      const entry = jsonParse(line) as Record<string, unknown>
      if (entry.type !== 'user') continue

      const message = entry.message as Record<string, unknown> | undefined
      if (!message) continue

      const content = message.content
      // Collect all text values from the message content. For array content
      // (common in VS Code where IDE metadata tags come before the user's
      // actual prompt), iterate all text blocks so we don't miss the real
      // prompt hidden behind <ide_selection>/<ide_opened_file> blocks.
      const texts: string[] = []
      if (typeof content === 'string') {
        texts.push(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as Record<string, unknown>
          if (b.type === 'text' && typeof b.text === 'string') {
            texts.push(b.text as string)
          }
        }
      }

      for (const text of texts) {
        if (!text) continue

        let result = text.replace(/\n/g, ' ').trim()

        // Skip command messages (slash commands) but remember the first one
        // as a fallback title. Matches skip logic in
        // getFirstMeaningfulUserMessageTextContent, but instead of discarding
        // command messages entirely, we format them cleanly (e.g. "/clear")
        // so the session still appears in the resume picker.
        const commandNameTag = extractTag(result, COMMAND_NAME_TAG)
        if (commandNameTag) {
          const name = commandNameTag.replace(/^\//, '')
          const commandArgs = extractTag(result, 'command-args')?.trim() || ''
          if (builtInCommandNames().has(name) || !commandArgs) {
            if (!firstCommandFallback) {
              firstCommandFallback = commandNameTag
            }
            continue
          }
          // Custom command with meaningful args — use clean display
          return commandArgs
            ? `${commandNameTag} ${commandArgs}`
            : commandNameTag
        }

        // Format bash input with ! prefix before the generic XML skip
        const bashInput = extractTag(result, 'bash-input')
        if (bashInput) return `! ${bashInput}`

        if (SKIP_FIRST_PROMPT_PATTERN.test(result)) {
          if (
            (feature('PROACTIVE') || feature('KAIROS')) &&
            result.startsWith(`<${TICK_TAG}>`)
          )
            hasTickMessages = true
          continue
        }
        if (result.length > 200) {
          result = result.slice(0, 200).trim() + '…'
        }
        return result
      }
    } catch {
      continue
    }
  }
  // Session started with a slash command but had no subsequent real message —
  // use the clean command name so the session still appears in the resume picker
  if (firstCommandFallback) return firstCommandFallback
  // Proactive sessions have only tick messages — give them a synthetic prompt
  // so they're not filtered out by enrichLogs
  if ((feature('PROACTIVE') || feature('KAIROS')) && hasTickMessages)
    return 'Proactive session'
  return ''
}

/**
 * Like extractJsonStringField but returns the first `maxLen` characters of the
 * value even when the closing quote is missing (truncated buffer). Newline
 * escapes are replaced with spaces and the result is trimmed.
 */
function extractJsonStringFieldPrefix(
  text: string,
  key: string,
  maxLen: number,
): string {
  const patterns = [`"${key}":"`, `"${key}": "`]
  for (const pattern of patterns) {
    const idx = text.indexOf(pattern)
    if (idx < 0) continue

    const valueStart = idx + pattern.length
    // Grab up to maxLen characters from the value, stopping at closing quote
    let i = valueStart
    let collected = 0
    while (i < text.length && collected < maxLen) {
      if (text[i] === '\\') {
        i += 2 // skip escaped char
        collected++
        continue
      }
      if (text[i] === '"') break
      i++
      collected++
    }
    const raw = text.slice(valueStart, i)
    return raw.replace(/\\n/g, ' ').replace(/\\t/g, ' ').trim()
  }
  return ''
}

/**
 * Deduplicates logs by sessionId, keeping the entry with the newest
 * modified time. Returns sorted logs with sequential value indices.
 */
function deduplicateLogsBySessionId(logs: LogOption[]): LogOption[] {
  const deduped = new Map<string, LogOption>()
  for (const log of logs) {
    if (!log.sessionId) continue
    const existing = deduped.get(log.sessionId)
    if (!existing || log.modified.getTime() > existing.modified.getTime()) {
      deduped.set(log.sessionId, log)
    }
  }
  return sortLogs([...deduped.values()]).map((log, i) => ({
    ...log,
    value: i,
  }))
}

/**
 * Returns lite LogOption[] from pure filesystem metadata (stat only).
 * No file reads — instant. Call `enrichLogs` to enrich
 * visible sessions with firstPrompt, gitBranch, customTitle, etc.
 */
export async function getSessionFilesLite(
  projectDir: string,
  limit?: number,
  projectPath?: string,
): Promise<LogOption[]> {
  const sessionFilesMap = await getSessionFilesWithMtime(projectDir)

  // Sort by mtime descending and apply limit
  let entries = [...sessionFilesMap.entries()].sort(
    (a, b) => b[1].mtime - a[1].mtime,
  )
  if (limit && entries.length > limit) {
    entries = entries.slice(0, limit)
  }

  const logs: LogOption[] = []

  for (const [sessionId, fileInfo] of entries) {
    logs.push({
      date: new Date(fileInfo.mtime).toISOString(),
      messages: [],
      isLite: true,
      fullPath: fileInfo.path,
      value: 0,
      created: new Date(fileInfo.ctime),
      modified: new Date(fileInfo.mtime),
      firstPrompt: '',
      messageCount: 0,
      fileSize: fileInfo.size,
      isSidechain: false,
      sessionId,
      projectPath,
    })
  }

  // logs are freshly pushed above — safe to mutate in place
  const sorted = sortLogs(logs)
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

/**
 * Enriches a lite log with metadata from its JSONL file.
 * Returns the enriched log, or null if the log has no meaningful content
 * (no firstPrompt, no customTitle — e.g., metadata-only session files).
 */
async function enrichLog(
  log: LogOption,
  readBuf: Buffer,
  options?: SessionLogEnrichmentOptions,
): Promise<LogOption | null> {
  if (!log.isLite || !log.fullPath) return log

  const meta = await readLiteMetadata(log.fullPath, log.fileSize ?? 0, readBuf, options)
  if (!meta) return null

  // Prefer the last in-file timestamp over the lite path's mtime fallback
  // (`log.modified`), which drifts when the file is rewritten after the final
  // message. Keep mtime if the timestamp is missing or unparseable.
  let modified = log.modified
  if (meta.lastTimestamp) {
    const parsed = new Date(meta.lastTimestamp)
    if (!Number.isNaN(parsed.getTime())) modified = parsed
  }

  const enriched: LogOption = {
    ...log,
    isLite: false,
    modified,
    firstPrompt: meta.firstPrompt,
    gitBranch: meta.gitBranch,
    entrypoint: meta.entrypoint,
    isSidechain: meta.isSidechain,
    teamName: meta.teamName,
    customTitle: meta.customTitle,
    summary: meta.summary,
    tag: meta.tag,
    agentSetting: meta.agentSetting,
    prNumber: meta.prNumber,
    prUrl: meta.prUrl,
    prRepository: meta.prRepository,
    projectPath: meta.projectPath ?? log.projectPath,
    hasConversation: meta.hasConversation,
    forked: meta.forked,
    sessionBinding: meta.sessionBinding,
  }

  // Provide a fallback title for sessions where we couldn't extract the first
  // prompt (e.g., large first messages that exceed the 16KB read buffer).
  // Previously these sessions were silently dropped, making them inaccessible
  // via /resume after crashes or large-context sessions.
  if (!enriched.firstPrompt && !enriched.customTitle) {
    enriched.firstPrompt = '(session)'
  }
  // Filter: skip sidechains and agent sessions
  if (enriched.isSidechain) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: isSidechain=true`,
    )
    return null
  }
  if (enriched.teamName) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: teamName=${enriched.teamName}`,
    )
    return null
  }
  // A transcript with no user/assistant entry has nothing to resume: selecting it
  // fails with "no conversation found". These are files written by the diagnostic
  // appenders (`recordCodexSendPath`/`recordCodexStreamSurface`) when no real
  // session owned the write — 162 of 514 transcripts on one machine, listed as
  // '(session)' rows. Note this is NOT the same as the '(session)' title above: a
  // real session whose first prompt outgrew the read window also gets that title
  // and IS resumable, so the content flag decides, never the label.
  if (enriched.hasConversation === false) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: no conversation entries`,
    )
    return null
  }

  return enriched
}

export type SessionLogEnrichmentOptions = {
  /** Catalog listing only; resume and preview retain strict relocation validation. */
  skipUnreadableRelocations?: boolean
}

/**
 * Enriches enough lite logs from `allLogs` (starting at `startIndex`) to
 * produce `count` valid results. Returns the valid enriched logs and the
 * index where scanning stopped (for progressive loading to continue from).
 */
export async function enrichLogs(
  allLogs: LogOption[],
  startIndex: number,
  count: number,
  options?: SessionLogEnrichmentOptions,
): Promise<{ logs: LogOption[]; nextIndex: number }> {
  const result: LogOption[] = []
  const readBuf = Buffer.alloc(LITE_READ_BUF_SIZE)
  let i = startIndex

  while (i < allLogs.length && result.length < count) {
    const log = allLogs[i]!
    i++

    const enriched = await enrichLog(log, readBuf, options)
    if (enriched) {
      result.push(enriched)
    }
  }

  const scanned = i - startIndex
  const filtered = scanned - result.length
  if (filtered > 0) {
    logForDebugging(
      `/resume: enriched ${scanned} sessions, ${filtered} filtered out, ${result.length} visible (${allLogs.length - i} remaining on disk)`,
    )
  }

  return { logs: result, nextIndex: i }
}
