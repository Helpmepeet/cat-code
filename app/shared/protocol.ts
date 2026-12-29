import type { FilePreviewDocumentRequest, FilePreviewDocumentResult } from './previewDocument.js'
import type { FilePreviewPrepareResult, FilePreviewDescriptor, FilePreviewEvent, FilePreviewScroll, FilePreviewSource, FilePreviewApplications, LocalhostPreviewResult, PreviewBrowserTarget } from './filePreview.js'
import type { FocusedBashJob } from './focusedBashJobs.js'
import type { BrowserRequestArgs, BrowserRequestValues } from './browserPane.js'
import type { BrowserPaneSnapshot, BrowserPaneEvent, BrowserPaneLayout, BrowserPaneCommand, BrowserPaneCommandResult } from './browserPanePresentation.js'
import type { ExternalAppIconRequest, ExternalAppIcon } from './externalAppIcons.js'
import type { ComputerWindowCaptureRequest, ComputerWindowCapture } from './computerWindowCapture.js'
import type { ProjectMetadata } from './projectMetadata.js'
export type { AutoModeReview } from '../../src/app-runtime/autoModeReviewContract.js'
/**
 * CatCode desktop IPC protocol — v6.
 *
 * This is the versioned engine/session protocol (PROGRAM-PLAN §5, layer 1): the
 * typed seam between the renderer, the Electron main process, the Electron-free
 * supervisor, and the Bun engine sidecars. It is transport-agnostic — the same
 * frames cross the renderer→main IPC bridge and the main→sidecar Unix-domain
 * socket (TRANSPORT-DECISION.md §4, D6 pin 1).
 *
 * Design constraints baked in here on purpose:
 *
 *  - **sessionId slot NOW (PHASE0-REVIEW F3).** The first protocol version
 *    addressed every frame to a
 *    session even though P1-0 runs a single sidecar. P0-4 mandates one engine
 *    process per session (N-process), so the supervisor routes by sessionId; we
 *    reserve the field so Phase 3 multiplexing does not break the wire.
 *
 *  - **Outbound = raw SDKMessage (TRANSPORT-DECISION.md §2/§4).** The engine→UI
 *    direction ships the whole `AppSessionEvent` (incl. `event.message:
 *    SDKMessage`) without a lossy event mapper. Tool-use blocks remain intact.
 *
 *  - **New outbound facts grow an existing snapshot; they never repurpose a
 *    field.** `PROTOCOL_VERSION` stays put for an addition because no reader's
 *    existing field changes shape. `RunControlsSnapshot.model.currentLabel` and
 *    `.contextWindow` (2026-07-29), and `RunControlsSnapshot.autoCompact`
 *    (2026-07-30), are that kind of addition: display facts
 *    about the CURRENT model that ONLY the engine can compute (a marketing
 *    name; a context window that depends on betas, model capabilities, and env
 *    overrides). They exist because the composer face printed a canonical model
 *    id and the donut divided every model by 200k. `current` deliberately keeps
 *    its meaning — the resolved model id — because `selectContextUsage` matches
 *    it against `result.modelUsage` keys, so re-spelling it would break the
 *    live gauge.
 *    Permission events and ready snapshots carry optional engine-owned
 *    `approval_scope`, `approval_presentation`, and `script_source` fields on
 *    the outbound SDK permission request. Responses do not carry them.
 *
 *  - **Breaking account logout target.** Version 2 introduced
 *    `account.logout` now requires an account id and its expected credential
 *    generation. The active-only `{type, requestId}` shape is no longer valid.
 *    This preserves the targeted lifecycle and stale-request protections from
 *    `docs/migration/decisions/ACCOUNTS-OWNERSHIP.md` and
 *    `docs/migration/decisions/SECURITY-MINIMUM.md`.
 *
 *  - **Breaking handoff lifecycle.** Version 3 changes continuation replies to
 *    durable admission acknowledgements and adds cumulative generation-bound
 *    execution/gate status. See CHAT-RELOCATION's 2026-10-09 amendment.
 *
 *  - **Inbound = the allowlisted client message types (SECURITY-MINIMUM §2).**
 *    `app.submit` / `app.abort` / `permission.response` / `app.ping` reuse the
 *    existing, transport-agnostic `appClientMessageSchema` vocabulary
 *    (`src/app-runtime/appSessionProtocol.ts`); `permission.setMode` (C2,
 *    decisions/PERMISSION-BOUNDARY.md §3) is app-owned and validated by a
 *    sidecar-LOCAL schema — the engine's shared schema is deliberately not
 *    extended.
 *    Everything is validated at the sidecar (the trust boundary), never at the
 *    preload.
 */

// Engine types via the P0-3 type-only snapshot alias (NOT direct source), so the
// non-engine app processes (main/supervisor/preload/renderer) typecheck in
// isolation without dragging in the engine's Bun runtime graph. The sidecar,
// which genuinely runs engine code, imports the real modules directly.
import type { AppSessionEvent } from '@cat-code/engine/session-events'
import type { NotificationPreferences } from './notificationPreferences.js'
import type { LidWorkControl, LidWorkSnapshot, LidClosedBridge } from './lidClosed.js'
import type { ProjectRouteCommand, ProjectRouteSnapshot, RoutingStorageHealth } from './projectRouting.js'
import type {
  AppClientMessage,
  AppReadyPayload,
  AppSubmitPrompt,
} from '@cat-code/engine/session-events'
// The host control-plane contract (P3-3). Kept in its own module (`hostApi.ts`)
// because it is a SEPARATE plane from the wire frames — its `HostErrorCode` union
// must never merge with `ErrorFrame['code']` (F3 §3). Re-surfaced on the bridge
// here because the renderer reaches both planes through the one preload.
import type {
  AttachmentFileSelection,
  CreateSessionInput,
  HostEvent,
  HostResult,
  SaveTextInput,
  SaveTextResult,
  SettingsInventoryReadResult,
  SettingsWriteReadResult,
  SessionDescriptor,
  SwitchWorkspaceBranchResult,
  WorkspaceBranches,
  WorkspaceFileAvailabilityResult,
  WorkspaceBranchObservation,
} from './hostApi.js'
import type { SessionBinding } from './sessionBinding.js'
import type { PeerNotice, PeerNoticeInput } from './peerNotice.js'
import type { DebugRendererSnapshot } from './debugState.js'
import type { WorkStatusRequest, WorkStatusFrame } from './workStatus.js'
import type {
  EditableSettingSource,
  EditableSettingValue,
  SettingsWriteValue,
} from './settingsEditable.js'

/** v4 retires session metadata/stats/OAuth; see decisions/SESSION-PROTOCOL-V4.md. */
/** Additive tool.activity v1 and queue submitId: decisions/FOCUSED-LIVE-ACTIVITY.md. */
/** v5 accepts versioned V1/V2 resume evidence; see CHAT-RELOCATION's V2 amendment. */
export const PROTOCOL_VERSION = 7 as const

/**
 * A session address. In P1-0 there is exactly one sidecar and one sessionId,
 * but every frame carries it so the supervisor can route to the owning process
 * once Phase 3 spawns N sidecars (P0-4 N-process verdict).
 */
export type SessionId = string

/* ------------------------------------------------------------------------- *
 * Renderer/main → sidecar (inbound to the engine)
 * ------------------------------------------------------------------------- */

/**
 * C2 — the modes a renderer may request via `permission.setMode`
 * (decisions/PERMISSION-BOUNDARY.md §3). The first four sit inside T5b's
 * already-conceded surface. `auto` is classifier-backed and may be selected
 * only while the sidecar's live engine gate reports it available; the sidecar
 * re-checks that gate before applying the transition.
 * `bypassPermissions` is an ordinary mode in this picker (operator ruling
 * 2026-08-11, amending the 2026-07-13 launch-flag grant). Two separate things,
 * easy to conflate: `isBypassPermissionsModeAvailable` on the context snapshot
 * carries the ENGINE's policy answer (Statsig gate + settings
 * `permissions.disableBypassPermissionsMode`) and drives whether the picker
 * offers the row; `handleSetMode` does NOT re-check it, so a renderer that
 * requests bypass gets it whatever that flag says. Managed policy therefore
 * governs the UI, not the boundary. That is the recorded, accepted cost of
 * making the mode selectable; the decision names the threat it concedes.
 * There is NO `destination` on the wire — the sidecar pins `session` scope; a
 * renderer must never persist `permissions.defaultMode`.
 */
export const PERMISSION_SET_MODE_MODES = [
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'dontAsk',
  'bypassPermissions',
] as const

export type PermissionSetModeMode = (typeof PERMISSION_SET_MODE_MODES)[number]

/**
 * C2 inbound frame. App-owned vocabulary (NOT part of the engine's shared
 * `appClientMessageSchema`); the sidecar validates it with its own local
 * schema and applies it through the engine's `transitionPermissionMode`
 * idiom. Acknowledgement is the resulting `permission.context` snapshot —
 * a no-op switch (same mode) emits nothing.
 */
export type PermissionSetModeMessage = {
  type: 'permission.setMode'
  requestId: string
  mode: PermissionSetModeMode
}

/**
 * C5 — one AskUserQuestion answer, per question, position-aligned to the gated
 * `questions` array (decisions/ASK-USER-QUESTION-ANSWER.md). Three channels:
 *
 *  - `optionIndices` — indices into THIS question's engine-minted `options[]`.
 *    The sidecar re-attaches the engine's own `options[i].label` (C1
 *    selection-by-index, PERMISSION-BOUNDARY.md §2); no renderer byte becomes an
 *    option label. A single-select question accepts at most one component total.
 *  - `other` — the built-in "Other…" freeform answer. Genuine user-authored text,
 *    the one part index-selection cannot reach; model-visible text only, never a
 *    privileged action, so it is security-equivalent to an `app.submit` prompt.
 *  - `notes` — bounded user text tied to distinct selected option indices.
 *    The sidecar reconstructs annotation notes with engine-owned labels.
 */
export type AskUserQuestionAnswer = {
  optionIndices: number[]
  other?: string
  notes?: { optionIndex: number; text: string }[]
}

/**
 * C5 inbound frame (decisions/ASK-USER-QUESTION-ANSWER.md). App-owned vocabulary
 * (NOT part of the engine's shared `appClientMessageSchema`); the sidecar
 * validates it with a sidecar-LOCAL schema, re-reads the gated `questions` from
 * the ENGINE's own pending request, reconstructs `updatedInput.answers` from
 * engine-minted labels + the bounded freeform text, and resolves the pending
 * request through the engine's existing `respondToPermissionRequest` allow path.
 * `requestId` is the pending engine-minted permission
 * requestId (T5a); the frame is valid ONLY for an `AskUserQuestion` request.
 * Cancel/decline reuses `permission.response` deny — there is no verb for it.
 */
export type AskUserQuestionAnswerMessage = {
  type: 'askUserQuestion.answer'
  requestId: string
  answers: AskUserQuestionAnswer[]
}

/**
 * Account-domain vocabulary shared by host management and pane switching.
 * Sessions accept only SESSION_ACCOUNT_VERB_TYPES; the account-control and
 * destructive-operation workers validate their own closed command subsets.
 * Engine owners re-resolve targets, aliases and credential generations. No
 * credential material crosses IPC. See decisions/ACCOUNTS-OWNERSHIP.md.
 */
export const ACCOUNT_VERB_TYPES = [
  'account.switch',
  'account.rename',
  'account.delete',
  'account.logout',
  'account.touchAll',
  'account.login',
  // P4-15 — the OAuth login sub-protocol (paste-code fallback, alias step,
  // cancel). Same secret-owner + T5a + T7 posture as the other account verbs:
  // the renderer authors only the user-typed code/alias string, never a token,
  // and the engine owns every credential write. Progress flows through the
  // account-control worker and host event.
  'account.oauthPasteCode',
  'account.oauthAlias',
  'account.oauthCancel',
] as const

export type AccountVerbType = (typeof ACCOUNT_VERB_TYPES)[number]

/** Pane account switching is the only session account command. */
export const SESSION_ACCOUNT_VERB_TYPES = ['account.switch'] as const

/** Subscription provider selected for a desktop OAuth sign-in. */
export type AccountLoginProvider = 'anthropic' | 'openai'

/** Switch the persisted active account new sessions seed from. Synchronous. */
export type AccountSwitchMessage = {
  type: 'account.switch'
  requestId: string
  accountId: string
  /** Pool containing the target account. Defaults to OpenAI for older clients. */
  provider?: AccountLoginProvider
  expectedLoginGeneration?: number
}

/** Rename a vault-backed account's alias. Alias re-validated at the sidecar. */
export type AccountRenameMessage = {
  type: 'account.rename'
  requestId: string
  accountId: string
  alias: string
  provider?: AccountLoginProvider
}

/**
 * Delete a vault-backed account profile at one exact lifecycle generation.
 * Destructive → requires `confirm`; generation matching protects a newer login
 * from a delayed delete submitted from a stale Accounts row.
 */
export type AccountDeleteMessage = {
  type: 'account.delete'
  requestId: string
  accountId: string
  expectedCredentialGeneration: number
  confirm: true
  provider?: AccountLoginProvider
}

/**
 * Sign out one credentialed account using optimistic generation matching. The
 * profile stays on disk; the sidecar re-resolves the target before dispatch.
 * (`docs/migration/decisions/ACCOUNTS-OWNERSHIP.md`,
 * `docs/migration/decisions/SECURITY-MINIMUM.md`)
 */
export type AccountLogoutMessage = {
  type: 'account.logout'
  requestId: string
  accountId: string
  expectedCredentialGeneration: number
  provider?: AccountLoginProvider
}

/** Refresh OAuth tokens for every unlocked vault account (per-account result). */
export type AccountTouchAllMessage = {
  type: 'account.touchAll'
  requestId: string
  provider?: AccountLoginProvider
  accountId?: string
}

/** Begin the engine's real OAuth login flow (engine owns the token write). */
export type AccountLoginMessage = {
  type: 'account.login'
  requestId: string
  /** Defaults to OpenAI for backward compatibility with older renderer calls. */
  provider?: AccountLoginProvider
  makeDefault?: boolean
}

/**
 * P4-15 — the OAuth paste-code fallback. When the browser callback does not land
 * (port 1455 busy, browser blocked), the user pastes the authorization code/URL
 * shown by the provider; the ENGINE (`codex-client.ts` `onManualInput`) consumes
 * it and exchanges it for tokens. The renderer authors ONLY the user-typed
 * string — never a token. Bounded like every renderer-controlled string.
 */
export type AccountOAuthPasteCodeMessage = {
  type: 'account.oauthPasteCode'
  requestId: string
  /** The raw pasted authorization code or full redirect URL (engine parses it). */
  code: string
}

/**
 * P4-15 — submit the post-login account alias (Codex `waiting_for_alias` step).
 * `alias` MAY be empty (the prototype's "leave blank to use the account email"
 * skip); the ENGINE re-validates a non-empty alias against its OWN rule
 * (`validateCodexAccountAlias`) before the token write. Renderer authors only the
 * name string.
 */
export type AccountOAuthAliasMessage = {
  type: 'account.oauthAlias'
  requestId: string
  /** The user-typed alias; empty = skip (anonymous / account email). */
  alias: string
}

/** P4-15 — abandon the in-flight OAuth attempt (returns the surface to ready). */
export type AccountOAuthCancelMessage = {
  type: 'account.oauthCancel'
  requestId: string
}

/**
 * Host-originated invalidation after another engine process durably deleted a
 * Codex profile. No preload method exposes this message to the renderer.
 */
export type AccountProfileDeletedMessage = {
  type: 'account.profileDeleted'
  requestId: string
  accountId: string
}

/**
 * Host-originated invalidation after a sign-out lifecycle commit in another
 * engine process. This is intentionally outside `AccountVerbMessage`: no
 * renderer or preload sender can author it.
 */
export type AccountProfileSignedOutMessage = {
  type: 'account.profileSignedOut'
  requestId: string
  operationId: string
  accountId: string
  oldCredentialGeneration: number
  signedOutLifecycleGeneration: number
  outcome: Extract<
    AccountSignOutOutcome,
    'committed' | 'already_committed' | 'cleanup_pending'
  >
  lifecycleState: 'signed_out'
}

export type AccountVerbMessage =
  | AccountSwitchMessage
  | AccountRenameMessage
  | AccountDeleteMessage
  | AccountLogoutMessage
  | AccountTouchAllMessage
  | AccountLoginMessage
  | AccountOAuthPasteCodeMessage
  | AccountOAuthAliasMessage
  | AccountOAuthCancelMessage

/* ------------------------------------------------------------------------- *
 * P4-13 — RemoteSettings verbs (app-owned inbound; sidecar-LOCAL schema)
 * ------------------------------------------------------------------------- *
 *
 * D3 (`decisions/PAIRED-DEVICES.md` §4) ruled RemoteSettings CUT to the real
 * surface: bridge toggle/status + read-only command-filter truth + a
 * direct-connect form. No paired-device identity/authz model. Like the P4-5
 * account verbs, these are app-owned vocabulary the engine's shared
 * `appClientMessageSchema` does NOT carry, validated by a sidecar-LOCAL Zod
 * schema and dispatched to the engine's OWN bridge/direct-connect primitives —
 * never a re-implementation.
 *
 *  - **`remoteSettings.bridgeToggle`** flips the engine's real
 *    `AppState.replBridgeEnabled` flag (`src/state/AppStateStore.ts:138`) —
 *    the SAME field `/remote-control` sets (`src/commands/bridge/bridge.tsx`)
 *    and `useReplBridge` (`src/hooks/useReplBridge.tsx`) watches. Enabling
 *    re-runs the real prerequisite gate (policy / disabled-reason / min-version
 *    / OAuth-presence) before flipping the flag, so the UI never claims
 *    "Publishing" over a bridge that cannot actually authenticate. It does NOT
 *    itself establish the live WS/poll connection — that effect loop is
 *    mounted only in the Ink REPL (`src/screens/REPL.tsx:4208`), not in this
 *    Electron sidecar; flagged as a follow-up in the P4-13 report (the
 *    `account.login` precedent for a verb that is real but partial).
 *  - **`remoteSettings.directConnect`** calls the engine's real
 *    `createDirectConnectSession` (`src/server/createDirectConnectSession.ts:26`)
 *    with the renderer-supplied `serverUrl` and the session's OWN cwd (never a
 *    renderer-authored cwd, HC1). It proves the target session is reachable;
 *    it does not re-point this Electron session's live transport at the
 *    remote server (that would touch the locked transport decision — flagged,
 *    not attempted).
 *  - **Secret-owner invariant untouched.** No verb carries or returns a token.
 *    `directConnect` never forwards an `authToken` (the cut-scope form has no
 *    such field).
 *  - **T5a-analog** — every verb carries a renderer-minted `requestId` echoed
 *    on the resulting `remoteSettings.result` frame.
 *  - **T7** — the existing inbound size/rate caps apply unchanged;
 *    `serverUrl` is length-bounded like every other renderer-controlled string.
 */
export const REMOTE_VERB_TYPES = [
  'remoteSettings.bridgeToggle',
  'remoteSettings.directConnect',
] as const

export type RemoteVerbType = (typeof REMOTE_VERB_TYPES)[number]

/** Enable/disable the Remote Control bridge (`replBridgeEnabled`). */
export type RemoteBridgeToggleMessage = {
  type: 'remoteSettings.bridgeToggle'
  requestId: string
  enable: boolean
}

/** Create a session on another cat-code server over the direct-connect primitive. */
export type RemoteDirectConnectMessage = {
  type: 'remoteSettings.directConnect'
  requestId: string
  serverUrl: string
}

export type RemoteVerbMessage =
  | RemoteBridgeToggleMessage
  | RemoteDirectConnectMessage

/**
 * P4-19 — the FIRST renderer→engine settings WRITE verb. App-owned vocabulary
 * (like the C2 / account / RemoteSettings verbs): validated by a sidecar-LOCAL
 * Zod schema + the closed `EDITABLE_SETTINGS` allowlist, then applied through the
 * engine's `SettingsUpdater`-under-lock form (`settings.ts:480`, the P3-5a/DR-2
 * single-writer fix). The renderer NAMES a key + a scalar value + an editable
 * source; the sidecar re-validates all three (key ∈ allowlist, value matches the
 * key's control type, source ∈ editable layers) and never trusts the frame. A
 * new provenance-carrying `settings.snapshot` is re-emitted when the write lands.
 *
 * **P4-41 — reset-to-default, additive when introduced, NO `PROTOCOL_VERSION`
 * bump.**
 * The verb gained no field and no new frame kind: `value` may now be `null`,
 * meaning REMOVE this key from this layer rather than write a value to it. Every
 * frame that was valid before is still valid and still means the same thing, so
 * no reader's existing field changes shape — the addition is one more admitted
 * value, in a direction that fails closed (a reader without the branch rejects
 * `null` at its value gate rather than mis-writing it). Why `null` and not a
 * reserved string: it is outside `EditableSettingValue` by type, rejected by
 * `validateEditableSettingValue` for all four control kinds, and not a legal
 * on-disk value for any of these keys (each is `.optional()`, never
 * `.nullable()`, in `SettingsSchema`) — so it cannot collide with a legitimate
 * user value the way an in-band sentinel can. See `settingsEditable.ts`
 * (`SettingsWriteValue`).
 */
export const SETTINGS_VERB_TYPES = ['settings.setValue'] as const

export type SettingsVerbType = (typeof SETTINGS_VERB_TYPES)[number]

/** Write one editable core setting to one editable layer. */
export type SettingsSetValueMessage = {
  type: 'settings.setValue'
  requestId: string
  /** One of the three editable layers (policy/flag are read-only, rejected). */
  source: EditableSettingSource
  /** A key in the closed `EDITABLE_SETTINGS` allowlist (re-checked at sidecar). */
  key: string
  /**
   * A non-secret scalar matching the key's control type, or `null` to REMOVE the
   * key from `source` (P4-41). Both are re-checked at the sidecar, which tells
   * them apart structurally — never by a reserved value.
   */
  value: SettingsWriteValue
}

export type SettingsVerbMessage = SettingsSetValueMessage

/**
 * Ask the sidecar to (re)compute this session's context breakdown, answered by a
 * `context-breakdown.snapshot` (there is no dedicated result frame — the snapshot
 * IS the answer, and it broadcasts, so every attached pane refreshes together).
 *
 * ON DEMAND because the analysis is genuinely expensive: `analyzeContextUsage`
 * fans out to ~10 `count_tokens` requests with a Haiku sampling fallback, and on
 * a `gpt-*` session `getAnthropicClient` re-derives the provider from the model
 * string, so those fail to the Codex path and bill the Anthropic fallback. Paying
 * that per turn, for a panel that may never be opened, is what this frame exists
 * to avoid — the terminal's `/context` is likewise user-initiated.
 *
 * Carries NO renderer-authored state beyond a correlation id: the analysis reads
 * only engine-side session state, so there is nothing here for the sidecar to
 * trust. Rate limiting is the generic inbound cap (T7) plus the sidecar's own
 * in-flight coalescing, so a renderer that spams this cannot multiply the work.
 */
export const CONTEXT_BREAKDOWN_VERB_TYPES = [
  'context-breakdown.request',
] as const

export type ContextBreakdownVerbType =
  (typeof CONTEXT_BREAKDOWN_VERB_TYPES)[number]

export type ContextBreakdownRequestMessage = {
  type: 'context-breakdown.request'
  requestId: string
}

export type ContextBreakdownVerbMessage = ContextBreakdownRequestMessage

/**
 * IDLE-PARK inbound frame (decisions/IDLE-PARK.md §2/§3). App-owned vocabulary
 * (NOT part of the engine's shared `appClientMessageSchema`); the sidecar
 * validates it with its own local schema and OWNS the park gate + latch. It is
 * originated ONLY by main's policy driver via `supervisor.send` — no preload
 * channel or `ipcMain` handler forwards it, so the renderer is structurally
 * unable to author it (the frame is on the sidecar's closed allowlist purely as
 * defence-in-depth). It carries NO renderer-authored state — just a `requestId`;
 * there is no ack/result frame, the sidecar's `PARKED_EXIT_CODE` self-exit is the
 * authoritative signal (host classifies the exit, §2). Additive when introduced
 * — no `PROTOCOL_VERSION` bump.
 */
export type AppParkMessage = {
  type: 'app.park'
  requestId: string
}

/* ------------------------------------------------------------------------- *
 * Load earlier messages (decisions/HISTORY-LOAD-EARLIER.md)
 * ------------------------------------------------------------------------- *
 *
 * The one inbound verb that reaches back to disk. A restored transcript is
 * replayed under the `MAX_HISTORY_REPLAY_*` caps, so a long session opens on a
 * TAIL and the rest of it — which exists, whole, in the engine's own JSONL —
 * had no route back into the app at all. This verb is that route.
 *
 * RENDERER-PARAMETERLESS BY DECISION, and that is the entire security story.
 * The renderer names a session and a verb; it authors no cursor, no offset, no
 * count, no path, so there is nothing renderer-supplied on it for the sidecar
 * to trust and nothing for a compromised renderer to aim. The view fields,
 * `viewAnchorUuid` and `viewTruncated`, are authored by ELECTRON MAIN and overwritten there
 * on every forward (`stampHistoryViewAnchor`, `app/main/mainDecisions.ts`), so
 * a renderer-supplied value never survives the hop. The sidecar still owns
 * every number: the read ceiling (`MAX_HISTORY_LOAD_EARLIER_BYTES`), how much
 * is already on screen, and where the file is — the transcript path is
 * resolved from the sidecar's OWN session identity via the engine's
 * `getTranscriptPath()`, never from frame content (SECURITY-MINIMUM HC1's
 * posture, applied to a read).
 *
 * Read tiers stay sidecar-owned. Main identifies the renderer document so
 * successive requests can advance without confusing a reload with a repeat.
 * Neither identity authorizes a path, offset, or larger read.
 *
 * App-owned vocabulary — the engine's shared `appClientMessageSchema` is
 * deliberately NOT extended (the WS server shares it and has no handler for
 * this frame). The sidecar validates it with its own local Zod schema plus a
 * closed `checkStrictKeys` entry that REJECTS any extra property rather than
 * stripping it, and enforces one in-flight request per session at the boundary
 * rather than trusting the renderer's disabled control. Additive when introduced
 * — no `PROTOCOL_VERSION` bump.
 */
export const HISTORY_LOAD_EARLIER_VERB_TYPES = [
  'history.loadEarlier',
] as const

export type HistoryLoadEarlierVerbType =
  (typeof HISTORY_LOAD_EARLIER_VERB_TYPES)[number]

/**
 * Read further back into THIS session's transcript. The renderer authors
 * nothing but the T5a-analog `requestId`; the envelope supplies the protocol
 * version and the session address.
 */
export type HistoryLoadEarlierMessage = {
  type: 'history.loadEarlier'
  requestId: string
  /** Main-stamped document identity; resets view-local recovery progress after reload. */
  viewId?: string
  /**
   * MAIN-AUTHORED (decisions/HISTORY-LOAD-EARLIER.md §The view anchor). The uuid
   * of the oldest transcript message Electron main's replay ring still retains
   * for this session, present ONLY when that ring is lossy — i.e. only when the
   * view the reader is holding is known to start below where the sidecar
   * believes it does.
   *
   * It exists because the sidecar's own per-connection anchor answers "what did
   * I send this socket", and that stops being what the reader HOLDS the moment
   * main's ring evicts a head or a renderer reload rebuilds the pane from that
   * ring alone. Without it the sidecar can answer `complete: true` over a
   * transcript with a hole in it, and the renderer clears the boundary row that
   * was the reader's only route back.
   *
   * NEVER renderer-authored: `stampHistoryViewAnchor`
   * (`app/main/mainDecisions.ts`) drops whatever key arrived from the renderer
   * and re-stamps it from main's own ring at `forward`, the single point every
   * renderer frame passes through on its way to the sidecar. It is still
   * validated at the sidecar as inbound vocabulary (uuid-shaped, on the closed
   * `checkStrictKeys` allowlist), because the sidecar is the trust boundary and
   * a preload-side or main-side check is never sufficient on its own
   * (SECURITY-MINIMUM §2 R2). Nothing is authorized by it: it is compared for
   * equality against uuids from the sidecar's OWN disk read and steers no file,
   * no budget, and no amount.
   *
   * Additive when introduced — no `PROTOCOL_VERSION` bump. Absent means "main has
   * nothing to add", which is the pre-existing behaviour.
   */
  viewAnchorUuid?: string
  /** Main's replay ring is lossy, including when no message UUID survives. */
  viewTruncated?: true
}

/* ------------------------------------------------------------------------- *
 * HOST-REQUEST-PLANE (decisions/HOST-REQUEST-PLANE.md)
 *
 * The one place the desktop wire runs the OTHER way: a sidecar asks Electron
 * main to do something, and main answers. Everything else inbound is a renderer
 * verb; these two are main-originated, and they are the only two inbound kinds
 * SECURITY-MINIMUM's Addendum 2026-07-04 (as amended 2026-09-03, HRP §9) admits.
 * A third is not an addition, it is a re-opened ruling.
 *
 * Both are app-owned vocabulary validated by sidecar-LOCAL schemas plus a closed
 * `checkStrictKeys` entry, exactly like C2 and the load-earlier verb: the
 * engine's shared `appClientMessageSchema` is deliberately NOT extended.
 * Additive when introduced — no `PROTOCOL_VERSION` bump.
 * ------------------------------------------------------------------------- */

/**
 * The CLOSED verb allowlist (HR1). Three are the model-facing verbs of HRP §2;
 * `peer.ack` is the fourth and is not model-facing at all.
 *
 * `peer.ack` exists because HRP §4 step 6 makes main hold a routed message until
 * the recipient sidecar says it took it — but names no transport for the ack
 * itself. (Step 6's "ack = enqueued" was reruled to "ack = consumed" on
 * 2026-09-04: an enqueue is not a hand-off, so acking there lost the message
 * whenever the recipient died before its turn read it. The verb and its payload
 * are unchanged; only the moment the sidecar sends it moved, which is why this
 * needed no wire change at all.) The two candidates were a new OUTBOUND frame
 * kind (which §5's change list does not list, and which would put a third
 * app-owned kind on the wire for one boolean) and this: an existing frame, an
 * existing handler, one more entry in a list main already closes. It carries no
 * model input — the sidecar mints it from a `messageId` main itself stamped —
 * and it is unreachable from any tool.
 */
export const HOST_REQUEST_VERBS = [
  'browser.navigate',
  'browser.read',
  'browser.screenshot',
  'browser.act',
  'browser.describe',
  'peers.list',
  // Additive verb, not a new inbound kind. See design/2026-10-17-peer-announce.md.
  'peer.announce',
  'peer.create',
  'peer.deliver',
  'peer.ack',
  'workspaces.list',
  'workspace.jump',
  'workspace.ready',
  'workspace.cancel',
  'workspace.transition.begin',
  'workspace.transition.finish',
] as const

export type HostRequestVerb = (typeof HOST_REQUEST_VERBS)[number]

/**
 * The host-request plane's own closed error vocabulary — a THIRD union beside
 * `ErrorFrame['code']` (transport) and `HostErrorCode` (control plane). It is
 * kept separate for the same reason those two are (hostApi.ts F3 §3): merging
 * them would make one plane's refusal readable as another's, and this one is the
 * only plane whose caller is a model rather than a person or a process.
 */
export const HOST_REQUEST_ERROR_CODES = [
  /** Args failed the per-verb schema, or a strict-key check. */
  'bad_request',
  /** HR1 — over `MAX_HOST_REQUEST_BYTES`. */
  'too_large',
  /** HR1 — over `MAX_HOST_REQUESTS_PER_WINDOW` in the window. */
  'rate_limited',
  /** Not on the closed verb allowlist. */
  'unknown_verb',
  /** HR3 — no such row, or a row the caller may not name (another workspace). */
  'session_not_found',
  /** HR4 — HC4's caps, or the registry churn rule. */
  'session_limit',
  /** The requester's own workspace no longer exists. */
  'invalid_cwd',
  /** The child process failed to start. */
  'spawn_failed',
  /** Main failed in a way the caller cannot act on. */
  'internal_error',
  /**
   * Minted on BOTH sides for the same fact, that a call did not answer in
   * time: by the sidecar when no `host.result` arrives inside
   * `HOST_REQUEST_TIMEOUT_MS`, and by main when a host call it made outlives
   * `PEER_HOST_CALL_TIMEOUT_MS`. Main used to report its own timeout as
   * `spawn_failed`, which said the work had not happened when the truth was
   * that it had not answered, and the work then often completed. It is in this
   * union rather than a second one so a
   * caller pattern-matches ONE closed set; the requesting side never hangs, and
   * a timeout on `peer.create` deliberately does not auto-retry — the row is
   * named and visible from the moment it is persisted, so the answer is to look
   * at the peer list, not to spawn again.
   */
  'timeout',
  /** SIDECAR-minted: no connection to main is open, so nothing can be asked. */
  'unavailable',
] as const

export type HostRequestErrorCode = (typeof HOST_REQUEST_ERROR_CODES)[number]

/** A typed host-request failure. Never a throw into main (HR1). */
export type HostRequestError = {
  code: HostRequestErrorCode
  message: string
}

/** A peer row's liveness, as `peers.list` reports it (PEER-SESSIONS §3). */
export type PeerStatus = 'live' | 'parked' | 'closed'

/**
 * What a live session is DOING, as the `activity` frame reports it. `needs_user`
 * outranks `running` because a peer stuck on a permission prompt is the case a
 * creator most needs to see, and it is not "busy".
 */
export const ACTIVITY_PRESENCES = ['running', 'needs_user', 'idle'] as const

export type ActivityPresence = (typeof ACTIVITY_PRESENCES)[number]

/** One row of the `peers.list` answer (HRP §2 verb table, PEER-SESSIONS §3). */
export type PeerDescriptor = {
  name: string
  appSessionId: SessionId
  /**
   * The transcript key. Null until the row's first ready frame, which means
   * "nothing to read yet", NOT "no such peer". It is here because a later
   * wave's reader opens `<engineSessionId>.jsonl` itself and the mapping lives
   * only in main's registry, which R2 forbids a sidecar to read.
   */
  engineSessionId: string | null
  status: PeerStatus
  /** From the `activity` frame. ABSENT for a row that is not live. */
  presence?: ActivityPresence
  /**
   * What the session is RUNNING on: the resolved model id and the reasoning
   * effort actually applied, read off the row's own `run-controls.snapshot`
   * ({@link RunControlsSnapshot} `model.current` / `effort.current`). ABSENT for
   * a closed row, and absent for one that has not announced yet, on the
   * `presence` rule: a value nobody measured is not filled in.
   *
   * OBSERVED, never the value a `CreatePeer` asked for, because a spawn-time
   * value is wrong three ways: a user-created session never had one, a `/model`
   * or `/effort` change moves the session without telling main, and an
   * unrecognised effort is dropped at the child in favour of the user's saved
   * setting — so the asked-for value may never have been what ran. A parked row
   * keeps its last observed value: its engine is gone, so nothing can move it
   * while parked. On the way back it is briefly the PREVIOUS process's value: a
   * restoring row counts as live while it spawns, and the sidecar sends `ready`
   * before it sends the run-controls snapshot, so a `peers.list` timed into that
   * gap reads a value the new process has not confirmed. One synchronous frame
   * dispatch wide, and only a concurrent list can observe it.
   *
   * The model id is NOT checked against a known set anywhere on this path. The
   * engine passes unrecognised ids through so a new model works the day it
   * ships; reporting the value is what makes a typo visible, and a typo is
   * exactly what the reader needs to see here.
   */
  model?: string
  effort?: string
  /**
   * The creating session, when an agent created this one. `name` is null when
   * the creator's row has been reaped: ids are not reused and names are, so the
   * id is what is stored and the name is resolved at read time.
   */
  createdBy?: { appSessionId: SessionId; name: string | null }
  title: string | null
  lastActivity: number
  /** Title/model/effort left out to fit the roster; the peer itself is still listed. */
  detailsOmitted?: true
  notice?: PeerNotice
  /** A notice exists but its text did not fit the whole-answer budget. */
  noticeOmitted?: true
}

/** Why main refused to route a peer message (HRP §4 step 6). */
export const PEER_DELIVER_REFUSAL_REASONS = [
  'user_stopped',
  'hop_loop',
  'hop_runaway',
  'rate',
  'duplicate',
  'queue_full',
  'wake_failed',
  /**
   * The recipient was ALREADY AWAKE and the hand-off to its process failed
   * anyway. Distinct from `wake_failed` on purpose: that one means a parked row
   * could not be brought back, and reporting it for a live peer tells the
   * sending model its peer is unreachable when the peer is sitting there
   * running. Not in §4 step 6's original list; the decision doc needs the
   * addition recorded.
   */
  'delivery_failed',
  /**
   * The sender addressed the session that created it, and the row now holding
   * that name is NOT that session (F17, ruling 11 of 2026-09-06;
   * HOST-REQUEST-PLANE §4 step 1a, PEER-SESSIONS §2).
   *
   * A peer learns its creator's name once, at spawn. Names are unique only
   * among current registry rows and are released when a row is reaped
   * (`app/host/peerNames.ts`, `app/host/registry.ts` `isReapableForBound`), so
   * a reissued name makes the remembered one point at a stranger. The ruling
   * is that such a send is REFUSED, never redirected: delivering it would put
   * one session's private context into another's transcript.
   */
  'creator_reissued',
] as const

export type PeerDeliverRefusalReason =
  (typeof PEER_DELIVER_REFUSAL_REASONS)[number]

/**
 * What happened to one routed peer message. The sending model reads this in its
 * tool result, so it never reasons from a false belief that a peer heard it.
 */
export type PeerDeliverOutcome =
  | 'queued_live'
  | 'queued_wake'
  | `refused:${PeerDeliverRefusalReason}`

/**
 * Per-verb args, strictly validated at main before use. Model-facing verbs
 * cannot author an execution cwd (HC1/HR3), account (R10), permission mode
 * (§0a), or sender (`from`, HR2). Internal transition finish reports only the
 * engine's settled cwd observation; it grants no execution destination.
 *
 * `expectCreatorId` does not weaken that list. It is not the SENDER's identity,
 * which is still the connection and nothing else; it is not model-authored,
 * since the sidecar reads its own spawn env (`CATCODE_SIDECAR_CREATED_BY`,
 * host-owned like the cwd) and no
 * tool argument reaches it; and it can only ever NARROW a delivery, never widen
 * one, because main resolves the name first and the id is compared against the
 * row that name already produced. See the field's own comment below.
 */
export type HostRequestArgs = BrowserRequestArgs & {
  'workspaces.list': { cursor?: string; scope?: 'selected' }
  'workspace.jump': { operationId: string; destinationHandle: string }
  /** Engine-authored readiness; the connection supplies process identity. */
  'workspace.ready': { operationId: string; tipUuid: string; toolUseId: string }
  'workspace.cancel': { operationId: string }
  /** Internal cwd coordination only, never a model-authored destination. See HOST-REQUEST-PLANE. */
  'workspace.transition.begin': { operationId: string }
  'workspace.transition.finish': { operationId: string; cwd: string }
  'peers.list': { cursor?: string }
  'peer.announce': PeerNoticeInput
  'peer.create': { prompt: string; model?: string; effort?: string }
  'peer.deliver': {
    to: string
    text: string
    /**
     * The `appSessionId` this sender remembers as its creator's, sent ONLY when
     * `to` names that creator (F17, ruling 11 of 2026-09-06;
     * HOST-REQUEST-PLANE §4 step 1a, PEER-SESSIONS §2).
     *
     * Names are released on reap and reissued; ids are not. So main compares
     * this against the row the name resolved to and refuses
     * `refused:creator_reissued` when they differ, rather than delivering to
     * whoever now holds the name. Absent means the ordinary path, unchanged:
     * the sender is not addressing its creator, or it never had one.
     */
    expectCreatorId?: string
  }
  'peer.ack': { messageId: string }
}

/** Per-verb `value` on a successful `host.result`. */
export type HostRequestValues = BrowserRequestValues & {
  'workspaces.list': {
    workspaces: Array<{ handle: string; name: string; path: string } & Partial<ProjectMetadata>>
    eligible: boolean
    nextCursor?: string
    remainingProjects?: number
  }
  'workspace.jump': { operationId: string; status: 'accepted' }
  'workspace.ready': { operationId: string; status: 'ready' }
  'workspace.cancel': { operationId: string; status: 'cancelled' | 'not_accepted' }
  'workspace.transition.begin': { operationId: string }
  'workspace.transition.finish': { operationId: string }
  'peers.list': { peers: PeerDescriptor[]; nextCursor?: string; remainingPeers?: number }
  'peer.announce': { postedAt: number; saved?: false }
  'peer.create': {
    name: string
    appSessionId: SessionId
    /**
     * Present when the row exists but a later step failed. `ready` = the child
     * never announced itself in time; `prompt` = it did and the opening message
     * was refused. The row is KEPT either way: it is a real session the operator
     * can see, and the caller can send it the prompt itself.
     */
    failedStep?: 'ready' | 'prompt'
  }
  'peer.deliver': { messageId: string; outcome: PeerDeliverOutcome }
  'peer.ack': { messageId: string }
}

/**
 * Main's answer to one `host.request`, correlated by the `requestId` the SIDECAR
 * minted (the T5a analog `history.loadEarlier.result` already uses). A result
 * whose id matches no pending request is dropped and logged at the sidecar.
 *
 * `protocolVersion` and `sessionId` are deliberately absent: they are the
 * `ClientFrame` envelope `supervisor.send` adds, not fields the handler authors
 * twice (HRP §2).
 */
export type HostResultMessage = {
  type: 'host.result'
  requestId: string
  ok: boolean
  /** Present when `ok`. */
  value?: HostRequestValues[HostRequestVerb]
  /** Present when not `ok`. */
  error?: HostRequestError
}

/**
 * One peer message, routed by main to the recipient sidecar (HRP §4 step 2).
 *
 * Every field is MAIN-STAMPED. `from` and `fromSessionId` are the requester's
 * identity as main read it off the connection (HR2), never anything the sending
 * sidecar wrote; `messageId` is minted by main and is what the ack and the
 * operational-log line are keyed on. The recipient sidecar treats all of it as
 * DATA.
 *
 * There is deliberately NO hop chain on this frame. An earlier revision carried
 * one so a recipient could show where a message came through, and nothing ever
 * read it: it crossed the trust boundary, was validated, and was dropped. HR5's
 * whole posture is the smallest inbound surface that does the job, and a field
 * with no consumer is surface for nothing. The chain stays entirely main-side,
 * where the loop stop lives (§4 step 2) and where a compromised sidecar cannot
 * reach it — which it could not anyway, since main derived it rather than
 * reading it, but a field that does not exist cannot be argued about later.
 *
 * The only field carrying model-authored content is `text`, and it is bounded by
 * `MAX_PEER_TEXT_BYTES` at main and re-bounded at the sidecar.
 */
export type PeerDeliverMessage = {
  type: 'peer.deliver'
  messageId: string
  /** The SENDER's peer name, for the transcript label and the tag attribute. */
  from: string
  fromSessionId: SessionId
  text: string
  /**
   * Deliver the text WITHOUT the `<cross-session-message>` wrapper.
   *
   * True for exactly one message: the creation prompt of a session this peer
   * plane just spawned (PEER-SESSIONS §5). R8 defines an agent-created session
   * as the operator opening a tab, so its opening instruction is its own first
   * prompt; tagging it would make the auto-mode classifier judge every gated
   * action in that session with zero user intent behind it.
   *
   * OPTIONAL and default-false on purpose: absent means tagged, which is the
   * fail-closed direction. It is an explicit flag rather than something the
   * sidecar infers from "is this the first message", because inferring it would
   * make the classifier's posture depend on a race.
   */
  assignment?: { parentSessionId: string; userMessageId: string }
  untagged?: boolean
}

/** Host-only handoff lifecycle. Paths and user prompts are absent; the engine
 * reads its durable operation by its own conversation identity.
 */
export type WorkspaceHandoffMessage = {
  type: 'workspace.handoff'
  requestId: string
  operationId: string
  forGeneration: string
} & (
  | { action: 'verify'; tipUuid: string; toolUseId: string }
  | { action: 'continue'; continuationId: string }
  | { action: 'status' }
  | { action: 'cancel'; cancelId: string }
  | { action: 'settle'; outcome: 'failed' | 'cancelled' | 'uncertain' }
  | { action: 'release'; authorizationRevision: number }
  | { action: 'prepare_recovery' | 'cancel_recovery'; recoveryId: string }
)
export type { ResumeCheckpoint, ResumeCheckpointV1, ResumeCheckpointV2, WorkspaceHandoffIdentity, WorkspaceHandoffExecutionRecord,
  WorkspaceHandoffSnapshot, WorkspaceHandoffAction, WorkspaceHandoffDisposition, WorkspaceHandoffReason } from './workspaceHandoff.js'
export type WorkspaceHandoffResultFrame = {
  kind: 'workspace.handoff.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  operationId: string
  action: import('./workspaceHandoff.js').WorkspaceHandoffAction
  disposition: import('./workspaceHandoff.js').WorkspaceHandoffDisposition
  reason?: import('./workspaceHandoff.js').WorkspaceHandoffReason
  status?: import('./workspaceHandoff.js').WorkspaceHandoffSnapshot
}
/** Cumulative execution and gate evidence; main consumes it without UI replay. */
export type WorkspaceHandoffStateFrame = {
  kind: 'workspace.handoff.state'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  operationId: string
  status: import('./workspaceHandoff.js').WorkspaceHandoffSnapshot
}

/**
 * Everything a client may send toward a sidecar: the engine's allowlisted
 * vocabulary plus the app-owned C2 frame, the P4-5 account verbs, main's
 * host-originated account-deletion invalidation, the P4-13 RemoteSettings verbs,
 * the P4-19 settings write verb, the IDLE-PARK frame, the load-earlier read
 * verb, and the two host-request-plane kinds above.
 */
/** Decision: docs/plans/2026-10-22-inline-command-run.md §4A,B.
 * Only canonical source identity crosses inbound; execution text is engine-owned.
 * Additive optional run display facts: docs/plans/2026-10-23-inline-command-run-ux.md
 * §3 slices 1-2. Existing snapshots remain valid; no protocol version bump.
 */
export type InlineCommandStartMessage = {
  type: 'inline-command.start'
  requestId: string
  generation: string
  source: import('./inlineCommand.js').InlineCommandSource
}
export type InlineCommandStopMessage = {
  type: 'inline-command.stop'
  requestId: string
  generation: string
  runId: string
}
export type InlineCommandGetMessage = {
  type: 'inline-command.get'
  requestId: string
}
export type InlineCommandMessage = InlineCommandStartMessage | InlineCommandStopMessage | InlineCommandGetMessage
export type InlineCommandSnapshotFrame = {
  kind: 'inline-command.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  generation: string
  runs: import('./inlineCommand.js').InlineCommandRun[]
  requests?: import('./inlineCommand.js').InlineCommandRequest[]
}

/** Plan selection from chat or a notification, bound to the exact pending request. */
export type PlanApproveMessage = {
  type: 'notification.planApprove'
  requestId: string
  optionIndex: number
}

export type SidecarClientMessage =
  | { type: 'diagnostics.get' }
  | InlineCommandMessage
  | WorkStatusRequest
  | LidWorkControl
  | AppClientMessage
  | PermissionSetModeMessage
  | PlanApproveMessage
  | AskUserQuestionAnswerMessage
  | import('./nonblockingQuestions.js').QuestionVerb
  | AccountSwitchMessage
  | AccountProfileDeletedMessage
  | AccountProfileSignedOutMessage
  | WorkspaceTrustMessage
  | RemoteVerbMessage
  | SettingsVerbMessage
  | TaskControlVerbMessage
  | RunControlVerbMessage
  | SessionActionVerbMessage
  | ContextBreakdownVerbMessage
  | PromptRecallMessage
  | PromptForceMessage
  | AppParkMessage
  | HistoryLoadEarlierMessage
  | HostResultMessage
  | PeerDeliverMessage
  | WorkspaceHandoffMessage

/**
 * The complete set of frames a client may send toward a sidecar. The `message`
 * is the allowlisted client vocabulary; the envelope adds only the protocol
 * version and the session address. Anything whose `message` fails validation
 * at the sidecar is rejected (SECURITY-MINIMUM §2 R2).
 */
export type ClientFrame = {
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  message: SidecarClientMessage
}

/* ------------------------------------------------------------------------- *
 * Sidecar → main/renderer (outbound from the engine)
 * ------------------------------------------------------------------------- */

/**
 * `app.ready` handshake. Emitted once per attach so the renderer knows the
 * channel is open and can read the initial session state.
 */
export type ReadyFrame = {
  kind: 'ready'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  engineSessionId: string
  /** Desktop restore state. Additive when introduced; absent means no interrupted turn. */
  turnInterrupted?: boolean
  restingUntil?: number
  workspace?: WorkspaceObservation
  payload: AppReadyPayload
}

/** The sidecar has sent every retained history frame for this attachment. */
export type HistoryReplayCompleteFrame = {
  kind: 'history.replay.complete'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
}

/** Display-only nested-history availability, retained across renderer reloads. */
export type HistoryAvailabilityFrame = {
  kind: 'history.availability'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  unavailableParentToolUseIds: string[]
  /** Applies to recovered rows, which main deliberately excludes from its ring. */
  recovered?: true
}

/**
 * A single controller event, forwarded raw. `event` is the whole
 * `AppSessionEvent` — including `event.message: SDKMessage` for `type:'message'`
 * — serialized to one JSON frame. This is the raw-forwarding serializer proven
 * in TRANSPORT-DECISION.md §2, NOT `createAppSessionEventMapper`.
 *
 * **User-turn provenance (`SDKUserMessage.origin`).** Most of the engine's
 * `MessageOrigin` kinds (`src/types/message.ts`) are engine-INJECTED turns
 * that nonetheless carry `role: 'user'` — `task-notification`, `coordinator`,
 * `channel`, `teammate`, `deferred-continuation` and `peer`. Until this field
 * existed the discriminant never left the engine process, so the renderer could
 * only sniff message TEXT for one of them and rendered the rest as the operator's own
 * pink right-aligned bubble. `origin` now rides the raw `SDKUserMessage` on this
 * frame (engine side: `mappers.ts` `toSDKMessageOrigin`), and
 * `transcriptProjector.ts` reads it instead of re-implementing the engine's
 * provenance rules renderer-side (the hand-copied `isTaskNotificationText`
 * mirror it replaced was exactly that duplication).
 *
 * The decision that makes it safe (recorded here inline, the way the C2 account
 * verbs' reasoning is recorded above):
 *
 *  - **Additive when introduced — NO `PROTOCOL_VERSION` bump.** No frame changed shape:
 *    an optional field appeared on a message the frame already carried whole.
 *    A renderer that ignores `origin` behaves exactly as before, and an engine
 *    that predates it (a resumed transcript, an older sidecar) simply omits it —
 *    which is why absent must keep meaning "the operator typed this".
 *  - **Outbound-only.** No inbound frame kind, no preload channel, no new
 *    renderer vocabulary. The renderer cannot author or influence `origin`; the
 *    engine is its sole writer, so it is not an attack surface — it REMOVES the
 *    renderer's need to infer provenance from attacker-influenceable text.
 *  - **Secret-owner invariant untouched (SECURITY-MINIMUM §4).** The projection
 *    is NARROWED at the engine, not forwarded whole: `task-notification` keeps
 *    `status`/`summary`/`toolUseId`/`result`/`usage` and DROPS `taskId` +
 *    `outputFile` (internal bookkeeping with no display meaning — a UI that
 *    reprinted the raw banner put both on screen, the 2026-08-01 leak); every
 *    field kept is one the transcript actually renders, and `result`/`usage`
 *    already crossed inside the banner text this frame carries, so the widening
 *    adds no byte the renderer could not already read. `teammate` keeps only the sender
 *    handle (never the `TeammateMessageContract[]` payload), and `channel` DROPS
 *    `meta: Record<string, string>` — whose KEYS are authored by a third-party
 *    MCP channel server, so a key named `authorization`/`apiKey` would trip
 *    `secretGuard`'s key-name scan and cost the whole frame. That is the same
 *    keys-as-values trap `SettingsSnapshot.resolved` is shaped as an array to
 *    avoid. Every surviving field is a short enum or handle; `secretGuard` and
 *    `MAX_OUTBOUND_FRAME_BYTES` still apply to the frame unchanged.
 */
export type EventFrame = {
  kind: 'event'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  workspace?: WorkspaceObservation
  /**
   * Present (`true`) ONLY on restored-history frames a resumed sidecar replays
   * at attach (F2 — decisions/RESTORE-HISTORY.md): the same resumed `Message[]`
   * that seeded the engine's turn context (F1), converted by the engine's own
   * `toSDKMessages`. Additive when introduced; a renderer may ignore it (rows render
   * identically) or use it for a "restored" divider / notification suppression.
   * Never set on live events.
   */
  replay?: true
  /**
   * Present (`true`) ONLY on the frames one `history.loadEarlier` recovered
   * from disk (decisions/HISTORY-LOAD-EARLIER.md, blockers B1 and B2).
   *
   * It exists to tell an INSERTION apart from an append. Transcript order is
   * frame ARRIVAL order — the projector has no sort — and a restore replay
   * follows its `ready` frame, which resets that session's existing projection
   * before the replay tail arrives. Messages recovered mid-session are OLDER
   * than everything on screen and must be placed above it, which is a different
   * operation from the append every other event frame gets, and nothing else on
   * the wire distinguishes the two.
   *
   * A recovered frame IS genuinely replayed history, so it sets BOTH this and
   * `replay`. Restore-on-attach frames set only `replay`. Consumers that care
   * about "this is not a live event" keep reading `replay` and are unaffected;
   * the two consumers that care about the difference are the renderer's
   * projector (inserts at the head instead of appending, B1) and main's replay
   * ring (does not retain it at all, so eviction can never leave a retained
   * tail with a hole in it, B2).
   *
   * Additive when introduced — no `PROTOCOL_VERSION` bump. A consumer that ignores it
   * behaves exactly as before.
   */
  recovered?: true
  event: AppSessionEvent
}

/** Transcript-only barrier used before replaying a conversation rewind. */
export type TranscriptResetFrame = {
  kind: 'transcript.reset'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
}

/**
 * Well-known `ErrorFrame.requestId` marking a LOSSY history replay (F2): the
 * restored transcript exceeded the replay caps (`MAX_HISTORY_REPLAY_FRAMES` /
 * `MAX_HISTORY_REPLAY_BYTES`), so older events were omitted. Emitted BEFORE the
 * retained tail — same boundary idiom as main's replay-buffer truncation frame
 * (`REPLAY_BUFFER_TRUNCATION_REQUEST_ID` below) — so a consumer can never
 * mistake a capped replay for complete history.
 */
export const HISTORY_REPLAY_TRUNCATION_REQUEST_ID = 'catcode.history-truncated'

/**
 * Well-known `ErrorFrame.requestId` marking a LOSSY replay out of main's
 * per-session frame ring: retention evicted the oldest frames, so a renderer
 * that attached late (or reloaded) receives a tail rather than the whole
 * session. Emitted BEFORE the retained tail, the same boundary idiom as its
 * history-replay sibling above.
 *
 * Declared HERE because both processes need it and neither can import the
 * other: main mints it (`app/main/replayBuffer.ts`) and the renderer reads it
 * (`app/renderer/src/rawMessageLog.ts`, `transcriptProjector.ts`). It used to
 * be two private copies of the same literal, one per side.
 */
export const REPLAY_BUFFER_TRUNCATION_REQUEST_ID = 'catcode.replay-truncated'
export const PREVIEW_REPLAY_TRUNCATION_REQUEST_ID =
  'catcode.preview-replay-truncated'

/**
 * A `pong` in reply to `app.ping` (liveness only, no side effects —
 * SECURITY-MINIMUM §2 A4).
 */
export type PongFrame = {
  kind: 'pong'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  nonce: string
}

/**
 * Structured error. Codes mirror the WS server's `app.error` set so the
 * renderer can share error handling regardless of transport.
 */
export type ErrorFrame = {
  kind: 'error'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId?: string
  code:
    | 'bad_request'
    | 'turn_already_running'
    | 'permission_not_found'
    | 'unauthorized'
    | 'internal_error'
	    | 'session_not_found'
	    | 'session_not_ready'
	    | 'session_disconnected'
  message: string
  retryable: boolean
}

/**
 * C3 — the read-only permission-context snapshot payload
 * (decisions/PERMISSION-BOUNDARY.md §4). Built at the sidecar from the
 * ENGINE's live `ToolPermissionContext` — never reconstructed renderer-side
 * from update echoes (settings-file and hook-applied rules would be
 * invisible). JSON-POJO shape on purpose: the engine context's
 * `additionalWorkingDirectories` is a Map, which the JSON-safety guard
 * fail-closes on, so the sidecar converts it to the entries array here.
 */
export type PermissionContextSnapshot = {
  mode: string
  /** Engine-owned return mode while Plan is active, when one is recorded. */
  prePlanMode?: string
  /** Rule strings keyed by PermissionRuleSource (userSettings, cliArg, …). */
  alwaysAllowRules: Record<string, string[]>
  alwaysDenyRules: Record<string, string[]>
  alwaysAskRules: Record<string, string[]>
  /**
   * Read-only display metadata derived by the sidecar with the engine's own
   * permission-rule parser (P4-34). Keeping the classification beside the
   * authoritative strings avoids teaching the renderer the rule grammar.
   */
  ruleMetadata: Array<{
    behavior: 'allow' | 'deny' | 'ask'
    source: string
    rule: string
    matchType: 'exact' | 'prefix' | 'wildcard'
  }>
  /** Engine policy truth; this is not P4-19's per-setting `managed` flag. */
  managedRulesOnly: boolean
  /** Whether the engine's permission classifier is currently available. */
  permissionClassifierEnabled: boolean
  additionalWorkingDirectories: Array<{ path: string; source: string }>
  isBypassPermissionsModeAvailable: boolean
}

/**
 * C3 outbound frame. Emitted on attach (immediately after `ready`) and on
 * every change of the engine's live context (store subscription — the context
 * also mutates without boundary involvement, e.g. PermissionRequest hooks
 * applying rules mid-turn). Read-only; feeds the rules editor's read path.
 */
export type PermissionContextFrame = {
  kind: 'permission.context'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  context: PermissionContextSnapshot
}

/* ------------------------------------------------------------------------- *
 * Settings read-seam (P4-3) — the read-only settings source/precedence model
 * ------------------------------------------------------------------------- */

/**
 * The five settings layers, ASCENDING precedence (later wins) —
 * `src/utils/settings/constants.ts:7-22` `SETTING_SOURCES`. Redeclared here as a
 * local string-literal union (the P0-3 isolation idiom — never a direct engine
 * import) so main/preload/renderer typecheck without the engine's Bun graph.
 * Structurally identical to the engine's `SettingSource`, so the sidecar assigns
 * across without a cast.
 */
export type SettingSourceId =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'flagSettings'
  | 'policySettings'

/**
 * Where the active policy (managed) layer resolves from —
 * `getPolicySettingsOrigin()` (settings.ts:376). null when nothing is managed.
 */
export type PolicySettingsOrigin =
  | 'remote'
  | 'plist'
  | 'hklm'
  | 'file'
  | 'hkcu'

/**
 * P4-3 — the read-only settings snapshot (C3 precedent: read-only outbound,
 * secretGuard-clean BY CONSTRUCTION). It carries the SOURCE / editable /
 * managed MODEL only — never a setting VALUE — so no credential-bearing value
 * (`env`, `apiKeyHelper`, …) ever serializes; the snapshot cannot leak a secret
 * and the outbound secret guard trivially passes. Panels (P4-12) render values
 * through their own controls; this seam only tells each field WHERE its value is
 * resolved from and whether it is editable or managed.
 *
 * Built at the sidecar ONCE at spawn, from the engine's non-resetting per-source
 * reader (`getSettingsForSource` over the enabled `SETTING_SOURCES`) — NOT
 * `getSettingsWithSources()`, which resets the engine's global settings cache.
 * Resolution is rooted at the sidecar's own cwd (P3-1), so the project/local
 * layers are the SESSION's, matching what the engine's `canUseTool` enforces.
 */
export type SettingsSnapshot = {
  /**
   * The enabled, non-empty layers in ASCENDING precedence (index 0 lowest).
   * `keys` are the top-level setting NAMES present at that layer — names only,
   * never values. `origin` is the layer's settings-file path (or a policy
   * descriptor), for the source-badge tooltip.
   */
  layers: Array<{ source: SettingSourceId; origin: string; keys: string[] }>
  /**
   * Per effective top-level key, the WINNING (highest-precedence) layer that set
   * it, plus its editable/managed status. An ARRAY, not a keyed record, so
   * setting names ride as string VALUES — never as object keys the outbound
   * secret guard would inspect (a key literally named `apiKey` could otherwise
   * block the frame). `managed` ⇒ the policy layer (locked); `editable === false`
   * also covers `flagSettings` (a session CLI override settings cannot rewrite,
   * though it is not "managed").
   */
  resolved: Array<{
    key: string
    source: SettingSourceId
    editable: boolean
    managed: boolean
  }>
  /** The active policy layer's origin, or null when nothing is managed. */
  policyOrigin: PolicySettingsOrigin | null
  /**
   * P4-19 — the current effective VALUE of each key in the closed
   * `EDITABLE_SETTINGS` allowlist that is set at some layer, so the value
   * editors can reflect real state (a key ABSENT here is unset everywhere → its
   * built-in default in `EDITABLE_SETTINGS` applies). Deliberately NOT the whole
   * settings object: every key here is a non-secret scalar (booleans / small
   * enums / one bounded int), so no credential rides this frame — `secretGuard`
   * still scans it as defense-in-depth. An ARRAY (the setting name rides as the
   * `key` string VALUE, never as an object key the secret guard would inspect),
   * carrying the winning (highest-precedence) layer's value.
   */
  editableValues: Array<{
    key: string
    value: EditableSettingValue
    source: SettingSourceId
  }>
  /**
   * P4-19 — the live option set for each `dynamic-enum` editable key (e.g.
   * `outputStyle`), captured ONCE at spawn from the engine's real registry
   * (`getAllOutputStyles`). The renderer's select renders these; the sidecar
   * membership-checks a write against them (the closed gate for a genuinely
   * dynamic option set). Bounded + non-secret by construction: only option
   * NAMES + short human descriptions ride here (no `env`, token, or credential
   * value), so `secretGuard` still scans it purely as defense-in-depth. Optional
   * + tolerant-read (`availableOptions ?? []`): a snapshot that predates the
   * field, or a spawn where the registry read failed, simply carries no options
   * and the affected select renders disabled rather than throwing.
   */
  availableOptions?: Array<{
    key: string
    options: Array<{ value: string; label: string; description?: string }>
  }>
  /**
   * CC-13 — the persisted `permissions.defaultMode` setting: the value plus the
   * layer it resolved from. ABSENT when the key is unset at every enabled layer,
   * in which case the engine chooses the session's opening mode itself
   * (`src/utils/permissions/permissionSetup.ts:758-796`) — so absent means "not
   * configured", never "unknown".
   *
   * It needs its own field because neither existing carrier can hold it:
   *  - `resolved` carries TOP-LEVEL key names only, so a nested key is invisible
   *    there (`permissions` appears; `permissions.defaultMode` never can);
   *  - `editableValues` is the P4-19 WRITE allowlist — `EDITABLE_SETTING_KEYS`
   *    is what gates the sidecar's write path — and a permission mode must stay
   *    READ-ONLY at this boundary. `permission.setMode` is session-scoped by
   *    construction and deliberately has no destination for `defaultMode`
   *    (decisions/PERMISSION-BOUNDARY.md §3, `sidecar/permissionDomain.ts:44-48`).
   *
   * Read-only outbound and non-secret by construction (a short mode enum + a
   * layer id), so `secretGuard` passes trivially. Optional + tolerant-read,
   * following the `availableOptions` precedent: a snapshot predating the field
   * simply carries none and the pane renders the unset state.
   */
  permissionDefaultMode?: { value: string; source: SettingSourceId }
}

// Compile-time guard: an editable source must be a real settings layer.
type _EditableSourceIsSettingSource = EditableSettingSource extends SettingSourceId
  ? true
  : never
const _editableSourceCheck: _EditableSourceIsSettingSource = true
void _editableSourceCheck

/**
 * P4-3 outbound frame. Emitted on attach (after `ready` + the C3
 * `permission.context`, before history replay), and RE-EMITTED after a P4-19
 * `settings.setValue` write lands (so the value editors and provenance badges
 * reflect the change without a restart). Writes never cross this READ frame —
 * they go through the app-owned `settings.setValue` verb, applied via the
 * engine's `SettingsUpdater`-under-lock form (P3-5a, `settings.ts:480`). The
 * re-read reflects the persisted file (source/precedence/editableValues);
 * whether a given key takes effect in the running engine mid-session without a
 * restart remains per-key engine behavior (the session settings cache,
 * `settings.ts:944`).
 */
export type SettingsSnapshotFrame = {
  kind: 'settings.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  settings: SettingsSnapshot
}

/* ------------------------------------------------------------------------- *
 * Agent config read-seam (P4-7) — read-only definition snapshot
 * ------------------------------------------------------------------------- */

/**
 * Agent definition sources. This is a wider taxonomy than settings sources:
 * built-ins and plugin agents participate alongside settings-backed user/project/
 * local/flag/policy definitions (`AgentDefinition.source` in
 * `src/tools/AgentTool/loadAgentsDir.ts`).
 */
export type AgentConfigSourceId =
  | 'built-in'
  | 'plugin'
  | SettingSourceId

export type AgentConfigTools =
  | { mode: 'all' }
  | { mode: 'none' }
  | { mode: 'list'; names: string[] }

export type AgentConfigDefinition = {
  id: string
  agentType: string
  source: AgentConfigSourceId
  baseDir?: string
  filename?: string
  filePath?: string
  plugin?: string
  whenToUse: string
  tools: AgentConfigTools
  disallowedTools?: string[]
  skills?: string[]
  model?: string
  /** Provider is resolved by runtime model routing; it is not an agent definition field. */
  provider: 'runtime'
  effort?: string | number
  permissionMode?: string
  maxTurns?: number
  color?: string
  background: boolean
  memory?: string
  isolation?: string
  hasInitialPrompt: boolean
  hasHooks: boolean
  hasMcpServers: boolean
  mcpServerRefs: string[]
  inlineMcpServerNames: string[]
  requiredMcpServers: string[]
  missingMcpServers: string[]
  active: boolean
  overriddenBy?: AgentConfigSourceId
  available: boolean
  editable: boolean
  readOnlyReason?: string
  systemPrompt: {
    available: boolean
    withheldReason: 'secret-boundary'
  }
}

export type AgentConfigSnapshot = {
  definitions: AgentConfigDefinition[]
  failedFiles: Array<{ path: string; error: string }>
  availableMcpServers: string[]
}

/**
 * P4-7 outbound frame. Emitted on attach, read-only. The snapshot intentionally
 * excludes system-prompt bodies, hooks payloads, and inline MCP config objects:
 * those are real definition fields but may carry secrets or credential-adjacent
 * material, so the renderer receives presence/count/name metadata only.
 */
export type AgentConfigSnapshotFrame = {
  kind: 'agent-config.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  agents: AgentConfigSnapshot
}

/* ------------------------------------------------------------------------- *
 * Goals + memory read-seams (P4-10) — read-only snapshots
 * ------------------------------------------------------------------------- */

/**
 * Mirrors the engine's durable goal statuses (src/utils/threadGoalState.ts).
 * Additive widening: the desktop must be able to show that a goal stopped
 * rather than falling back to a status that reads like success.
 */
export type ThreadGoalStatus =
  | 'active'
  | 'waiting'
  | 'paused'
  | 'blocked'
  | 'stalled'
  | 'budget_limited'
  | 'usage_limited'
  | 'failed'
  | 'complete'

export type ThreadGoalSnapshot = {
  threadId: string
  goalId: string
  objective: string
  status: ThreadGoalStatus
  /**
   * Monotonic engine-side revision. Present so a desktop client can tell a
   * refreshed snapshot from an unchanged one; the renderer never authors it.
   */
  revision: number
  tokenBudget?: number
  /** Real billable provider usage, not conversation-context growth. */
  tokensUsed: number
  continuationTurns: number
  maxContinuationTurns: number
  timeUsedSeconds: number
  createdAtMs: number
  updatedAtMs: number
  summary: string
  /** One clause on why a stopped goal stopped, or null when it is running. */
  statusNote: string | null
}

export type ThreadGoalSnapshotFrame = {
  kind: 'thread-goal.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  goal: ThreadGoalSnapshot | null
}

export type MemoryInstructionType =
  | 'Managed'
  | 'User'
  | 'Project'
  | 'Local'
  | 'AutoMem'
  | 'TeamMem'

export type AutoMemoryType = 'user' | 'feedback' | 'project' | 'reference'

export type MemoryInstructionFile = {
  path: string
  type: MemoryInstructionType
  parent?: string
  globs?: string[]
  contentDiffersFromDisk: boolean
}

export type AutoMemoryHeader = {
  filename: string
  filePath: string
  mtimeMs: number
  description: string | null
  type?: AutoMemoryType
}

/**
 * P4-34 — read-only metadata for one real agent definition that carries a
 * persistent memory directory, read through the host-owned Settings inventory.
 *
 * Per-agent memory is an engine feature, not a prototype invention:
 * `src/tools/AgentTool/agentMemory.ts:13` defines the scope and `:52`
 * `getAgentMemoryDir` resolves the directory; agent definitions declare it at
 * `src/tools/AgentTool/loadAgentsDir.ts` (`memory: z.enum([...]).optional()`).
 *
 * Directory path and file COUNT only — memory bodies never cross the boundary,
 * exactly as the auto-memory rows above withhold theirs.
 *
 * `fileCount: null` means the directory could not be read (a permission error on
 * a project- or local-scope dir under the session cwd, say). The row still ships
 * with its scope and path: an unreadable directory is a fact about ONE agent, and
 * must not cost the reader the rest of the page.
 */
export type AgentMemorySnapshot = {
  agentType: string
  scope: 'user' | 'project' | 'local'
  directory: string
  fileCount: number | null
}

export type MemorySnapshot = {
  autoMemoryEnabled: boolean
  autoMemoryDir: string
  autoMemoryEntrypoint: string
  instructionFiles: MemoryInstructionFile[]
  autoMemories: AutoMemoryHeader[]
  agentMemories: AgentMemorySnapshot[]
  notes: string[]
}

/* ------------------------------------------------------------------------- *
 * Context breakdown read-seam — per-category context occupancy
 * ------------------------------------------------------------------------- *
 *
 * What the terminal's `/context` visualizes, for the composer donut's popover
 * (the prototype's `ContextChip` stacked bar + legend, `Surfaces.jsx:517-537`).
 * Built by the engine's OWN `analyzeContextUsage`
 * (`src/utils/analyzeContext.ts:923`) over this session's real messages, tools,
 * agent definitions and permission context — never re-derived in the sidecar.
 *
 * Requested only when the user opens the popover (`CONTEXT_BREAKDOWN_VERB_TYPES`).
 * The analysis is expensive enough that computing it during attach or per turn
 * spends real money on a panel that may never be opened. The request frame carries
 * no renderer state, so the inbound surface it adds is a bounded id and nothing
 * else.
 *
 * Category `label` and `tokens` are the engine's own (`analyzeContext.ts:1039`
 * onward) and are passed through verbatim — the sidecar never renames a category
 * to match the prototype's cosmetic labels, because the engine's names are what
 * `/context` prints for the same session.
 */
export type ContextBreakdownCategory = {
  /** The engine's category name, verbatim (`ContextCategory.name`). */
  label: string
  tokens: number
  /**
   * The engine's theme colour key (`ContextCategory.color`, a `keyof Theme`).
   * Carried as an opaque string: the renderer owns the key → static Tailwind
   * class map, since terminal theme keys have no meaning in the DOM.
   */
  colorKey: string
  /**
   * Deferred categories (tool-search) are shown for visibility but do NOT count
   * toward usage (`analyzeContext.ts:1075-1092`), so they must be excluded from
   * any total the reader compares against the window.
   */
  deferred: boolean
}

export type ContextBreakdownSnapshot = {
  /**
   * OCCUPANCY only. The engine also appends `Free space` and, under auto-compact,
   * `Autocompact buffer` (`src/utils/analyzeContext.ts:1166,1183`); both describe
   * UNUSED window, and the sidecar strips them exactly as the engine's own
   * `/context` renderer does. A consumer may therefore treat every category here
   * as space the session is actually spending.
   */
  categories: ContextBreakdownCategory[]
  /**
   * `ContextData.totalTokens`. NOTE the basis: this is the API's fresh-input
   * count when one is available, and only falls back to the sum of the categories
   * otherwise (`analyzeContext.ts:1199-1204`). It is therefore NOT guaranteed to
   * equal `Σ categories[].tokens`, and `contextWindow - usedTokens` is NOT the
   * free space — read `freeTokens` for that.
   */
  usedTokens: number
  /**
   * The engine's own `Free space` category (`analyzeContext.ts:1181`), which
   * nets off both occupancy and the reserved compact buffer. Null when the
   * analysis produced no such category.
   */
  freeTokens: number | null
  /** `ContextData.maxTokens` — the engine-resolved window for `model`. */
  contextWindow: number
  /** The model the analysis ran against, so a stale snapshot is detectable. */
  model: string
}

export type ContextBreakdownSnapshotFrame = {
  kind: 'context-breakdown.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  breakdown: ContextBreakdownSnapshot
}

/* ------------------------------------------------------------------------- *
 * Tasks read-seam (P4-9) — read-only background-task snapshot
 * ------------------------------------------------------------------------- *
 *
 * Mirrors `getAllTasks()` (`src/tasks.ts:22`) / `AppState.tasks`
 * (`src/state/AppStateStore.ts:164`) — the SAME live task records
 * `BackgroundTasksDialog.tsx` renders (`/tasks` command,
 * `src/commands/tasks/tasks.tsx`). Read-only: kill/stop/inspect verbs are
 * deferred (no new inbound vocabulary here) — see `tasksDomain.ts` header.
 */

export type TaskType =
  | 'local_bash'
  | 'code_mode'
  | 'local_agent'
  | 'remote_agent'
  | 'in_process_teammate'
  | 'local_workflow'
  | 'monitor_mcp'
  | 'dream'

export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'killed'

export type TaskSnapshotItem = {
  id: string
  type: TaskType
  status: TaskStatus
  /** Per-type display text — command/description/title (`toListItem`, `BackgroundTasksDialog.tsx:496-555`). */
  label: string
  startTime: number
  endTime?: number
  totalPausedMs?: number
  /** Live Code Mode task state, independent of its eventual outcome. */
  codeModePhase?: 'queued' | 'executing' | 'waiting_for_tool' | 'publishing' | 'settled' | 'unknown'
  waitingForTool?: string
  /** local_bash only — 'monitor' renders description + a distinct pill (`guards.ts` `BashTaskKind`). */
  kind?: 'bash' | 'monitor'
  /** local_bash/local_agent — backgrounded vs foreground-running. */
  isBackgrounded?: boolean
  /** local_agent — handoff gate; 'blocked' is the real "needs input" state (not a fixture field). */
  handoffStatus?: 'done' | 'blocked'
  /** local_agent — last resume timestamp after a terminal-state resume. */
  resumedAt?: number
  /** in_process_teammate — plan-mode approval gate. */
  awaitingPlanApproval?: boolean
  /** in_process_teammate — user-requested shutdown in flight. */
  shutdownRequested?: boolean
  /** in_process_teammate — idle between turns while UI-retained. */
  isIdle?: boolean
  /** remote_agent — ultraplan flow flag + phase (`UltraplanPhase`, excludes 'running'). */
  isUltraplan?: boolean
  ultraplanPhase?: 'needs_input' | 'plan_ready'
  /** local_agent (agentName) / in_process_teammate (identity.agentName) — display handle. */
  agentName?: string
  /** local_agent only — subagent type for the P4-2 AgentIdentity type badge. */
  agentType?: string
}

/**
 * P4-31 — source-backed identity for a subagent transcript branch.
 *
 * Read-only display metadata projected from the SAME `local_agent` task state
 * the engine owns (`src/tasks/LocalAgentTask/LocalAgentTask.tsx:149-187`); no
 * renderer-authored identity and no filesystem path crosses the boundary.
 *
 * `toolUseId` is the join key, and BOTH sides of it are engine-minted, so the
 * join needs no new seam:
 *
 *  - On the message side, the spawning tool-use id is carried as
 *    `parentToolUseID` (`src/services/tools/toolExecution.ts:556`) and emitted
 *    onto every nested SDK message as `parent_tool_use_id`
 *    (`src/utils/queryHelpers.ts:135` assistant, `:145` user, `:194`
 *    tool_progress).
 *  - On the task side, it is the `toolUseId` passed to `createTaskStateBase`
 *    (`src/Task.ts:108-119`).
 *
 * `spawnedAt` is that same task record's `startTime` (`src/Task.ts:119`).
 */
export type TaskSubagentMetadata = {
  toolUseId: string
  agentId: string
  agentName: string | null
  agentType: string
  isSidechain: true
  spawnedAt: number
  /**
   * Whether this worker already runs in the background, so a card can tell a
   * backgroundable worker from one there is nothing left to do to.
   *
   * It has to ride HERE rather than on `TaskSnapshotItem`: `items` is display-
   * filtered by `isVisibleBackgroundTask` (`tasksDomain.ts`), which excludes a
   * FOREGROUND `local_agent` by construction — precisely the worker
   * `task.background.one` targets. This list is the one that carries them
   * ("Includes foregrounded workers too", `TasksSnapshot.subagents`).
   */
  isBackgrounded: boolean
}

export type TasksSnapshot = {
  /** Foreground-independent Bash lifecycle for Focused; items keeps its task-list filter. */
  focusedBashJobs?: FocusedBashJob[]
  items: TaskSnapshotItem[]
  /** Includes foregrounded workers too; `items` remains display-filtered. */
  subagents?: TaskSubagentMetadata[]
  /** Task id currently foregrounded (viewed in the main pane); already excluded from `items`. */
  foregroundedTaskId?: string
  /** The engine currently owns a foreground Bash or local-agent task that Ctrl+B could background. */
  hasForegroundTask?: boolean
  /** Engine-owned runnable work, including permission-aware foreground tasks. See native-client-integrations map. */
  hasOperationalWork?: boolean
}

export type TasksSnapshotFrame = {
  kind: 'tasks.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  tasks: TasksSnapshot
}

/* ------------------------------------------------------------------------- *
 * Live worker read-seam
 * ------------------------------------------------------------------------- *
 *
 * This is a read-only projection of the current session's live `local_agent`
 * task records. It is outbound-only: worker lifecycle controls continue to use
 * the generic task-control verbs, and no mode toggle or persisted worker ledger
 * crosses the desktop boundary.
 */

export type LiveWorkerItem = {
  /** Stable worker id from the live task record. */
  agentId: string
  /** Display handle from the live task; null when unnamed. */
  handle: string | null
  /** Role / subagent type from the live task; null when unknown. */
  role: string | null
  /** Lifecycle status. A live task `pending` folds to `running` (in-flight). */
  status: 'running' | 'completed' | 'failed' | 'killed'
  /** Delegated task text; null when absent. */
  description: string | null
  /** Live handoff gate. */
  handoffStatus?: 'done' | 'blocked'
  /** Live block reason, only present when the handoff is blocked. */
  blockReason?: string
  /** Live verification verdict, when the worker is a verifier. */
  verdict?: 'PASS' | 'FAIL' | 'PARTIAL'
  /** Whether the live worker runs in the background. */
  isBackgrounded?: boolean
  /**
   * Bounded text-only content from the live task result. The sidecar omits this
   * field when the result is unavailable or fails its secret scan.
   */
  resultSummary?: string
}

export type LiveWorkersSnapshot = {
  workers: LiveWorkerItem[]
}

export type WorkersSnapshotFrame = {
  kind: 'workers.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  workers: LiveWorkersSnapshot
}

/* ------------------------------------------------------------------------- *
 * Codex lease read-seam (P4-32b, L1, 2026-07-30 ruling)
 * ------------------------------------------------------------------------- *
 *
 * "Which Codex account is each agent in this swarm leasing right now?" is real
 * engine state, owned by the lease manager
 * (`src/services/api/codexAccountLeaseManager.ts`). It is SESSION-scoped, which
 * is why it belongs beside the worker roster and not on the global Accounts page
 * (§7 L2 rejected).
 *
 * OUTBOUND ONLY. There is no lease write verb, no new inbound frame kind and no
 * new preload channel: assignment, failover and release stay engine-side
 * (`registerCodexLease`/`failoverCodexLease`/`releaseCodexLease`), and the
 * renderer only ever reads this projection.
 *
 * Redaction: the projection carries account IDENTIFIERS and the pool's redacted
 * alias, never credential material — the same policy `AccountStatus.id` /
 * `AccountStatus.alias` already established (`accountId` is an OpenAI account
 * UUID that `secretGuard` does not block; `accessToken`/`refreshToken`/
 * `vaultFilePath` never appear in this shape by construction). Engine-authored
 * reason text is length-capped at the sidecar.
 *
 * JOIN KEY (verified in source, not inferred): `LeaseOwnerRow.ownerId` is the
 * subagent's `agentId` for worker leases (`src/tools/AgentTool/AgentTool.tsx:1226`
 * async, `:1354` sync) and the literal `'main-thread'` for the main lease
 * (`src/query.ts:325`). A `local_agent` task's id IS that same agentId
 * (`createTaskStateBase(agentId, 'local_agent', …)`,
 * `src/tasks/LocalAgentTask/LocalAgentTask.tsx:618`), and the roster carries it as
 * `LiveWorkerItem.agentId` (`app/sidecar/workersDomain.ts`). So
 * `ownerId === LiveWorkerItem.agentId` needs no new field on either side.
 *
 * CUT (§10): the prototype's failover/rotation EVENT strip. The engine exposes
 * current lease/failover state (`failoverCount` + `lastFailureReason`), not an
 * event history, and no mock stands in for one.
 */

/** Lease lifecycle, mirrored from the engine's `CodexLeaseState` (`codexAccountLeaseManager.ts:22`). */
export type LeaseState = 'active' | 'released' | 'failed'

/** Subagent account strategy, mirrored from `CodexLeaseStrategy` (`codexAccountLeaseManager.ts:20`). */
export type LeaseStrategy = 'spread' | 'follow-main'

/**
 * WHY a lease sits where it does, mirrored from the engine's
 * `CodexLeaseSelectionKind`. Additive when introduced: the renderer previously had
 * to recover this by prefix-matching `selectionReason`, which is a log string that
 * interpolates account ids and is free to be reworded on either side of the seam.
 */
export type LeaseSelectionKind = 'initial' | 'failover' | 'repaired' | 'manual'

/**
 * Engine kinds the sidecar refuses to project as owner rows. `synthetic` is
 * `synthesizeMainLease` reporting the pool's ACTIVE account when the main thread
 * holds no Codex lease at all: nothing leased it, and its timestamps are minted
 * per snapshot, so a row built from it would assert both an account the main
 * thread is not using and a held duration that measures nothing.
 */
export const NON_LEASE_SELECTION_KINDS = ['synthetic'] as const

/**
 * The account a lease moved OFF, resolved to its display alias at the sidecar.
 * Cannot be derived renderer-side: `LeaseSnapshot.accounts` lists only accounts
 * currently HOLDING a lease, and the account an agent left has by definition lost
 * its own. Same disclosure policy as the row's `accountId`/`accountAlias`: an
 * identifier plus the pool's redacted alias, never an email, never a token.
 */
export type LeaseMovedFrom = {
  accountId: string
  accountAlias: string | null
}

/** One owner→account lease row, projected from the engine's `CodexLease` (`codexAccountLeaseManager.ts:24-37`). */
export type LeaseOwnerRow = {
  leaseId: string
  /** `'main-thread'` for the main lease, else the subagent `agentId` (joins `LiveWorkerItem.agentId`). */
  ownerId: string
  ownerType: 'main' | 'subagent'
  /** Engine-authored label: `'Main thread'` or the delegated task description. */
  ownerLabel: string
  /** Account UUID — an identifier, NOT a secret (same policy as `AccountStatus.id`). */
  accountId: string
  /** The pool's redacted alias for that account, or null. Never an email, never a token. */
  accountAlias: string | null
  strategy: LeaseStrategy
  state: LeaseState
  /** Epoch ms; held-duration is derived at READ time in the renderer, never stored. */
  createdAt: number
  updatedAt: number
  failoverCount: number
  /** Engine `selectionKind` — branch on THIS, never on the reason text. */
  selectionKind: LeaseSelectionKind
  /** Present when `selectionKind` describes a move and the source account is still known. */
  movedFrom?: LeaseMovedFrom
  /** Engine `selectionReason`, length-capped at the sidecar. Display/diagnostic text only. */
  selectionReason: string
  /** Engine `lastFailureReason` when a failover happened, length-capped at the sidecar. */
  lastFailureReason?: string
}

/**
 * Per-account rollup — the non-exclusivity proof (many agents may share one
 * account). Projected from `getCodexLeaseSnapshot().accounts`
 * (`codexAccountLeaseManager.ts:175-184`), which the ENGINE derives over its own
 * live lease map; the renderer never re-derives it.
 */
export type LeaseAccountRow = {
  accountId: string
  accountAlias: string | null
  leaseCount: number
  /** `ownerLabel`s holding a lease on this account. */
  holders: string[]
}

export type LeaseSnapshot = {
  /** This session's subagent strategy (`getCodexLeaseSnapshot().strategy`). */
  strategy: LeaseStrategy
  /** Main lease first, then the live worker leases. Empty when nothing holds one. */
  owners: LeaseOwnerRow[]
  /** Accounts currently carrying at least one lease. */
  accounts: LeaseAccountRow[]
}

/**
 * Outbound frame. Emitted on attach beside the other read-seam snapshots and
 * re-broadcast on the same app-state store change as the worker roster (a worker
 * spawn/finish is exactly when leases move).
 * Read-only: there is no lease verb.
 */
export type LeaseSnapshotFrame = {
  kind: 'lease.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  leases: LeaseSnapshot
}

/* ------------------------------------------------------------------------- *
 * P4-8b — task/worker lifecycle verbs
 * ------------------------------------------------------------------------- *
 *
 * P4-8's worker roster/detail/focus surfaces landed READ-ONLY; the
 * `WorkerDetail` Stop button, the PARITY-LEDGER §20 row
 * "`WorkerDetail` Stop button", and the TasksPage
 * `K → stop` deferral in PARITY-LEDGER §21) was DEFERRED as "needs an inbound
 * write verb". This is that verb. Like the P4-5 account verbs, the P4-8b
 * P4-15 workspace-trust accept, the P4-19 settings write, and the P4-24c
 * run-controls, it is app-owned inbound vocabulary the engine's shared
 * `appClientMessageSchema` does NOT carry — validated by a sidecar-LOCAL
 * Zod schema at the trust boundary and dispatched to the engine's OWN task-abort
 * machinery `stopTask` (`src/tasks/stopTask.ts:58` — the SAME function
 * `TaskStopTool` and the SDK `stop_task` control use). `stopTask` looks the task
 * up by id in THIS session's `AppState.tasks`, validates it is running, and calls
 * the per-type `Task.kill` (a `local_agent` worker → `killAsyncAgent`,
 * `LocalAgentTask.tsx:368` — aborts the worker + releases its Codex lease). A
 * `local_agent` worker is the primary case; the verb is generic over the task
 * types the `/tasks` surface shows, mirroring the real `stopTask`/`TaskStopTool`.
 *
 *  - The renderer authors ONLY the target `taskId` (the `TaskSnapshotItem.id`
 *    already on the wire, `tasksDomain.ts:71`); the sidecar re-resolves it against
 *    the LIVE store and stops only what exists there (T6-analog). An unknown /
 *    already-terminal task fails closed with `ok:false` — no side effect, no
 *    crash. No path, no engine object, no token crosses either way.
 *  - T5a-analog — the verb carries a `requestId` echoed on `task-control.result`.
 *  - T7 — the existing inbound size/rate caps apply unchanged.
 *  - No new snapshot frame: `stopTask`'s store mutation drives the existing
 *    `tasks.snapshot` / `workers.snapshot` re-broadcasts (the store-subscription
 *    path, the SAME live path any engine-side kill takes — not a synthetic frame).
 *
 * `task.background` is the terminal Ctrl+B operation. It carries no task id:
 * the sidecar re-reads the live store and calls the engine's own `backgroundAll`,
 * so a compromised renderer cannot choose a hidden task or author task state.
 * This follows `decisions/SECURITY-MINIMUM.md` §2's app-owned inbound posture:
 * strict sidecar-local validation and the existing T7 frame/rate limits.
 *
 * `task.dismiss` (2026-08-09) is the TERMINAL half of the same family, and it
 * exists because a finished worker does not always leave on its own. The engine
 * stamps NO `evictAfter` when a worker's report carries a `status: blocked`
 * handoff line (`src/tasks/LocalAgentTask/LocalAgentTask.tsx:540,548`), so the
 * shared eviction guard `(evictAfter ?? Infinity) > Date.now()`
 * (`src/utils/task/framework.ts:134,240`) refuses forever and the desktop's
 * deadline owner skips it by design (`app/sidecar/panelTaskReaper.ts`
 * `earliestDeadline`). Keeping the row is INTENDED engine semantics — blocked
 * means unresolved — but the terminal REPL pairs it with an escape hatch the
 * desktop lacked: the `x` key runs `stopOrDismissAgent`
 * (`src/state/teammateViewHelpers.ts:116`, wired at
 * `src/components/PromptInput/PromptInput.tsx:1872`), which sets `evictAfter: 0`.
 * This verb is that same escape hatch, reached from the worker detail's controls
 * (`WorkerDetail` adapt; PARITY-LEDGER §20 sits the
 * Stop control there already). The full diagnosis is the CC-32 row in
 * `docs/migration/STATUS.md`.
 *
 *  - Same trust shape as `task.stop`: the renderer authors ONLY the target
 *    `taskId`, the sidecar re-resolves it against the LIVE store, and a target
 *    that is unknown / still running / not a panel worker fails closed with
 *    `ok:false` and no side effect (T6-analog). T5a-analog `requestId`; T7 caps
 *    unchanged.
 *  - It calls the engine's OWN `stopOrDismissAgent` + `evictTerminalTask`
 *    (`framework.ts:120`), never a store delete in `app/` code, so the engine
 *    keeps every eviction guard (terminal status, `notified`, no pending
 *    notification). A worker whose completion notification is still in flight is
 *    marked and then evicted by the panel reaper on its next beat.
 */
export const TASK_CONTROL_VERB_TYPES = [
  'task.stop',
  'task.dismiss',
  'task.background',
  'task.background.one',
] as const

export type TaskControlVerbType = (typeof TASK_CONTROL_VERB_TYPES)[number]

/** Stop/kill a running task in the addressed session (primary case: a worker). */
export type TaskStopMessage = {
  type: 'task.stop'
  requestId: string
  /** The target `AppState.tasks` key (a `TaskSnapshotItem.id` from the wire). */
  taskId: string
}

/**
 * Dismiss a FINISHED worker row that the engine's own grace deadline will never
 * retire (the blocked-handoff shape above). Terminal-only by design: a running
 * worker is `task.stop`'s target, not this one.
 */
export type TaskDismissMessage = {
  type: 'task.dismiss'
  requestId: string
  /** The target `AppState.tasks` key (a live `local_agent` worker's id). */
  taskId: string
}

/** Background every foreground Bash or local-agent task in this session, matching terminal Ctrl+B. */
export type TaskBackgroundMessage = {
  type: 'task.background'
  requestId: string
}

/**
 * Background ONE foreground subagent — the per-worker counterpart of the
 * session-wide `task.background` above, and the verb the transcript's agent card
 * carries.
 *
 * It names a `toolUseId`, NOT a task id, and that is the whole point of the
 * shape. The renderer holds a worker's `toolUseId` legitimately: it is on the
 * `tool_use` row the card is drawn from, and `TasksSnapshot.subagents` already
 * joins on that key (`messageMetadata.ts` `selectMessageMetadata`). A FOREGROUND
 * worker's `AppState.tasks` key, by contrast, is NOT on the wire at all —
 * `items` filters it out — so a task-id verb would have required widening the
 * read seam to hand the renderer an id it has no other reason to hold.
 *
 * Same trust shape as `task.stop` (T6-analog): the id is a CLAIM. The sidecar
 * re-resolves it against the live store and acts only on a `local_agent` that is
 * running and not already backgrounded; anything else fails closed with
 * `ok:false`, no side effect. T5a-analog `requestId`; T7 caps unchanged. The
 * write itself is the engine's own `backgroundAgentTask`
 * (`src/tasks/LocalAgentTask/LocalAgentTask.tsx:762`), never a store mutation in
 * `app/` code, so the live agent-iterator handoff added on 2026-09-01 keeps
 * working; the store mutation drives the existing snapshot re-broadcasts.
 */
export type TaskBackgroundOneMessage = {
  type: 'task.background.one'
  requestId: string
  /** The target worker's `tool_use` id, as carried by its transcript row. */
  toolUseId: string
}

export type TaskControlVerbMessage =
  | TaskStopMessage
  | TaskDismissMessage
  | TaskBackgroundMessage
  | TaskBackgroundOneMessage

/**
 * P4-8b outbound result echoing the verb's `requestId` (T5a-analog). The updated
 * `tasks.snapshot` / `workers.snapshot` follow from the store subscription, not
 * from here. `ok:false` when the task was gone or already terminal (fail-closed).
 */
export type TaskControlResultFrame = {
  kind: 'task-control.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  verb: TaskControlVerbType
  ok: boolean
  /** Redacted, human-readable outcome; NEVER carries token material. */
  message: string
}

/* ------------------------------------------------------------------------- *
 * P4-24c — composer run-controls WRITE verbs (Model / Reasoning / Fast)
 * ------------------------------------------------------------------------- *
 *
 * The composer's Model / Reasoning-effort / Fast faces (P4-24, read-only) become
 * interactive. Like the P4-5 account verbs, the P4-15 workspace-trust accept,
 * and the P4-19 settings write, these are app-owned inbound vocabulary the
 * engine's shared `appClientMessageSchema` does NOT carry — each is validated by
 * a sidecar-LOCAL Zod schema at the trust boundary and
 * dispatched to the engine's OWN per-session setters (`decisions/
 * COMPOSER-RUN-CONTROLS.md`), a LIVE per-session change with NO respawn:
 *
 *  - `model.set` → the `/model` write's session-scoped effect: `setSessionProvider`
 *    + `setMainLoopModelOverride` (`src/bootstrap/state.ts`) so `getMainLoopModel()`
 *    — the SAME resolver QueryEngine reads per turn (`QueryEngine.ts:283`) — returns
 *    the new model on the NEXT turn, plus the app-state store's `mainLoopModel` for
 *    display. N-process (LOCKED) scopes the global override to THIS session.
 *  - `effort.set` → the `/effort` write (`executeEffort`): persists the level via the
 *    engine's own `setEffortValue`/`toPersistableEffort` and updates `AppState.effortValue`,
 *    which QueryEngine reads per request (`query.ts:744`).
 *  - `fast.set` → the `/fast` toggle (`applyFastMode`): the engine's own fast-mode
 *    switch, gated on `isFastModeSupportedByModel`/`isFastModeAvailable`.
 *
 * Security posture (all preserved): the renderer authors ONLY a value/selection —
 * a model id from the sidecar-minted option list, an effort level string, or a
 * boolean — NEVER an engine object, a path (HC1), or a token. Every field is
 * re-validated at the sidecar (structural Zod + closed `checkStrictKeys`) and the
 * setter runs engine-side. T5a-analog — each verb carries a `requestId` echoed on
 * `run-control.result`. T7 — the existing inbound size/rate caps apply unchanged.
 */
export const RUN_CONTROL_VERB_TYPES = [
  'model.set',
  'effort.set',
  'persistent.set',
  'fast.set',
] as const

export type RunControlVerbType = (typeof RUN_CONTROL_VERB_TYPES)[number]

/** Set this session's main-loop model (a value from `RunControlsSnapshot.model.options`). */
export type RunControlModelSetMessage = {
  type: 'model.set'
  requestId: string
  /** null restores the current provider's default model. */
  model: string | null
}

/** Set this session's reasoning-effort tier (a level string, or `auto`/`unset` to clear). */
export type RunControlEffortSetMessage = {
  type: 'effort.set'
  requestId: string
  effort: string
}

/** Toggle this session's fast mode on/off (engine-gated on model + availability). */
export type RunControlFastSetMessage = {
  type: 'fast.set'
  requestId: string
  active: boolean
}

export type RunControlVerbMessage =
  | RunControlModelSetMessage
  | RunControlEffortSetMessage
  | { type: 'persistent.set'; requestId: string; active: boolean }
  | RunControlFastSetMessage

/**
 * P4-24c outbound result echoing the verb's `requestId`, followed by an updated
 * `run-controls.snapshot` when the change landed (T5a-analog).
 */
export type RunControlResultFrame = {
  kind: 'run-control.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  verb: RunControlVerbType
  ok: boolean
  /** Redacted, human-readable outcome; NEVER carries token material. */
  message: string
}

/**
 * P4-24c — the composer run-controls read model: the live current model/effort/fast
 * PLUS the real selectable options + availability the pickers need, built at the
 * sidecar from the engine's OWN `getModelOptions()`/`getSupportedEffortLevels()`/
 * fast-mode helpers (never a renderer-invented list). Emitted on attach and
 * re-broadcast whenever the relevant app-state fields change (a `*.set` verb, or
 * any engine path that moves the model/effort/fast) — so the faces reflect LIVE in
 * the same session with no respawn. secretGuard-clean by construction (model ids /
 * effort levels / booleans only, never a token).
 */
export type RunControlProvider =
  | 'anthropic'
  | 'openai'
  | 'bedrock'
  | 'vertex'
  | 'foundry'

export type RunControlModelOption = {
  /** The value a `model.set` verb sends; null is provider-local Default. */
  value: string | null
  /** Friendly label from the engine's own `getModelOptions()` (e.g. "GPT-5.6 Sol", "Opus"). */
  label: string
  /** Resolved request route if this option is selected in the current session. */
  provider: RunControlProvider
  /**
   * The effort levels THIS option would offer, resolved at the sidecar by the
   * engine's own `modelSupportsEffort` / `getSupportedEffortLevels` over the
   * model the option's value resolves to (`parseUserSpecifiedModel`, the same
   * resolver `getMainLoopModel` uses). Empty when the model takes no effort
   * knob at all.
   *
   * Additive alongside `RunControlsSnapshot.effort.options`, which answers only
   * for the CURRENT model and therefore cannot say what a row a user has not
   * picked yet would offer. The composer's model card needs that BEFORE the
   * pick: the ladder's length is a property of the model and some models have no
   * ladder at all, a switch silently drops a level the new model cannot take
   * (`reconcileEffortForModel`), and the card's second face has to know whether
   * the row it just applied has one at all.
   */
  effortOptions: string[]
}

export type RunControlsSnapshot = {
  persistent?: { active: boolean; unavailableReason?: string }
  /** Effective session mode, not an enrollment or a writable preference. */
  codeMode?: 'unknown' | 'unavailable' | 'on' | 'off' | 'save-failed'
  /**
   * Estimated expiry at snapshot time. null/absent means no usable observation.
   * The renderer uses cacheExpiresAt to keep the display current while idle.
   * See COMPOSER-RUN-CONTROLS.md, "Cache-expired indicator".
   */
  cacheExpired?: boolean | null
  /** Estimated deadline from engine-observed API activity, not a guarantee. */
  cacheExpiresAt?: number | null
  model: {
    /**
     * The RESOLVED model this session runs (`getMainLoopModel()`); null if
     * resolution failed. This is a model ID, not a display string: the live
     * context gauge looks it up in a `result` frame's `modelUsage` map
     * (`contextUsage.ts`), so it must stay spelled the way the engine spells
     * it. {@link currentLabel} is what the composer face shows.
     */
    current: string | null
    /**
     * The display NAME for `current`, from the engine's OWN
     * `getMarketingNameForModel` (`src/utils/model/model.ts:726`) — the same
     * source the picker's `options[].label` derives from, so the face and the
     * row a user just clicked read alike.
     *
     * Resolved HERE rather than looked up in `options` by the renderer, because
     * a face built from `selected` cannot answer the two cases that matter
     * most: the provider-default row (whose label is "Default (recommended)",
     * not the model that actually runs) and a model set from settings or the
     * environment (which never reaches `selected` at all — that reads only
     * `getMainLoopModelOverride()`). Both would print something other than what
     * the session runs.
     *
     * null when the engine has no marketing name for it (a custom model, a
     * Foundry deployment id); the face then falls back to `current`.
     */
    currentLabel: string | null
    /**
     * The effective context window `current` runs with, resolved at the sidecar
     * by the engine's `getEffectiveContextWindowSize`
     * (`src/services/compact/autoCompact.ts:40`). It accounts for the reserved
     * summary allowance and optional compact-window cap that raw result metadata
     * cannot express.
     *
     * It is the gauge's preferred denominator; raw result metadata remains only
     * a fallback for historical traffic with no live snapshot. Without it every
     * model divided by the renderer's 200k default before a first turn.
     *
     * Re-resolved on each snapshot, so it follows a model change live. null
     * when resolution failed; the renderer keeps its default window then.
     */
    contextWindow: number | null
    /**
     * The user-specified setting (`getMainLoopModelOverride()`) for option
     * highlighting; null = provider default. Already aligned to the matching
     * `options[].value` by the sidecar when the setting and the offered option
     * are two spellings of the same model (canonical id vs family alias), so
     * the renderer can highlight by plain string equality.
     */
    selected: string | null
    /** The authoritative provider route for the current session. */
    provider: RunControlProvider
    /** True once the first turn is accepted; provider-family changes are then unsafe. */
    providerSwitchLocked: boolean
    /** Real selectable models (`getModelOptions()`), including provider-local Default. */
    options: RunControlModelOption[]
  }
  effort: {
    /** The effort tier actually applied after env/session/default precedence, or null when omitted. */
    current: string | null
    /** The raw session selection (`AppState.effortValue`), or null when Auto is selected. */
    selected: string | null
    /** Whether the current model accepts a reasoning-effort knob (`modelSupportsEffort`). */
    supported: boolean
    /** The valid effort levels for the current model (`getSupportedEffortLevels`); empty when unsupported. */
    options: string[]
  }
  fast: {
    /** `AppState.fastMode`. */
    active: boolean
    /** `isFastModeSupportedByModel(currentModel)` — gates whether the ⚡ toggle is offered. */
    supportedByModel: boolean
    /** `isFastModeAvailable()` — the org/provider/runtime gate. */
    available: boolean
    /** `getFastModeUnavailableReason()` display string, or null when available. */
    unavailableReason: string | null
  }
  /** Engine-resolved capacity facts for the context usage panel. */
  autoCompact: {
    /**
     * `isAutoCompactEnabled()` including environment and user settings.
     */
    enabled: boolean
    /**
     * The engine's `threshold` (`autoCompact.ts:257-259`): the auto-compact
     * threshold when auto-compact is on, else the effective context window. The
     * basis for the panel's remaining capacity. null when resolution failed.
     */
    threshold: number | null
    /**
     * Legacy warning threshold, retained for wire compatibility. The separate
     * context-low glyph was removed; the context ring carries pressure tone.
     */
    warningThreshold: number | null
  }
}

/**
 * P4-24c outbound frame. Emitted on attach (after the other snapshots, before
 * history replay) and re-broadcast on any change to the session's model/effort/fast.
 */
export type RunControlsSnapshotFrame = {
  kind: 'run-controls.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  runControls: RunControlsSnapshot
}

/* ------------------------------------------------------------------------- *
 * Session-action WRITE verbs
 * ------------------------------------------------------------------------- *
 *
 * Session-scoped mutations share one result family. Like the P4-5
 * account verbs, the P4-15 workspace-trust accept, the P4-19 settings write, and
 * the P4-24c run-controls, these are app-owned inbound vocabulary the engine's
 * shared `appClientMessageSchema` does NOT carry — each is validated by a
 * sidecar-LOCAL Zod schema at the trust boundary + the closed
 * `checkStrictKeys` allowlist, then dispatched to the engine's OWN machinery for
 * THIS session (the sidecar is one process per session, N-process LOCKED):
 *
 *  - `session.rename` → `saveCustomTitle` (`src/utils/sessionStorage.ts:3009`),
 *    the SAME custom-title write the `/rename` command (`src/commands/rename/`)
 *    and VS Code use; a `custom-title` JSONL entry that readers prefer over an
 *    AI title (user rename always wins). On success the sidecar ALSO reuses the
 *    existing `session-title` outbound frame (→ `host.setTitle` → registry) so the
 *    sidebar/tab relabel live — no new registry seam.
 *  - `session.export` → the engine's OWN renderer `renderMessagesToPlainText`
 *    (`src/utils/exportRenderer.tsx:91`, TEXT-only — the engine has no md/json
 *    render path, so those variants are §0-deferred, not hand-rolled). The
 *    transcript is re-read from disk via `loadConversationForResume`
 *    (`src/utils/conversationRecovery.ts:469`, the SAME loader the sidecar's
 *    resume uses) → `Message[]`, rendered with the session's REAL `tools`
 *    (`getTools`, not `[]` — the P1-3 defect). The rendered text rides BACK on the
 *    result frame (`exportText`) and the renderer shows it in the Export dialog
 *    (P4-30) with Copy and Download actions. **Two sinks as of P4-35** (operator
 *    ruling 2026-07-30, `decisions/FILE-SINK.md`): the clipboard, and a file via
 *    the `saveTextToFile` control-plane channel — main's own `showSaveDialog` plus
 *    the write, behind an HC3 fixed sender, with main sanitizing the renderer's
 *    name SUGGESTION to a basename because HC1 forbids a renderer-authored path.
 *    Nothing about that changes THIS frame: the export result is unchanged, and the
 *    file sink is a main-owned capability that adds no wire vocabulary.
 *  - `session.editFromMessage` / `session.branchFromMessage` → the live
 *    controller's engine-backed rewind/fork operations, with the target resolved
 *    again from raw eligible user messages.
 *    Branch results carry trusted engine identity/title so main can seed the
 *    existing open-history resolver without adding a host or preload API.
 *
 * Security posture (all preserved): the renderer authors ONLY intent — a session
 * id + (rename) a title string. It NEVER authors an engine object, a path (HC1),
 * a permission rule (T6/T6b), or a token. Every field is re-validated at the
 * sidecar (structural Zod + closed `checkStrictKeys`) and the op runs engine-side.
 * T5a-analog — each verb carries a renderer-minted `requestId` echoed on
 * `session-action.result`. T7 — the existing inbound size/rate caps apply
 * unchanged; the outbound `exportText` rides the trusted-engine outbound path
 * (`secretGuard` scans it; `MAX_OUTBOUND_FRAME_BYTES` bounds it — an over-cap
 * transcript fails closed with an honest `ok:false`, never a silent drop).
 */
/*
 * P4-29 adds a FOURTH verb to the same closed set:
 *
 *  - `session.tag` → the engine's OWN `saveTag` (`src/utils/sessionStorage.ts:3257`),
 *    the SAME per-session tag write the `/tag` command uses
 *    (`src/commands/tag/tag.tsx:118` to set, `:141` with an empty string to
 *    remove). It appends a `{type:'tag'}` JSONL entry to THIS session's
 *    transcript, which is exactly where the sessions catalog reads `tag` back
 *    from — so the Sessions-page tag is a real engine write, not a renderer
 *    store. Correcting the record in `sessionActions.ts:33-37`, which called tag
 *    a §0 CUT "with NO local engine backing": archive/delete have none, tag
 *    always did; it was a missing SIDECAR verb (PARITY-LEDGER §16 `:1209`).
 *    The catalog is refreshed on a fixed cadence
 *    (`SESSIONS_CATALOG_REFRESH_INTERVAL_MS`), so the row's own `tag` field
 *    lags the write; the renderer echoes the CONFIRMED result at read time
 *    (`sessionsPageState.ts` `selectRowTag`) rather than mutating a stored row.
 */
export const SESSION_ACTION_VERB_TYPES = [
  'session.rename',
  'session.export',
  'session.branch',
  'session.editFromMessage',
  'session.branchFromMessage',
  'session.tag',
] as const

export type SessionActionVerbType = (typeof SESSION_ACTION_VERB_TYPES)[number]

/** Rename this session (write a user `custom-title`; relabel sidebar/tab live). */
export type SessionRenameMessage = {
  type: 'session.rename'
  requestId: string
  title: string
}

/** Export this session's transcript to plain text (rendered engine-side). */
export type SessionExportMessage = {
  type: 'session.export'
  requestId: string
}

/** Fork the current active conversation at HEAD. Retained as existing vocabulary. */
export type SessionBranchMessage = {
  type: 'session.branch'
  requestId: string
}

/** Rewind this conversation to immediately before one engine-resolved user message. */
export type SessionEditFromMessageMessage = {
  type: 'session.editFromMessage'
  requestId: string
  userMessageId: string
}

/** Fork this conversation immediately before one engine-resolved user message. */
export type SessionBranchFromMessageMessage = {
  type: 'session.branchFromMessage'
  requestId: string
  userMessageId: string
}

/**
 * P4-29 — set or clear THIS session's tag (`saveTag`). `tag` is the renderer's
 * ONLY authored field: a trimmed tag name, or the empty string to REMOVE, which
 * is the engine's own removal call (`src/commands/tag/tag.tsx:141`).
 */
export type SessionTagMessage = {
  type: 'session.tag'
  requestId: string
  tag: string
}

export type SessionActionVerbMessage =
  | SessionRenameMessage
  | SessionExportMessage
  | SessionBranchMessage
  | SessionEditFromMessageMessage
  | SessionBranchFromMessageMessage
  | SessionTagMessage

/**
 * P4-6b outbound result echoing the verb's `requestId` (T5a-analog). ONE frame
 * for all verbs, discriminated by `verb` (mirrors `run-control.result`):
 *  - `exportText` present iff `verb === 'export' && ok` — the engine-rendered
 *    plain-text transcript (trusted-engine outbound; secretGuard-scanned).
 *  - `branchEngineSessionId` present iff
 *    `verb === 'branchFromMessage' && ok` — the new fork's engine session id
 *    (and title) for the existing open-history path.
 * `message` is a redacted, human-readable outcome; it NEVER carries a token.
 */
export type SessionActionResultFrame = {
  kind: 'session-action.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  verb:
    | 'rename'
    | 'export'
    | 'branch'
    | 'editFromMessage'
    | 'branchFromMessage'
    | 'tag'
  ok: boolean
  message: string
  exportText?: string
  branchEngineSessionId?: string
  branchTitle?: string
  selectedPrompt?: {
    content: string | unknown[]
    imagePasteIds?: number[]
  }
}

/* ------------------------------------------------------------------------- *
 * Accounts read-seam (P4-5) — the CANONICAL domain read-seam recipe
 * ------------------------------------------------------------------------- *
 *
 * The Accounts domain surfaces the real Codex account pool (`codexAccountPool`).
 * It is the reference implementation every later W4 domain copies:
 *
 *  1. **Read-only OUTBOUND snapshot (C3 precedent).** The renderer receives a
 *     REDACTED status projection only — never a `PoolAccount` record. The pool's
 *     two secrets (`accessToken`, `refreshToken`) and its `vaultFilePath` /
 *     `idToken` NEVER appear on this shape by construction; `secretGuard` also
 *     blocks those key names on the outbound path as defence-in-depth, so the
 *     redaction is proven twice (projection omits them + guard would block them).
 *  2. **Built at the sidecar from the engine's OWN pool** (`getPoolStatus()`),
 *     not a re-read or a renderer reconstruction — the same live pool the engine
 *     request path consumes (`src/services/api/client.ts`). `getSnapshot()` is a
 *     pure, throw-free read (read-at-spawn discipline, like the settings seam).
 *  3. **Emitted on attach after the other snapshots, then re-broadcast** whenever
 *     the sidecar processes an account verb that mutated the pool (action-driven,
 *     NOT a poll). NOTE (source-wins drift from the P4-5 brief): the pool is a
 *     bare module singleton with NO reactive store/emitter
 *     (`codexAccountPool.ts` — no `subscribe`), so a live async-refresh push is
 *     not possible without the account-diagnostic sink. That sink
 *     (`accountDiagnostics.ts`, already secret-scrubbed) is the named reactive
 *     hook for P4-15 (reauth banner) + P4-17 (welcome table); wiring it is
 *     deferred to P4-15, which owns the reauth surface. The protocol is thus attach +
 *     verb-driven re-emit, matching the settings seam's spawn-time posture.
 */

/** Redacted per-account status. NO token, NO vault path — see `secretGuard`. */
export type AccountStatus = {
  email?: string | null
  /**
   * The pool's `accountId` (an OpenAI account UUID) — an identifier, NOT a
   * secret (`secretGuard` does not block it); it is the addressing key the
   * renderer echoes back on a lifecycle verb. The sidecar always re-resolves it
   * against the live pool (T6) — it is never trusted as state.
   */
  id: string
  /**
   * Immutable optimistic-concurrency metadata from the engine's credential
   * lifecycle. It is non-secret, never rendered as user text, and never an
   * authority for the sidecar.
   */
  readonly credentialGeneration: number
  alias: string | null
  status: 'healthy' | 'dead' | 'capped' | 'quarantined'
  /** `PoolAccountStatusReason` (usage_cap/auth_dead/runtime_cap/…) or null. */
  statusReason: string | null
  /** Derived from the engine's `getCodexAccountAvailability().kind`. */
  availability: 'available' | 'warned' | 'blocked'
  /** Redacted human label from `describeCodexAccountAvailability` (never a token). */
  availabilityLabel: string
  /** True for the pool's persisted active account (the `activeIndex` account). */
  isDefault: boolean
  /**
   * True when the account has a vault profile on disk — the presence flag ONLY,
   * NEVER the path (`vaultFilePath` is a `secretGuard`-blocked key). Gates the
   * rename/delete affordances (config-only accounts cannot be renamed/deleted).
   */
  hasVaultProfile: boolean
  source: 'vault' | 'config'
  /**
   * Legacy percentage field for the upstream primary position (0–100), or null
   * when unavailable. Its duration metadata controls Welcome presentation.
   */
  usagePrimary: number | null
  /**
   * Legacy percentage field for the upstream secondary position (0–100), or
   * null when unavailable. Its duration metadata controls Welcome presentation.
   */
  usageWeekly: number | null
  /**
   * Duration metadata for the upstream primary position. The welcome table
   * uses this duration to resolve the five-hour slot rather than assuming the
   * position's meaning.
   */
  usagePrimaryWindowSeconds?: number | null
  /**
   * Duration metadata for the upstream secondary position. The welcome table
   * uses this duration to resolve the weekly slot rather than assuming the
   * position's meaning.
   */
  usageSecondaryWindowSeconds?: number | null
  usageLimitReached: boolean
  /** Upstream primary-position reset, Unix SECONDS, or null. */
  usageResetAt: number | null
  /** Upstream secondary-position reset, Unix SECONDS, or null when omitted. */
  usageWeeklyResetAt?: number | null
  /** Display-only fallback from a previous successful usage read. */
  usageStale?: boolean
  lastRefreshIso: string | null
  /** Normalized block reason (no token content by construction), or null. */
  lastError: string | null
  planType: string | null
  /**
   * Sidecar-derived: may this account be switched to right now? The authoritative
   * rule (`isCodexAccountSwitchable`: availability !== 'blocked') AND not already
   * the default. The renderer renders this; it never re-derives switchability.
   */
  switchable: boolean
}

/** Redacted Anthropic subscription account. Tokens and vault paths never cross IPC. */
export type AnthropicAccountStatus = {
  organizationName?: string | null
  organizationRole?: string | null
  workspaceRole?: string | null
  rateLimitTier?: string | null
  billingType?: string | null
  hasExtraUsageEnabled?: boolean
  usageWeeklyOpus?: number | null
  usageWeeklyOpusResetAt?: number | null
  usageWeeklySonnet?: number | null
  usageWeeklySonnetResetAt?: number | null
  extraUsage?: { usedCredits: number | null; monthlyLimit: number | null; isEnabled: boolean | null }
  usageCheckedAt?: number
  usageStale?: boolean
  id: string
  alias: string | null
  email: string
  status: 'healthy' | 'dead'
  isDefault: boolean
  hasVaultProfile: boolean
  subscriptionType: string | null
  loginGeneration?: number
  credentialRevision?: number
  credentialHealth?: 'ready' | 'persistence_pending' | 'refresh_uncertain' | 'sign_in_required'
  /** Generation this chat selected, not the latest global login. */
  boundLoginGeneration?: number
  /**
   * True for a non-active account whose stored login expired more than a week
   * ago without renewal, so nothing shows it still works. Absent means false.
   */
  loginStale?: boolean
  /**
   * Five-hour and weekly used percentages (0 to 100) and their resets in Unix
   * SECONDS. Absent when no current reading exists for this account, which
   * includes every session sidecar snapshot: only the global accounts-pool
   * worker reads Claude usage.
   */
  usageFiveHour?: number | null
  usageFiveHourResetAt?: number | null
  usageWeekly?: number | null
  usageWeeklyResetAt?: number | null
}

/**
 * Redacted Codex profile that has no routable credential. This shape deliberately
 * omits vault paths, credential material, usage, plan metadata, and raw errors.
 * (`docs/migration/decisions/ACCOUNTS-OWNERSHIP.md`,
 * `docs/migration/decisions/SECURITY-MINIMUM.md`)
 */
export type SignedOutCodexProfileStatus = {
  email?: string | null
  recoveryReason?: 'duplicate_identity' | 'invalid_generation' |
    'lifecycle_unavailable' | 'generation_mismatch' |
    'lifecycle_not_credentialed' | 'profile_recovery_required'
  id: string
  alias: string | null
  state: 'signed_out' | 'recovery_required'
  credentialGeneration: number | null
  lifecycleGeneration: number | null
  credentialGenerationState: 'lifecycle_bound' | 'legacy_unbound' | null
  lifecycleState:
    | 'login_prepared'
    | 'credentialed'
    | 'signed_out'
    | 'reauth_required'
    | null
  lifecycleReadStatus: 'absent' | 'valid' | 'malformed' | 'unreadable'
}

export type SignedOutAnthropicProfileStatus = {
  id: string
  email: string
  alias: string | null
  loginGeneration: number
}

export type AccountsSnapshot = {
  anthropicSignedOutProfiles?: SignedOutAnthropicProfileStatus[]
  savedDefaultAccountId?: string | null
  effectiveDefaultAccountId?: string | null
  anthropicSavedDefaultAccountId?: string | null
  anthropicEffectiveDefaultAccountId?: string | null
  anthropicCredentialSource?: {
    kind: 'claude_subscription' | 'environment_api_key' | 'api_key_helper' | 'bedrock' | 'vertex' | 'foundry' | 'environment_token' | 'file_descriptor' | 'managed_api_key' | 'none'
    variableName?: string
  }
  /** Redacted account rows, pool order (the pool's `activeIndex` account first-class via `isDefault`). */
  accounts: AccountStatus[]
  /** Redacted vault profiles without routable credentials, kept outside pool counts. */
  signedOutProfiles: SignedOutCodexProfileStatus[]
  /** The persisted active account's id, or null when the pool is empty/uninitialized. */
  activeAccountId: string | null
  /** Healthy + not-usage-capped count (the "N of M ready" header stat). */
  readyCount: number
  /** Total pool size. */
  poolCount: number
  /** Whether the engine has completed pool initialization (`getPoolStatus().initialized`). */
  initialized: boolean
  /** Redacted Claude subscription accounts, in engine pool order. */
  anthropicAccounts: AnthropicAccountStatus[]
  /** The active Claude account UUID, or null. */
  anthropicActiveAccountId: string | null
  /** Healthy Claude account count. */
  anthropicReadyCount: number
  /** Total Claude subscription account count. */
  anthropicPoolCount: number
  /** Whether the Claude pool completed initialization. */
  anthropicInitialized: boolean
  /**
   * Whether the engine has any configured Anthropic route (subscription OAuth,
   * API key, Bedrock, Vertex, or Foundry). This contains no credential material.
   */
  anthropicRouteAvailable: boolean
  /** True only when the active first-party request credential is the Claude subscription pool. */
  anthropicSubscriptionActive?: boolean
}

/**
 * P4-5 outbound frame. Emitted on attach (after the other snapshots, before
 * history replay) and re-broadcast after a pool-mutating account verb. Read-only;
 * writes cross via the app-owned `account.*` verbs, never this frame.
 */
export type AccountsSnapshotFrame = {
  kind: 'accounts.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  accounts: AccountsSnapshot
}

export type AccountSignOutOutcome =
  | 'committed'
  | 'already_committed'
  | 'superseded'
  | 'cleanup_pending'
  | 'retryable_unknown'

export type AccountSignOutReceipt = {
  outcome: AccountSignOutOutcome
  accountId: string
  expectedCredentialGeneration: number
  observedCredentialGeneration: number | null
  lifecycleState:
    | 'login_prepared'
    | 'credentialed'
    | 'signed_out'
    | 'reauth_required'
    | null
  operationId: string
  targetWasActive: boolean
  replacementActiveAccountId: string | null
}

/** The outcome of one account verb (echoes the renderer-minted `requestId`, T5a-analog). */
export type AccountResultFrame = {
  kind: 'account.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  verb: AccountVerbType
  ok: boolean
  /** Redacted, human-readable outcome; NEVER carries token material. */
  message: string
  /**
   * `account.touchAll` only — per-account refresh outcomes for the results list.
   * `alias` is the redacted label; `result` is the touch-all status class.
   */
  touchAllResults?: Array<{
    alias: string | null
    result: 'OK' | 'LOCKED' | 'FAILED'
  }>
  /** Present only for the host-owned targeted `account.logout` route. */
  signOut?: AccountSignOutReceipt
}

/**
 * Non-secret OAuth progress from the account-control worker to the host UI.
 * The authorize URL contains the public challenge/state; the verifier and
 * captured tokens stay engine-side. Errors are redacted before publication.
 */
export type OAuthLoginProgress =
  /** Flow kicked off; browser opening, url not yet minted. */
  | { state: 'starting' }
  /** Browser handoff live; `url` is the engine-minted authorize url (paste fallback). */
  | { state: 'waiting_for_login'; url: string }
  /** Tokens captured engine-side; awaiting the optional account alias (new account). */
  | { state: 'waiting_for_alias' }
  /** Token written; the host refreshes its global account pool. */
  | { state: 'success'; loginRequestId?: string; receipt?: import('./accountControlWorker.js').AccountLoginReceipt }
  /** `retrySave` retains captured credentials: retry oauthAlias, not browser OAuth. */
  | { state: 'error'; message: string; retrySave?: boolean }

/* ------------------------------------------------------------------------- *
 * Settings inventory metadata — read-only configuration snapshots
 * ------------------------------------------------------------------------- *
 *
 * MCP / Plugins / Skills / Hooks metadata comes from the host-owned Settings
 * inventory for its selected workspace. Each slice is independently nullable:
 * one failed read does not erase the others.
 *
 * Secret posture (secretGuard-clean by construction): the snapshot carries
 * config METADATA only — no setting VALUES, no MCP `env`/`headers`, no hook
 * `command`/`prompt` BODIES beyond a display line, no plugin option values, no
 * skill prompt bodies. Proven in `extensionsDomain.test.ts`.
 *
 * Deliberate deferrals (P4-12 §0 flags — render truth, defer the rest):
 *  - MCP entries remain CONFIGURED-server metadata only. The sidecar has a live
 *    MCP runtime, but this inventory snapshot carries no connection
 *    status, tool/resource counts, or reconnect/auth/enable/remove actions.
 *    Those need a separate redacted live projection or write verb and are
 *    omitted here rather than mocked.
 *  - All WRITES (add/remove/enable-toggle/update/install) are deferred to the
 *    `SettingsUpdater`-under-lock write-seam (P3-5a/DR-2), a later session.
 *  - Plugin marketplace BROWSING is deferred (real domain exists — the
 *    `marketplaceManager` — but it refreshes remotes and its install path is a
 *    write; out of a read-only session's scope).
 *  - Hook last-run OUTCOME/timing is NOT persisted by the engine (a transient
 *    per-invocation `HookResult`, `src/utils/hooks.ts:338`); it is dropped here,
 *    not reconstructed/mocked.
 */

/** MCP transport, as configured (`McpServerConfig.type`, `src/services/mcp/types.ts`). */
export type McpConfigTransport =
  | 'stdio'
  | 'sse'
  | 'sse-ide'
  | 'ws'
  | 'ws-ide'
  | 'http'
  | 'sdk'
  | 'claudeai-proxy'

/**
 * The real MCP config scope (`ConfigScope`, `src/services/mcp/types.ts`). Wider
 * than the settings-source taxonomy — carried RAW so the panel can render the
 * true scope and flag the display collapse rather than pre-flatten it.
 */
export type McpConfigScope =
  | 'local'
  | 'user'
  | 'project'
  | 'dynamic'
  | 'enterprise'
  | 'claudeai'
  | 'managed'

/** One CONFIGURED MCP server (no live connection state — see the header deferral). */
export type McpConfigEntry = {
  name: string
  transport: McpConfigTransport
  scope: McpConfigScope
  /** Remote transports carry an origin/path-only URL; stdio carries a command + arg count. */
  url?: string
  command?: string
  argCount?: number
  /** Set when the server is contributed by a plugin (`ScopedMcpServerConfig.pluginSource`). */
  pluginSource?: string
}

/** Per-plugin contribution counts, DERIVED from the plugin's component paths/records. */
export type PluginProvides = {
  commands: number
  agents: number
  skills: number
  hooks: number
  mcpServers: number
  lsp: number
}

/** One installed plugin (`LoadedPlugin`, `src/types/plugin.ts:48`). */
export type PluginEntry = {
  /** `plugin@marketplace`-style source string — the stable id. */
  id: string
  name: string
  version?: string
  /** The origin source string (`LoadedPlugin.source`, e.g. `x@builtin`/`x@inline`). */
  source: string
  enabled: boolean
  builtin: boolean
  provides: PluginProvides
  /** A correlated load error (`AppState.plugins.errors`), display string only. */
  error?: string
  /**
   * A STAGED auto-update awaiting restart (`getPendingUpdatesDetails`,
   * `installedPluginsManager.ts:656`) — the only real "newVersion" signal. This
   * is NOT an upstream "update available" check (that engine API does not exist).
   */
  pendingUpdate?: { oldVersion: string; newVersion: string }
}

/** A skill's config source (`PromptCommand.source`, `src/types/command.ts:32`). */
export type SkillConfigSource =
  | SettingSourceId
  | 'plugin'
  | 'mcp'
  | 'builtin'
  | 'bundled'

/** One skill (a `type:'prompt'` `Command`), metadata only — no prompt body. */
export type SkillEntry = {
  name: string
  source: SkillConfigSource
  context: 'inline' | 'fork'
  /** Sub-agent name for a `context:'fork'` skill. */
  agent?: string
  /** Providing plugin display name (`pluginInfo.pluginManifest.name`). */
  pluginName?: string
  disableModelInvocation: boolean
  userInvocable: boolean
  description: string
  whenToUse?: string
}

/** A hook's config source (`HookSource`, `src/utils/hooks/hooksSettings.ts:15`). */
export type HookConfigSource =
  | SettingSourceId
  | 'pluginHook'
  | 'sessionHook'
  | 'builtinHook'

/** Configured-hook type (`HookCommand` discriminant; `http` is the real "webhook"). */
export type HookConfigType =
  | 'command'
  | 'prompt'
  | 'http'
  | 'agent'
  | 'callback'
  | 'function'

/** One configured hook (`IndividualHookConfig`), metadata + a non-sensitive display label. */
export type HookEntry = {
  /** Canonical hook event name (`HOOK_EVENTS`, `coreTypes.ts:25`). */
  event: string
  type: HookConfigType
  matcher?: string
  source: HookConfigSource
  pluginName?: string
  async: boolean
  /** Static hook-kind label; never a command, webhook URL, or prompt body. */
  displayLine: string
}

export type ExtensionsSnapshot = {
  /** CONFIGURED MCP servers (null if the config read failed). */
  mcp: McpConfigEntry[] | null
  /** Installed plugins (null if the plugin load failed). */
  plugins: PluginEntry[] | null
  /** Skills the session loaded, metadata only (null if unavailable). */
  skills: SkillEntry[] | null
  /** Configured hooks in canonical event order (null if the read failed). */
  hooks: HookEntry[] | null
}

/* ------------------------------------------------------------------------- *
 * RemoteSettings read-seam (P4-13, D3 cut scope) — conforms to the P4-5 recipe
 * ------------------------------------------------------------------------- *
 *
 * Bridge status is read directly from the session's own `AppStateStore` (the
 * SAME store `permissionDomain.ts`/`goalDomain.ts` read; `replBridgeEnabled` /
 * `replBridgeError`, `src/state/AppStateStore.ts:138,157`) — read-at-call, not
 * a poll. The command-filter truth is derived from THIS session's real command
 * catalog (`getCommands(cwd)`, the same array the runtime parses slash commands
 * from) filtered through the engine's own `isBridgeSafeCommand`
 * (`src/commands.ts:697`) — never a copied array. Re-broadcast after a
 * mutating `remoteSettings.*` verb, matching the accounts seam's action-driven
 * re-emit (no reactive store to subscribe to on the bridge flag either).
 */

export type RemoteSettingsSnapshot = {
  bridge: {
    /** `AppState.replBridgeEnabled` — the real flag `/remote-control` sets. */
    enabled: boolean
    /** `AppState.replBridgeError`, or null. */
    error: string | null
    /** `isEnvLessBridgeEnabled()` branch — which bridge transport would be used. */
    transport: 'v1' | 'v2'
  }
  commandFilter: {
    /** `type === 'prompt'` commands from THIS session's real catalog — safe by type. */
    skillSafe: string[]
    /** `BRIDGE_SAFE_COMMANDS` members present in THIS session's real catalog. */
    optIn: string[]
    /** `type === 'local-jsx'` commands from THIS session's real catalog — always blocked. */
    blocked: string[]
  }
}

/**
 * P4-13 outbound frame. Emitted on attach (after the accounts snapshot, before
 * history replay) and re-broadcast after a mutating `remoteSettings.*` verb.
 */
export type RemoteSettingsSnapshotFrame = {
  kind: 'remoteSettings.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  remoteSettings: RemoteSettingsSnapshot
}

/** The outcome of one RemoteSettings verb (echoes the renderer-minted `requestId`). */
export type RemoteSettingsResultFrame = {
  kind: 'remoteSettings.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  verb: RemoteVerbType
  ok: boolean
  /** Human-readable outcome; NEVER carries token material. */
  message: string
  /** `remoteSettings.directConnect` only — the reachable target, no token. */
  directConnect?: {
    sessionId: string
    wsUrl: string
  }
}

/**
 * P4-19 — the outcome of one settings write verb (echoes the renderer-minted
 * `requestId`). On `ok`, an updated `settings.snapshot` follows. `message` is a
 * human-readable outcome (e.g. the validation error on a rejected value); it
 * NEVER carries a setting value or credential material.
 */
export type SettingsResultFrame = {
  kind: 'settings.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  verb: SettingsVerbType
  ok: boolean
  message: string
}

/**
 * Supervisor-owned process/transport state. Unlike controller events, this
 * remains observable even when the sidecar has died or its socket is unusable.
 */
export type LifecycleFrame = {
  kind: 'lifecycle'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  status: 'disconnected' | 'failed' | 'exited'
  exit?: {
    code: number | null
    signal: string | null
  }
}

/* ------------------------------------------------------------------------- *
 * Workspace-trust read-seam (P4-14) — read-only VIEW over the real trust store
 * ------------------------------------------------------------------------- *
 *
 * The Settings → Workspace section's "Additional trusted directories" list is
 * NOT duplicated here — it already crosses the wire on `PermissionContextSnapshot
 * .additionalWorkingDirectories` (C3, above) and the renderer selects it from
 * there (§10 — reuse the real entry point instead of re-plumbing the same
 * data). This frame carries only the two facts that seam does not: whether the
 * session's cwd is itself trusted, and the detected git remote. Read-only; the
 * Untrust/Trust mutate action is P4-15's session-create trust gate, not this
 * frame.
 */
export type WorkspaceTrustSnapshot = {
  /** `isPathTrusted(cwd)` (config.ts:790) for THIS session's cwd. */
  trusted: boolean
  /** `owner/repo` parsed from the git remote origin, or null (no remote / not a repo). */
  detectedRepo: string | null
  /**
   * The path an accept actually writes trust at — `getProjectPathForConfig()`
   * (`src/utils/config.ts:1626`), i.e. the canonical GIT ROOT of the session's
   * cwd, falling back to the cwd itself outside a repo. Null only when the
   * engine read failed (display degrades; it never affects `trusted`).
   *
   * Additive (2026-07-26) and load-bearing for INFORMED CONSENT, not cosmetics.
   * D4 (`docs/migration/decisions/STARTUP-GATES.md §1.1`) makes the desktop trust gate
   * per-session-CREATE, so it *presents* as per-folder — but the storage it
   * writes to is per-REPO: `saveCurrentProjectConfig` keys the write at
   * `getProjectPathForConfig()` (`config.ts:1675`) and `isPathTrusted` walks UP
   * from a directory (`config.ts:790-799`), so approving for
   * `repo/packages/foo` makes every sibling under `repo` read trusted — in the
   * desktop AND the shared terminal CLI config. That storage shape is upstream
   * Claude Code behavior and is deliberately NOT changed here (a second trust
   * model over one shared config file was considered and rejected); the
   * presentation mismatch is ours, so the gate must NAME this path.
   *
   * HC1: the renderer never derives or authors a path — it renders this field
   * verbatim, exactly like every other fact on this surface.
   */
  trustRoot: string | null
}

/**
 * P4-14 outbound frame. Emitted on attach (after the other snapshots, before
 * history replay), point-in-time — trust/repo do not change within a session's
 * lifetime (a workspace switch spawns a new sidecar at the new cwd).
 */
export type WorkspaceTrustSnapshotFrame = {
  kind: 'workspace-trust.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  workspaceTrust: WorkspaceTrustSnapshot
}

/* ------------------------------------------------------------------------- *
 * P4-15 — workspace-trust WRITE verb (the session-create trust gate's accept)
 * ------------------------------------------------------------------------- *
 *
 * The D4 ruling (`docs/migration/decisions/STARTUP-GATES.md §1.1`) makes trust a per-session-
 * create gate: an untrusted session's `workspace-trust.snapshot` reports
 * `trusted:false`, the renderer shows the trust dialog, and ACCEPT persists trust
 * for that session's cwd. Like the P4-5 account verbs and the P4-19 settings
 * write, this is app-owned inbound vocabulary the engine's shared
 * `appClientMessageSchema` does NOT carry — it is validated by a sidecar-LOCAL
 * Zod schema at the trust boundary and dispatched to the engine's OWN trust
 * persistence (`saveCurrentProjectConfig` with `hasTrustDialogAccepted:true`,
 * `src/components/TrustDialog/TrustDialog.tsx:177,272`); the sidecar re-reads
 * `isPathTrusted(cwd)` and re-broadcasts the snapshot. Decline is NOT a verb —
 * it closes the session's tab in the renderer (Q1 TUI parity: no read-only).
 *
 *  - **HC1** — the renderer NEVER authors a path; the sidecar persists trust for
 *    its OWN spawn cwd, never a renderer-supplied directory. The verb carries no
 *    path, only a `requestId` for result correlation (T5a-analog).
 *  - **Secret-owner invariant untouched** — trust is a boolean in the engine's
 *    config store; no token crosses either direction.
 *  - **T7** — the existing inbound size/rate caps apply unchanged.
 */
export const WORKSPACE_TRUST_VERB_TYPES = ['workspace.trust'] as const

export type WorkspaceTrustVerbType = (typeof WORKSPACE_TRUST_VERB_TYPES)[number]

/** Accept trust for the addressed session's OWN cwd (persist + re-broadcast). */
export type WorkspaceTrustMessage = {
  type: 'workspace.trust'
  requestId: string
}

/**
 * P4-15 outbound result echoing the verb's `requestId`, followed by an updated
 * `workspace-trust.snapshot` (`trusted:true`) when the write changed the store.
 */
export type WorkspaceTrustResultFrame = {
  kind: 'workspace.trust.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  ok: boolean
  /** Redacted, human-readable outcome; NEVER carries token material. */
  message: string
}

/* ------------------------------------------------------------------------- *
 * Diagnostics read-seam (P4-14) — read-only snapshot mirroring /doctor + /status
 * ------------------------------------------------------------------------- *
 *
 * Mirrors the TUI's `/doctor` + `/status` panes (`src/utils/status.tsx`,
 * `src/utils/doctorDiagnostic.ts`) with their Ink-coupled formatting stripped —
 * plain data only, rendered by the desktop's own presentation. Fields the
 * renderer can already derive from an EXISTING snapshot (setting sources from
 * `settings.snapshot`, active account from `accounts.snapshot`) are
 * deliberately NOT duplicated here (§10).
 */
export type DiagnosticsSnapshot = {
  /** `MACRO.VERSION` — the running build's version string. */
  version: string
  /** The engine's raw model override string (`--model`/setting), or null = default. */
  mainLoopModel: string | null
  /**
   * The RESOLVED model this session runs (`getMainLoopModel()`, `model.ts:136`) —
   * honours the user's model setting + provider default, so the composer can show
   * the real model even with no explicit override. null only if resolution failed.
   */
  mainLoopModelForSession: string | null
  /**
   * The session's reasoning-effort tier (`AppState.effortValue` → string), or null
   * when no explicit effort is set (the model runs at the provider default; NOT
   * fabricated into a label). A GPT/Codex-path concept.
   */
  reasoningEffort: string | null
  /** The fast-mode toggle (`AppState.fastMode`); false unless explicitly enabled. */
  fastMode: boolean
  /** Whether the Bash sandbox is enabled for this session (`SandboxManager.isSandboxingEnabled()`). */
  sandboxEnabled: boolean
  /**
   * The git branch of the session's own cwd, or null outside a repo / on a
   * detached HEAD. Read with the engine's own `getBranch()` — the SAME function
   * that stamps `gitBranch` onto every persisted message
   * (`src/utils/sessionStorage.ts:1464`), so this and the transcript catalog can
   * never disagree about what branch a session is on.
   *
   * It exists because the catalog's copy is unreadable in the one state that
   * needs it: `gitBranch` is only written when a MESSAGE is persisted, so the
   * empty-transcript launcher (`WelcomeScreen` session variant) always read
   * "none", in a repo or not. Additive + OUTBOUND-only (no new inbound
   * vocabulary). Spawn-frozen like the rest of this snapshot: a branch switched
   * while the empty state is open is not re-read.
   */
  gitBranch: string | null
  /** `checkInstall()` warnings — install-path/PATH/symlink issues. */
  installationWarnings: string[]
  /** `getDoctorDiagnostic()` health warnings + missing-update-permission note. */
  healthWarnings: string[]
  /** Oversized CLAUDE.md / auto-memory file warnings. */
  memoryWarnings: string[]
}

export type DiagnosticsFacts = Omit<DiagnosticsSnapshot, 'installationWarnings' | 'healthWarnings'>

/**
 * P4-14 outbound frame. Installation checks run once on demand, with facts
 * prepared at session creation.
 */
export type DiagnosticsSnapshotFrame = {
  kind: 'diagnostics.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  diagnostics: DiagnosticsSnapshot
}

export type DiagnosticsFactsFrame = {
  kind: 'diagnostics.facts'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  diagnostics: DiagnosticsFacts
}

/* ------------------------------------------------------------------------- *
 * Sessions catalog read-seam (P4-6a) — read-only cross-workspace history
 * ------------------------------------------------------------------------- *
 *
 * The Sessions page (`SessionsPage`) browses a catalog RICHER than the host
 * registry: the registry (`hostApi.ts` `SessionDescriptor`) knows only the
 * app's own live∪restorable rows (title/cwd/status/recency), while the engine's
 * on-disk transcript history (`src/utils/sessionStorage.ts` — `LogOption`,
 * `src/types/logs.ts:20`) carries the real per-session title, tag, git branch,
 * mode, agent setting, PR number and message count for EVERY session ever run
 * (TUI + desktop), across every workspace.
 *
 * This is the engine-history half of the catalog (the host plane is deliberately
 * engine-free — `registry.ts:19` — so it cannot enumerate transcripts). The
 * renderer MERGES it with the registry rows via a shared selector
 * (`sessionsCatalogState.ts` — reused by P4-17 Welcome recents, D5).
 *
 * Catalog owner (decision #4, `docs/migration/decisions/CATALOG-OWNERSHIP.md`):
 * a single main-supervised disposable worker enumerates this off any sidecar and
 * delivers it to the renderer as a `sessions-catalog` host event on a fixed timer
 * (`sessionsCatalogRunner.ts SESSIONS_CATALOG_REFRESH_INTERVAL_MS`), so a session
 * created after launch still appears. The interval is a tuning knob, not a
 * contract (CATALOG-OWNERSHIP §7 names lengthening it as an available lever);
 * it was widened from the inherited per-sidecar 30 s once the per-run boot cost
 * was measured. Read-only display metadata only — no message bodies, no
 * credentials — so it is `secretGuard`-clean by construction. It ALSO carries the
 * winning display title (custom-title > ai-title) so the catalog/sidebar can show
 * real session names instead of the cwd-basename fallback (the P4-6 title rider,
 * surface half; title GENERATION for fresh app sessions is deferred — see STATUS).
 */
export type SessionCatalogEntry = {
  /** The transcript session id (matches a live row's `engineSessionId`). */
  sessionId: string
  /** Explicit host-originated association persisted in transcript metadata. */
  binding?: SessionBinding
  /** Engine-authored fork provenance derived from transcript `forkedFrom`. */
  forked: boolean
  /**
   * Whether this transcript came from a user-facing session. Noninteractive SDK
   * command runs are retained in the engine transcript store for diagnostics but
   * must not appear in, or be opened from, the desktop session catalog. Older
   * cached entries that lack this additive outbound field remain visible.
   */
  isInteractive?: boolean
  /** Session root (the transcript's project path). */
  cwd: string
  /**
   * Whether `cwd` is a currently-existing directory on disk (bug-sweep #1,
   * 2026-07-21). The catalog worker stats each distinct cwd ONCE per enumeration
   * (`sessionsCatalogDomain.ts` `annotateCwdExistence`). A history row whose
   * recorded workspace no longer exists is HIDDEN from the sidebar rail
   * (non-destructive — the transcript stays on disk and the row self-heals if the
   * dir returns) and is non-openable, instead of only failing `invalid_cwd` at
   * open time (`app/host/host.ts` HC1). Additive + OUTBOUND-only (no new inbound
   * vocabulary). Older cached entries lacking it default to `true` at the read
   * boundaries (assume-exists → never wrongly hide).
   */
  cwdExists: boolean
  /**
   * Winning DISPLAY title — a cascade, not a recorded name: recorded title >
   * summary > first prompt > cwd basename (`sessionsCatalogDomain.ts`
   * `resolveEntryTitle`, the B2 "never emit an unlabeled row" rule). null only
   * when nothing at all is available.
   */
  title: string | null
  /**
   * The title actually RECORDED IN THE TRANSCRIPT — `custom-title` (a user
   * rename) or, failing that, `ai-title` (`src/utils/sessionStorage.ts:5262`) —
   * else null when the session never earned one.
   *
   * Deliberately separate from `title` above: only a real recorded title may
   * outrank the host registry's own title (`sessionsCatalogState.ts` `pickTitle`,
   * the terminal-rename fix). Letting the display cascade do it would overwrite an
   * app-set title with first-prompt text the moment the `ai-title` entry scrolled
   * out of the bounded head/tail read windows (`sessionStorage.ts:3048-3052`).
   *
   * Additive + OUTBOUND-only (no new inbound vocabulary). Older cached entries
   * lacking it read as null at the parse boundaries → the registry title keeps
   * winning, i.e. exactly the pre-fix behavior.
   */
  transcriptTitle: string | null
  /** Transcript file mtime (recency sort + date buckets). */
  modifiedAtMs: number
  /**
   * Latest genuine user/assistant transcript timestamp or engine-owned active
   * lease acquisition (including no-prompt resume), never bookkeeping or unowned
   * maintenance. Read-only outbound archive-return evidence, independent of
   * recency ordering. Absent (older cache) or null means unknown.
   */
  sessionActivityAtMs?: number | null
  /**
   * The newest model the transcript records (a `run_facts` snapshot or a
   * main-thread assistant response), read from a bounded tail walk in the catalog
   * worker (`sessionsCatalogDomain.ts` `readCatalogTranscript`). Covers every row
   * kind the sidebar shows, live, parked, closed or history-only, because it
   * comes from the transcript rather than from a running process. Absent when
   * the transcript records none yet (a session that has not replied) or the tail
   * walk gave up. Additive and OUTBOUND-only; older cached entries lack it.
   */
  model?: string
  /** Session creation time. */
  createdAtMs: number
  /**
   * Non-sidechain message count. NOTE: the bounded catalog loader does NOT
   * populate this (it needs a full-chain per-session read — see
   * `sessionsCatalogDomain.ts`), so it is 0 on the bounded path; the "Most
   * active" sort + "N msgs" chip that consumed it were removed (§I.7).
   */
  messageCount: number
  /** git branch recorded on the session, else null. */
  gitBranch: string | null
  /** The single searchable tag on the session, else null. */
  tag: string | null
  /**
   * Session mode, else null. The sidecar normalizes before emitting, so a
   * legacy transcript recorded with mode `agent` arrives as
   * `normal` rather than as a third value no current surface can render.
   */
  mode: 'coordinator' | 'normal' | null
  /** The `--agents` setting string, else null. */
  agentSetting: string | null
  /** PR number + repository (owner/repo#N chip), else null. */
  prNumber: number | null
  prRepository: string | null
}

export type SessionsCatalogSnapshot = {
  entries: SessionCatalogEntry[]
  /** True when the enumeration hit `SESSIONS_CATALOG_LIMIT` (older rows dropped). */
  truncated: boolean
  /**
   * Wall-clock at which this enumeration STARTED — the recency half of the
   * title-precedence rule (`sessionsCatalogState.ts` `pickTitle`). A transcript
   * title may outrank the registry's title only when the snapshot was captured
   * AFTER the registry's `titleUpdatedAt` (`app/shared/hostApi.ts`), so a terminal
   * `/rename` — which writes the transcript only (`src/commands/rename/rename.ts:57`)
   * — surfaces within one refresh, while a desktop rename (which writes BOTH the
   * transcript and the registry) is never reverted by an older snapshot.
   *
   * Stamped at the START of enumeration, never the end: every transcript read then
   * happened at or after it, so "captured after the registry stamp" implies the
   * read really did see the newer title. 0 on a cache file or worker record
   * written before the field existed — unknown age ⇒ never overrides (fail safe).
   */
  capturedAtMs: number
}

/**
 * P4-6a outbound frame — SUPERSEDED by catalog owner decision #4
 * (`docs/migration/decisions/CATALOG-OWNERSHIP.md`) and NO LONGER EMITTED. The
 * sessions catalog is now enumerated by a single main-supervised worker off any
 * sidecar and delivered to the renderer as a `sessions-catalog` host event
 * (`hostApi.ts`), so no sidecar broadcasts this. Retained as additive wire
 * vocabulary (removing a `ServerFrame` variant is a breaking protocol change);
 * a future protocol version bump may drop it. Nothing on the wire produces or
 * consumes it today.
 */
export type SessionsCatalogSnapshotFrame = {
  kind: 'sessions.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  catalog: SessionsCatalogSnapshot
}

/**
 * P4-6 title-rider — the GENERATION half, wired 2026-07-14. A ONE-SHOT outbound
 * frame emitted after a FRESH session's first turn completes, when the engine's
 * `generateSessionTitle` (Haiku — the SAME machinery the TUI uses,
 * `REPL.tsx:3032-3042`) resolves and the session had no title. Main taps it →
 * `host.setTitle` → durable registry → `descriptor.title` → the sidebar/tab
 * relabel from the cwd-basename fallback to the AI title. Display text only
 * (the shared `send` path's `secretGuard` still scans it; the host also
 * length-caps it). Never emitted for a resumed session or when a title already
 * exists. Main does NOT forward it to the renderer — the title reaches the UI
 * as a host descriptor update (HostEvent), the registry being the sidebar's
 * source of truth.
 */
export type SessionTitleFrame = {
  kind: 'session-title'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  title: string
}

/**
 * A single user-invocable slash command with the display metadata the composer
 * SlashCommandPicker renders. The engine's `system/init.slash_commands` field
 * carries NAMES ONLY (the locked SDK shape); `description`/`argumentHint` live on
 * the engine-side `Command` objects (`src/types/command.ts:182,191`) and were NOT
 * on the wire — so the P3-7 picker shipped name-only, flagged for exactly this
 * read-only catalog snapshot. Display metadata only, no capability.
 */
export type SlashCatalogEntry = {
  /** User-invocable command name, no leading slash (matches `slash_commands`). */
  name: string
  /** One-line description (`Command.description`). */
  description: string
  /** Gray arg hint shown after the name (`Command.argumentHint`, e.g. "<name>"); omitted when none. */
  argumentHint?: string
}

/**
 * Read-only outbound catalog snapshot (C3 precedent): the session's real
 * user-invocable slash commands WITH display metadata, built spawn-time from the
 * sidecar's `getCommands(cwd)` catalog (the SAME source that feeds
 * `slash_commands`). Sent on attach so the composer picker renders name +
 * argHint + description before the first turn. Spawn-frozen (the catalog does not
 * change during a session), so — unlike run-controls — NOT re-broadcast.
 * secretGuard-clean by construction (display strings only).
 */
export type SlashCatalogSnapshotFrame = {
  kind: 'slash-catalog.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  commands: SlashCatalogEntry[]
}

/**
 * Read-only generated-image preview derived by the sidecar from the structured
 * output of a live `GenerateImage` tool call. The renderer receives an engine-
 * minted tool id plus image bytes, never a filesystem path to read. This is an
 * additive display frame under SECURITY-MINIMUM R5; raw `AppSessionEvent` frames
 * remain unchanged.
 */
export type GeneratedImagePreviewFrame = {
  kind: 'generated-image-preview'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  toolUseId: string
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp'
  data: string
}

/* ------------------------------------------------------------------------- *
 * D1a — messages waiting for the running response
 * ------------------------------------------------------------------------- *
 *
 * A message sent while a response is running is handed to the engine's own
 * command queue, and the running turn injects it at its next tool round
 * (`src/query.ts` `getQueuedCommandAttachments`). Until that happens it has not
 * reached the model, so it is not transcript history: the terminal renders it
 * above the composer and only lets it into the transcript on delivery
 * (`src/components/PromptInput/PromptInputQueuedCommands.tsx`). This snapshot is
 * how the desktop learns the same thing. Where the desktop DRAWS it is a
 * renderer decision and has moved (`App.tsx`, D1a); what does not move is that
 * nothing here is transcript state until the engine takes it.
 *
 * Outbound only, and deliberately so: displaying what is waiting needs no new
 * inbound vocabulary. Taking a message BACK does, which is why that is a
 * separate verb with its own boundary treatment (D1b, below) rather than
 * anything this frame carries.
 *
 * The sidecar re-sends the whole list on every command-queue change and once per
 * attach, so it is point-in-time state a reader applies wholesale (retention
 * class `sticky`, `app/main/replayBuffer.ts`) — never an append.
 */
export type QueuedPromptItem = {
  /** Additive v4 correlation for instant Focused queue rows. See decisions/FOCUSED-LIVE-ACTIVITY.md. */
  submitId?: string
  /**
   * The engine-minted uuid of the queued command. It is the SAME uuid the user
   * message will carry once the message is delivered, so a reader can match a
   * staged row to the transcript row that replaces it.
   */
  id: string
  /**
   * Display text only, folded from the message's text blocks and truncated to
   * `MAX_QUEUED_PROMPT_PREVIEW_CHARS`. Empty when the message carries only
   * images. Never the message the engine will receive — that is not re-derivable
   * from this and is not meant to be.
   */
  text: string
}

export type QueuedPromptsSnapshotFrame = {
  kind: 'queued-prompts.snapshot'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  /** Oldest first, matching the order the engine will drain them in. */
  prompts: QueuedPromptItem[]
  /**
   * Review-only saved input, never an executable queue. Shares the combined
   * MAX_QUEUED_PROMPTS count and per-item preview bounds with prompts.
   * Full content is retrieved only through explicit prompt.recall.
   */
  recoveredPrompts?: QueuedPromptItem[]
  /**
   * Total saved review candidates, including those outside this bounded batch.
   * A nonnegative safe integer, at least recoveredPrompts.length; never used to
   * allocate bodies or imply queue admission. See CHAT-RELOCATION's v5 amendment.
   */
  recoveredPromptCount?: number
}

/* ------------------------------------------------------------------------- *
 * D1b — taking a waiting message back
 * ------------------------------------------------------------------------- *
 *
 * The terminal lets `↑` on an empty composer pop EVERY editable queued command
 * back into the input, joined by newlines, with pasted images restored
 * (`src/utils/messageQueueManager.ts` `popAllEditable`, driven from
 * `src/components/PromptInput/PromptInput.tsx`). It is a pop-to-EDIT, not a
 * delete: the message returns to where the user can change it.
 *
 * This is the app's version, and unlike the D1a snapshot above it IS new inbound
 * vocabulary, so it carries the full boundary treatment (sidecar-local Zod
 * schema, closed `checkStrictKeys` entry, boundary tests). What keeps that
 * surface as small as it can be: the renderer authors NOTHING but a correlation
 * id. There is no target field, because recall means "everything of mine that is
 * still waiting", exactly as `↑` does. So there is no id to forge, and a
 * subagent's queued work is unreachable from here by construction (the sidecar
 * filters on its own `isDeliverableParentPrompt`, which requires
 * `agentId === undefined`).
 *
 * The RACE this cannot close, and does not pretend to: the engine snapshots the
 * queue (`src/query.ts:1768`), awaits, and only then removes what it consumed
 * (`:1842`). A boundary drain has its own window — it takes a command off the
 * queue and awaits `startTurn` before the message stops being staged. A recall
 * landing inside either window can find less than the user was shown. No lock
 * closes it and none is being added to the engine, so the frame reports what
 * actually happened instead: {@link PromptRecallResultFrame.recalled} is what
 * came back, {@link PromptRecallResultFrame.alreadyDelivered} is what the engine
 * had already taken. The renderer says the true thing for each.
 */
export const PROMPT_RECALL_VERB_TYPES = ['prompt.recall'] as const

export type PromptRecallVerbType = (typeof PROMPT_RECALL_VERB_TYPES)[number]

/**
 * Take back the active queue, or copy/remove one retained recovery item.
 * The optional target names engine-held content, never renderer-authored input.
 */
export type PromptRecallMessage = {
  type: 'prompt.recall'
  requestId: string
  recoveredPromptId?: string
  /** Explicitly remove saved review input instead of copying it to a draft. */
  discard?: true
}

/**
 * Ask the sidecar to interrupt the current response only while this exact
 * engine-minted queued prompt is still waiting at the head of the queue.
 * App-owned inbound vocabulary under `decisions/SECURITY-MINIMUM.md` §2:
 * sidecar-local validation, closed keys, T7 limits, and no renderer-authored
 * prompt content or queue priority.
 */
export type PromptForceMessage = {
  type: 'prompt.force'
  requestId: string
  promptId: string
}

export const PROMPT_FORCE_VERB_TYPES = ['prompt.force'] as const

export type PromptForceVerbType = (typeof PROMPT_FORCE_VERB_TYPES)[number]

export type RecalledPrompt = {
  /** The uuid its staged row carried, so a reader can match the two up. */
  id: string
  /**
   * The message as it was SENT, not the truncated preview `QueuedPromptItem`
   * carries: the composer has to be able to restore it whole, images included
   * (an image-bearing mid-turn prompt is a content-block array, and losing the
   * image is the failure the terminal's `pastedContents` restore exists to
   * avoid). Combined recalled prompt data is bounded by `MAX_QUEUED_PROMPT_BYTES`, inside
   * `MAX_OUTBOUND_FRAME_BYTES`, and it only ever rides an explicit user action.
   */
  prompt: AppSubmitPrompt
}

/**
 * Outbound result echoing the verb's `requestId` (T5a-analog). Carries the
 * messages themselves because the renderer cannot re-derive them: the staged
 * snapshot is a truncated, image-less preview by design.
 */
export type PromptRecallResultFrame = {
  kind: 'prompt-recall.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  /**
   * True when everything that was waiting came back. False when the engine got
   * to at least one of them first, which is the only outcome worth telling the
   * user about.
   */
  ok: boolean
  /** Redacted, human-readable outcome; NEVER carries token material. */
  message: string
  /** What came back, oldest first. Restore into the composer in this order. */
  recalled: RecalledPrompt[]
  /** How many waiting messages the engine had already taken. */
  alreadyDelivered: number
}

/** Correlated answer to {@link PromptForceMessage}. */
export type PromptForceResultFrame = {
  kind: 'prompt-force.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  promptId: string
  ok: boolean
  /** Redacted, human-readable outcome; NEVER carries prompt content. */
  message: string
}

/**
 * The answer to one `app.submit`, addressed to the renderer's own
 * `options.submitId` (SubmitOptions). Exactly one of these per submit that
 * carried an id.
 *
 * WHY IT EXISTS. A submit is optimistically cleared out of the composer, so the
 * renderer holds the message (text AND images, which `↑` history cannot carry)
 * until it learns whether the prompt was taken. Before this frame it had nothing
 * to correlate on: main mints the transport `requestId` inside its own IPC
 * handler and the preload's `submit()` returns void, so the renderer had to READ
 * acceptance and refusal out of unrelated frames (a user message, a staged
 * snapshot, a turn boundary) and pair them positionally. Every one of those
 * frames has producers that have nothing to do with a submit: a tool result
 * rides a user SDKMessage, a staged snapshot is republished on any queue change,
 * a park refusal carries the recall's id. Positional pairing therefore retired
 * the WRONG message, and the message that was actually refused was lost with its
 * image. This frame replaces that reading; nothing else settles a submit.
 *
 * TWO PRODUCERS, and both are exact:
 *  - the SIDECAR, from the same synchronous dispatch that decides the outcome,
 *    for both the idle-turn path and the mid-turn staging path;
 *  - Electron MAIN, when it could not forward the submit to the supervisor at
 *    all. That case is a certain loss (nothing downstream ever saw the prompt),
 *    and main is the only party that knows it happened, so it answers with the
 *    renderer's id rather than leaving the copy stranded.
 *
 * It carries no prompt and no message text: the copy it settles is already in
 * the renderer that sent it. `code` is the refusal's closed error code, for a
 * reader that wants to distinguish the outcomes; the human-readable reason
 * travels on the accompanying `error` frame as it always has.
 */
export type SubmitResultFrame = {
  kind: 'submit.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  /** The `options.submitId` of the submit this answers. */
  submitId: string
  /** True when the prompt was taken: a turn started, or it was staged into the running turn. */
  accepted: boolean
  /** Accepted directly versus staged; additive v4, FOCUSED-LIVE-ACTIVITY. */
  queued?: boolean
  /** The refusal's code. Absent when `accepted`. */
  code?: ErrorFrame['code']
}

/**
 * The answer to one `history.loadEarlier` (decisions/HISTORY-LOAD-EARLIER.md).
 *
 * The recovered messages do NOT ride this frame. They are emitted first, as
 * ordinary `event` frames with `replay: true` — the same vocabulary the restore
 * replay already uses — so the projector needs no new transcript shape and no
 * new outbound kind carries conversation content. This frame is the completion
 * signal that follows them, and it exists because two things cannot be derived
 * renderer-side: how many messages the read actually recovered, and whether
 * anything still sits above the ceiling.
 *
 * `complete` is the second one, and it comes from the loader's own `truncated`
 * (`loadDisplayTranscriptFromJsonlPath`, `src/utils/sessionStorage.ts`), not
 * from a count comparison the app would have to keep honest.
 *
 * When `complete` is true the transcript is whole and the truncation-boundary
 * row disappears, its absence being the completeness signal the user reads.
 * The projector implements that: an `ok` result with `complete` clears
 * `TranscriptSessionState.historyTruncated` for the session, which is the one
 * thing the read-time boundary row is synthesized from (blocker B4 in
 * `decisions/HISTORY-LOAD-EARLIER.md`, closed 2026-08-20). A refused result
 * reports `complete: false` and therefore leaves the row standing, which is the
 * fail-safe direction: a boundary claiming there is more is recoverable by
 * pressing again, an absent one is not.
 *
 * This frame also CLOSES a recovery batch renderer-side (B1): the head
 * insertion cursor the recovered `event` frames advanced is reset here, so the
 * next recovery — which reaches further back — stacks above this one instead of
 * continuing beneath it.
 */
export type HistoryLoadEarlierResultFrame = {
  kind: 'history.loadEarlier.result'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  /** Echoes the verb's `requestId` (T5a-analog). */
  requestId: string
  /**
   * True when the deeper read ran. False when it was refused (one is already in
   * flight) or could not be completed — in that case `added` is 0 and
   * `complete` is false, and nothing was emitted ahead of this frame.
   */
  ok: boolean
  /** Redacted, human-readable outcome. NEVER a path, never token material. */
  message: string
  /** How many `replay: true` event frames were emitted just before this one. */
  added: number
  /**
   * True when nothing remains above what the reader now holds. Only meaningful
   * when `ok`; a refusal reports false because it learned nothing.
   */
  complete: boolean
  /** False when another recovery cannot help this view; absence keeps legacy retry behavior. */
  canLoadMore?: boolean
}

/**
 * The sidecar asking main to do something (HOST-REQUEST-PLANE §2).
 *
 * The one outbound frame that is NOT engine output and NOT for the renderer.
 * Main INTERCEPTS it in `wireRendererBridge` and returns before the attachment
 * gate, the same shape the `session-title` rider already has, so a
 * model-authored request payload never reaches the least-trusted zone and never
 * enters a replay buffer. Its `FRAME_RETENTION` entry
 * (`app/main/replayBuffer.ts`) therefore classifies a frame the buffer can never
 * see; it exists because that table is exhaustive by construction.
 *
 * `requestId` is minted by the SIDECAR and echoed on the result. It correlates
 * one pending call and authorizes nothing.
 *
 * It rides the normal outbound `send`, so `secretGuard` runs on it like every
 * other frame (HR7): a verb arg carrying a credential-SHAPED KEY is blocked at
 * the sidecar before it can leave. The guard is key-name-only by design and
 * nothing here relies on value scanning.
 */
export type HostRequestFrame = {
  kind: 'host.request'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  requestId: string
  verb: HostRequestVerb
  args: HostRequestArgs[HostRequestVerb]
}

/**
 * What this session is doing right now (HOST-REQUEST-PLANE §4 step 4a, the half
 * that survived the §0a cut).
 *
 * It exists because main knows only registry recency
 * and deliberately does not read the engine's `turn.status` vocabulary, so
 * without this frame `peers.list` could not tell a creator "Bear is running"
 * from "Bear is stuck on a permission prompt" from "Bear is done". The same
 * app-owned-field pattern as `ReadyFrame.engineSessionId`: the sidecar computes
 * the app's answer, main stores it, and no engine event vocabulary crosses.
 *
 * `sticky` in `FRAME_RETENTION`: point-in-time state a reader applies wholesale,
 * replaced by the next one, never a transcript row.
 *
 * Its initial value is emitted at attach, derived from the SAME two sources the
 * ready payload is built from, so a freshly ready idle session is `idle` at once
 * rather than absent. Presence is a fact about a LIVE row only; main clears it
 * on every terminal lifecycle, and absence means not live, nothing else.
 */
export type ActivityFrame = {
  kind: 'activity'
  protocolVersion: typeof PROTOCOL_VERSION
  sessionId: SessionId
  presence: ActivityPresence
  workspace?: WorkspaceObservation
}

/** Engine-owned working checkout and conversation provenance. Outbound only. */
export type WorkspaceObservation = {
  cwd: string
  lastWorkingBranch?: string | null
}

export type ServerFramePayload =
  | import('./nonblockingQuestions.js').QuestionResultFrame
  | InlineCommandSnapshotFrame
  | WorkStatusFrame
  | { kind: 'lid.work'; protocolVersion: typeof PROTOCOL_VERSION; sessionId: SessionId; requestId: string; work: LidWorkSnapshot }
  | ReadyFrame
  | HistoryReplayCompleteFrame
  | HistoryAvailabilityFrame
  | SessionTitleFrame
  | EventFrame
  | TranscriptResetFrame
  | PongFrame
  | ErrorFrame
  | LifecycleFrame
  | PermissionContextFrame
  | SettingsSnapshotFrame
  | AgentConfigSnapshotFrame
  | ThreadGoalSnapshotFrame
  | ContextBreakdownSnapshotFrame
  | TasksSnapshotFrame
  | WorkersSnapshotFrame
  | LeaseSnapshotFrame
  | TaskControlResultFrame
  | RunControlsSnapshotFrame
  | RunControlResultFrame
  | SessionActionResultFrame
  | AccountsSnapshotFrame
  | AccountResultFrame
  | WorkspaceTrustSnapshotFrame
  | WorkspaceTrustResultFrame
  | DiagnosticsSnapshotFrame
  | DiagnosticsFactsFrame
  | RemoteSettingsSnapshotFrame
  | RemoteSettingsResultFrame
  | SessionsCatalogSnapshotFrame
  | SlashCatalogSnapshotFrame
  | GeneratedImagePreviewFrame
  | SettingsResultFrame
  | QueuedPromptsSnapshotFrame
  | PromptRecallResultFrame
  | PromptForceResultFrame
  | SubmitResultFrame
  | HistoryLoadEarlierResultFrame
  | HostRequestFrame
  | WorkspaceHandoffResultFrame
  | WorkspaceHandoffStateFrame
  | ActivityFrame

/**
 * Metadata-only delivery envelope. Optional so an older sidecar remains
 * compatible; it sits beside the raw event and never changes its fidelity.
 */
export type ServerFrame = ServerFramePayload & {
  deliveryTrace?: import('./deliveryTrace.js').DeliveryTrace
  /** Transient recovery output belongs to one renderer document and is never reload history. */
  recoveryViewId?: string
}

export type ServerFrameKind = ServerFramePayload['kind']

/**
 * The discriminant as a runtime vocabulary. A delivery-trace record carries its
 * frame kind across a process boundary and is persisted and exported, so the
 * parsers on that path must check membership here rather than string shape:
 * an identifier-shaped regex admits arbitrary operator text. Typed as a total
 * Record so tsc fails on a kind added to the union but not to this list, and on
 * a list entry that no payload declares.
 */
const SERVER_FRAME_KINDS: Record<ServerFrameKind, true> = {
  'question.result': true,
  'inline-command.snapshot': true,
  'work.status': true,
  'lid.work': true,
  ready: true,
  'history.replay.complete': true,
  'history.availability': true,
  'session-title': true,
  event: true,
  'transcript.reset': true,
  pong: true,
  error: true,
  lifecycle: true,
  'permission.context': true,
  'settings.snapshot': true,
  'settings.result': true,
  'agent-config.snapshot': true,
  'thread-goal.snapshot': true,
  'context-breakdown.snapshot': true,
  'tasks.snapshot': true,
  'workers.snapshot': true,
  'lease.snapshot': true,
  'task-control.result': true,
  'run-controls.snapshot': true,
  'run-control.result': true,
  'session-action.result': true,
  'accounts.snapshot': true,
  'account.result': true,
  'workspace-trust.snapshot': true,
  'workspace.trust.result': true,
  'diagnostics.snapshot': true,
  'diagnostics.facts': true,
  'remoteSettings.snapshot': true,
  'remoteSettings.result': true,
  'sessions.snapshot': true,
  'slash-catalog.snapshot': true,
  'generated-image-preview': true,
  'queued-prompts.snapshot': true,
  'prompt-recall.result': true,
  'prompt-force.result': true,
  'submit.result': true,
  'history.loadEarlier.result': true,
  'host.request': true,
  'workspace.handoff.result': true,
  'workspace.handoff.state': true,
  activity: true,
}

export function isServerFrameKind(value: unknown): value is ServerFrameKind {
  return typeof value === 'string' && Object.hasOwn(SERVER_FRAME_KINDS, value)
}

/* ------------------------------------------------------------------------- *
 * Transcript cache — the at-rest "instant session open" artifact
 * (docs/migration/specs/2026-07-14-instant-session-open-design.md — M1). NOT a
 * wire frame: a per-session cache main persists on eviction and the renderer
 * fetches by id over the read-only `previewSession` control-plane method to
 * render a dead session's transcript instantly, before any sidecar spawn. The
 * codec (distill / write / read / delete) lives in `app/main/transcriptCache.ts`;
 * this is only the shared shape the preload/renderer reference. Additive — no
 * PROTOCOL_VERSION bump (it is not a `ServerFrame`, so the on-wire vocabulary is
 * unchanged). `frames` holds only the distill allowlist: message `event` frames
 * + the truncation-boundary error frame — never `ready`, permission, or any
 * operational snapshot, so cache hydration can reach nothing but transcript state.
 */
/**
 * What a session RAN ON, for a pane that has no engine to ask.
 *
 * A preview reads a cache, and the cache's frames are conversation only: the
 * engine's `toSDKMessages` conversion keeps assistant/user turns and drops the
 * telemetry (verified 2026-07-28 against real caches — 1,615 assistant, 889
 * user, 0 result, 0 `permissionMode`). These facts are therefore captured at
 * WRITE time, from the source that still has them, rather than re-derived from
 * frames that no longer carry them.
 *
 * Every field is nullable and independently so: a cache may record a model but
 * no effort (an Anthropic session has no effort record at all). Null means the
 * source did not say, and the surface renders nothing rather than a zero.
 *
 * Non-secret scalars only. No field here is credential-bearing, and
 * `scanForSecrets` still runs over the whole artifact as defence in depth.
 */
export type TranscriptRunFacts = {
  /** The newest model the transcript records. */
  model: string | null
  /** The newest permission mode. May be an engine-internal mode (`auto`). */
  permissionMode: string | null
  /** The newest reasoning effort actually sent. Codex/GPT sessions only. */
  effort: string | null
  /** Context tokens at the newest turn that reported usage. */
  usedTokens: number | null
  /**
   * The context window for `model`. Preferably the one the engine RECORDED with
   * the run (`system`/`run_facts`); for a transcript written before that record
   * existed, resolved at write time by the engine's `getContextWindowForModel`
   * instead, since no other record states a window (the live donut's comes off a
   * `result` frame, which is never persisted). Null when the transcript named no
   * model, or the writer had no recorded window and no resolver — main's close
   * path is engine-free and deliberately has none. A cache is written with no
   * `runFacts` at all rather than with a null window, so the renderer's frame
   * fallback keeps the exact window a cached `result` still states.
   */
  contextWindow: number | null
  /** Rebuildable idle-time estimate from a real assistant response timestamp. */
  cacheExpiresAt?: number | null
}

export type TranscriptCacheHeader = {
  appSessionId: SessionId
  /** The transcript key (two-id bridge). null only for a never-ready session. */
  engineSessionId: string | null
  protocolVersion: typeof PROTOCOL_VERSION
  /** Stamped for diagnostics; reads gate on protocolVersion + guardVersion. */
  appVersion: string
  /** Guard-drift fast-path (the real guard is a read-time `scanForSecrets` re-scan). */
  guardVersion: number
  writtenAt: number
  /**
   * Additive and OPTIONAL: caches written before this field existed stay valid
   * and simply say nothing. They are refreshed opportunistically rather than
   * discarded, so no transcript is ever destroyed to gain a display detail.
   */
  runFacts?: TranscriptRunFacts
  /**
   * Independent expiry evidence when context facts are incomplete. Model pairing
   * keeps this display fact from replacing the frame-derived context fallback.
   */
  cacheObservation?: { model: string; expiresAt: number }
  /**
   * Which generation of run-facts derivation wrote `runFacts`. Absent on a
   * cache written before this field existed.
   *
   * Backfill discovery refreshes a cache whose version is behind the current
   * one. Keying on PRESENCE of `runFacts` instead was a silent bug: when a new
   * fact was added, every existing cache already had a `runFacts` object, so it
   * counted as done and kept the new fact null forever (`contextWindow`, which
   * shipped null on 30 of 44 live caches before this existed).
   */
  runFactsVersion?: number
}

export type TranscriptCache = {
  header: TranscriptCacheHeader
  frames: ServerFrame[]
}

/* ------------------------------------------------------------------------- *
 * Renderer-facing bridge surface (the preload allowlist, SECURITY-MINIMUM §2 R1)
 * ------------------------------------------------------------------------- */

/**
 * The ONLY API the preload exposes to the renderer. Fixed structured senders +
 * one subscribe. No generic `send(channel, payload)`, no `invoke`, no
 * renderer-controlled channel name. The renderer supplies payloads; the preload
 * owns the fixed internal channel names.
 *
 * This surface comprises:
 *  1. Direct Engine Commands (submit, abort, respondPermission, ping) - routed to the sidecar.
 *  2. Host-Level Operations (restart) - invokes fixed sidecar process control in Electron main.
 *  3. Attachment Operations (rendererReady, subscribe) - initializes preload-to-renderer bridging.
 */
export type OpenWorkspaceFileTarget =
  | 'default'
  | 'vscode'
  | 'zed'
  | 'cursor'
  | 'finder'
  | 'chrome'
  | 'safari'

export type SaveDiagnosticsResult = 'saved' | 'cancelled' | 'failed'

export type CatCodeBridge = {
  onMacFullscreenLayout?(listener: (layout: import('./fullscreenLayout.js').MacFullscreenLayout | null) => void): () => void
  exitMacFullscreen?(): void
  browserPaneSnapshot(): Promise<BrowserPaneSnapshot[]>
  onBrowserPane(callback: (event: BrowserPaneEvent) => void): () => void
  browserPaneCommand(input: BrowserPaneCommand): Promise<BrowserPaneCommandResult>
  reportBrowserPaneLayout(input: BrowserPaneLayout): void
  openExternalUrl(url: string): Promise<boolean>
  prepareFilePreview(appSessionId: SessionId, path: string, source?: FilePreviewSource, textWindow?: 'start' | 'end'): Promise<FilePreviewPrepareResult>
  prepareLocalhostPreview(appSessionId: SessionId, url: string): Promise<LocalhostPreviewResult>
  captureLocalhostPreview(id: string): Promise<void>
  navigateLocalhostPreview(id: string, routeKey: string, scroll: FilePreviewScroll): Promise<FilePreviewDescriptor | null>
  openBlockedPreviewNavigation(id: string, target: PreviewBrowserTarget): Promise<boolean>
  refreshFilePreview(id: string): Promise<FilePreviewDescriptor | null>
  readFilePreviewDocument(id: string, revision: number, request: FilePreviewDocumentRequest): Promise<FilePreviewDocumentResult>
  commitFilePreview(id: string, revision: number): Promise<boolean>
  releaseFilePreview(id: string): void
  subscribeFilePreview(callback: (event: FilePreviewEvent) => void): () => void
  readFilePreviewScroll(id: string, revision: number): Promise<FilePreviewScroll>
  restoreFilePreviewScroll(id: string, revision: number, scroll: FilePreviewScroll): Promise<void>
  getFilePreviewApplications(appSessionId: SessionId, path: string): Promise<FilePreviewApplications>
  chooseFilePreviewApplication(appSessionId: SessionId, path: string, target: OpenWorkspaceFileTarget): Promise<boolean>

  /** Stored projects may exist without a session. Paths are display-only;
   * creation and session launch accept only main-owned draft/project IDs. */
  listProjects(): Promise<import('./projects.js').DesktopProject[]>
  beginProjectDraft(): Promise<string>
  pickProjectFolder(draftId: string): Promise<import('./projects.js').ProjectFolderResult>
  createProject(input: import('./projects.js').CreateProjectInput): Promise<import('./projects.js').CreateProjectResult>
  cancelProjectDraft(draftId: string): Promise<void>
  createProjectSession(projectId: string): Promise<HostResult<SessionDescriptor>>
  lidClosed?: LidClosedBridge
  readScheduledTasks(): Promise<import('./scheduledTasks.js').ScheduledTasksSnapshot>
  readScheduledTaskOptions(request?: { refresh: true }): Promise<import('./scheduledTasks.js').ScheduledTaskOptions>
  scheduledTask(command: import('./scheduledTasks.js').ScheduledTaskCommand): Promise<import('./scheduledTasks.js').ScheduledTasksResult>
  /** Send one prompt to the addressed session. */
  submit(sessionId: SessionId, prompt: SubmitPrompt, options?: SubmitOptions): void
  /** Abort the named turn on the addressed session. */
  abort(sessionId: SessionId, requestId: string, reason?: string): void
  /** Answer a currently-pending permission request on the addressed session. */
  respondPermission(
    sessionId: SessionId,
    requestId: string,
    response: PermissionResponseInput,
  ): void
  /**
   * C2 — switch the addressed session's permission mode. Session-scoped only
   * (never persisted). The sidecar conditionally allows classifier-backed
   * `auto`; `bypassPermissions` is available directly in the app while the
   * engine's own bypass killswitch remains authoritative.
   * The updated `permission.context` snapshot frame is the acknowledgement.
   */
  setPermissionMode(sessionId: SessionId, mode: PermissionSetModeMode): void
  /** Resolve an engine-owned plan request with one of the shared approval options. */
  approvePlan(sessionId: SessionId, requestId: string, optionIndex: number): void
  /**
   * C5 (P4-20) — answer a pending `AskUserQuestion` request on the addressed
   * session. `requestId` is the engine-minted permission requestId (T5a); the
   * renderer authors ONLY option INDICES + the built-in "Other…" freeform text
   * (decisions/ASK-USER-QUESTION-ANSWER.md). The sidecar re-reads the gated
   * questions from the ENGINE, re-attaches its own option labels, and resolves
   * the request as an allow carrying the reconstructed answers. No renderer byte
   * becomes a question text or an option label. Decline is a `respondPermission`
   * deny, not a verb.
   */
  answerQuestions(
    sessionId: SessionId,
    requestId: string,
    answers: AskUserQuestionAnswer[],
  ): void
  /** Gated nonblocking questions. Selections are revalidated by the engine. */
  questionVerb?(sessionId: SessionId, verb: import('./nonblockingQuestions.js').QuestionVerb): void
  /**
   * Switch an account on the addressed pane. The sidecar re-resolves its
   * accountId against the live pool. No token crosses either way. The outcome
   * arrives as an
   * `account.result` frame echoing `requestId`, followed by an updated
   * `accounts.snapshot` when the pool changed.
   */
  accountVerb(sessionId: SessionId, verb: AccountSwitchMessage): void
  /** App-level account management; no chat session is needed. */
  manageAccount(verb: import('./accountControlWorker.js').AccountControlVerb): Promise<AccountResultFrame>
  /**
   * Delete a global Codex vault profile without borrowing a chat session as the
   * command carrier. Main validates the exact destructive verb and delegates the
   * write to a one-shot engine worker; no credential material crosses this API.
   */
  deleteAccount(verb: AccountDeleteMessage): Promise<AccountResultFrame>
  /**
   * Sign out one global Codex credential without borrowing a chat session as the
   * command carrier. Main validates the targeted generation and delegates the
   * transaction to a bounded one-shot engine worker; no credential material
   * crosses this API.
   */
  signOutAccount(verb: AccountLogoutMessage): Promise<AccountResultFrame>
  /**
   * P4-15 — accept trust for the addressed session's OWN cwd (the session-create
   * trust gate). The sidecar persists via the engine's `saveCurrentProjectConfig`
   * and re-broadcasts `workspace-trust.snapshot`; the outcome arrives as a
   * `workspace.trust.result` frame echoing `requestId`. HC1: no path crosses —
   * the sidecar trusts only its own spawn cwd. Decline is renderer-side (tab
   * close), not a verb.
   */
  workspaceTrustVerb(sessionId: SessionId, verb: WorkspaceTrustMessage): void
  /**
   * P4-8b — stop/kill a running task on the addressed session's sidecar (the
   * deferred worker-control action; primary case: a delegated `local_agent`
   * worker). The renderer authors ONLY the target `taskId` (a `TaskSnapshotItem.id`
   * already on the wire) + a `requestId`; the sidecar re-resolves it against the
   * LIVE `AppState.tasks` and dispatches the engine's OWN `stopTask` — no path, no
   * engine object, no token crosses. The outcome arrives as a `task-control.result`
   * frame echoing `requestId` (`ok:false` when the task was gone/terminal), and the
   * kill's store mutation drives the existing `tasks.snapshot` re-broadcast.
   *
   * The same channel carries `task.dismiss`, which retires a FINISHED worker row,
   * and `task.background`, which invokes the engine's terminal Ctrl+B operation
   * over the addressed session's live store.
   */
  startInlineCommand(sessionId: SessionId, input: Omit<InlineCommandStartMessage, 'type'>): boolean
  stopInlineCommand(sessionId: SessionId, input: Omit<InlineCommandStopMessage, 'type'>): boolean
  getInlineCommands(sessionId: SessionId): boolean
  getInstallationDiagnostics(sessionId: SessionId): Promise<boolean>
  taskControlVerb(sessionId: SessionId, verb: TaskControlVerbMessage): void
  /**
   * P4-24c — set one composer run-control (model / reasoning effort / fast) on the
   * addressed session's sidecar. The renderer authors ONLY a value/selection (a
   * model id from the sidecar-minted option list, an effort level string, or a
   * boolean) + a `requestId` for correlation; the sidecar re-validates and runs the
   * engine's OWN per-session setter (a LIVE change, no respawn), then re-broadcasts
   * `run-controls.snapshot`. The outcome arrives as a `run-control.result` frame.
   * No engine object, no path, no token crosses.
   */
  runControlVerb(sessionId: SessionId, verb: RunControlVerbMessage): void
  /**
   * Request a session-action verb on the addressed session's sidecar. The
   * renderer authors intent only; the sidecar re-validates and runs the engine's
   * own operation. Results echo `requestId`; targeted branch results carry the
   * trusted new engine session id. No engine object, path, or token crosses.
   */
  sessionActionVerb(sessionId: SessionId, verb: SessionActionVerbMessage): void
  /**
   * D1b — take back every message the addressed session has waiting for its
   * running response, the way `↑` pops queued commands back into the terminal's
   * composer. The renderer authors ONLY a `requestId`: there is no target, so
   * nothing selects which message (or whose) is taken. The sidecar removes them
   * from the engine's OWN command queue with its own main-thread-prompt filter,
   * and answers with a `prompt-recall.result` carrying what actually came back.
   * No engine object, no path, no token crosses.
   */
  recallPrompts(sessionId: SessionId, verb: PromptRecallMessage): void
  /**
   * Interrupt the running response only if `promptId` is still the oldest queued
   * prompt. The sidecar validates that engine-minted identity before aborting, so
   * a delayed or duplicate click cannot stop the queued turn after it starts.
   */
  forcePrompt(sessionId: SessionId, verb: PromptForceMessage): void
  /**
   * Read further back into the addressed session's transcript
   * (decisions/HISTORY-LOAD-EARLIER.md). The renderer authors ONLY a
   * `requestId`: there is no cursor, offset, count or path, so it cannot
   * influence how much is read or from where. The sidecar re-reads through the
   * engine's OWN display loader against the transcript it resolves from its own
   * session identity, emits whatever is missing as `replay: true` event frames,
   * and closes with a `history.loadEarlier.result`. One request per session may
   * be in flight; a second is refused at the sidecar, not queued.
   */
  loadEarlierHistory(
    sessionId: SessionId,
    verb: HistoryLoadEarlierMessage,
  ): void
  /** Ask for a fresh context breakdown; answered by a `context-breakdown.snapshot`. */
  contextBreakdownVerb(
    sessionId: SessionId,
    verb: ContextBreakdownVerbMessage,
  ): void
  /**
   * P4-13 — request a RemoteSettings verb (bridge toggle or direct-connect) on
   * the addressed session's sidecar. The outcome arrives as a
   * `remoteSettings.result` frame echoing `requestId`, followed by an updated
   * `remoteSettings.snapshot` when the bridge flag changed.
   */
  remoteSettingsVerb(sessionId: SessionId, verb: RemoteVerbMessage): void
  /**
   * P4-19 — write one editable core setting on the addressed session's sidecar.
   * The renderer names a `{ source, key, value }`; the sidecar re-validates all
   * three against the closed `EDITABLE_SETTINGS` allowlist and applies the write
   * through the engine's `SettingsUpdater`-under-lock form. The outcome arrives
   * as a `settings.result` frame echoing `requestId`, followed by an updated
   * `settings.snapshot` when the write landed.
   */
  settingsVerb(sessionId: SessionId, verb: SettingsVerbMessage): void
  /** Liveness ping; resolves as a `pong` server frame. */
  ping(sessionId: SessionId, nonce: string): void
  /**
   * Restart the addressed sidecar while retaining renderer attachment. This is a
   * fixed control-plane request: typed host failures are returned as data.
   */
  recoverHandoff(sessionId: SessionId, operationId: string, generation: string): Promise<HostResult<void>>
  restart(sessionId: SessionId): Promise<HostResult<void>>
  /**
   * Subscribe to server frames. Main delivers them in batches (one `ServerFrame[]`
   * per IPC message, perf F3); a single live frame arrives as a one-element array.
   * Returns an unsubscribe function.
   */
  subscribe(listener: (frames: ServerFrame[]) => void): () => void
  /**
   * Signal that the renderer has mounted and registered `subscribe`, so main can
   * replay any frames buffered before this point (F2). Must be called AFTER
   * `subscribe`, and again after every reload — main treats each call as a fresh
   * attach and replays the buffered frames (incl. the one-shot `ready` handshake
   * and the P1-0 probe) that would otherwise have been lost to a fire-and-forget
   * send.
   */
  rendererReady(): void
  /** Metadata-only receipt/apply/commit acknowledgement for a delivered frame. */
  deliveryAck(
    sessionId: SessionId,
    sequence: number,
    deliveryAttempt: number,
    streamEpoch: string,
    traceId: string,
    stage: import('./deliveryTrace.js').DeliveryAcknowledgement['stage'],
  ): void
  /** Records one completed React commit for the renderer health sampler. */
  recordRenderCommit(): void
  /** Fixed, bounded renderer fault signal; never a console/log forwarding API. */
  reportRendererFault(kind: 'javascript' | 'promise' | 'component', message: string): void
  /**
   * The one main-side consequence of the appearance preference
   * (`app/renderer/src/colorScheme.ts`).
   *
   * macOS picks a window's vibrancy material from the app's effective
   * `NSAppearance`, which is process-global and settable only from main
   * (`nativeTheme.themeSource`). A renderer that forces light while main still
   * says dark gets a white page over the dark blur, so the appearance and glass
   * mode cannot both be renderer-local the way glass alone could be. This is the
   * smallest message that closes that gap.
   *
   * IT CARRIES THE USER'S CHOICE, NOT THE APPEARANCE BEING PAINTED, and the
   * third value is the load-bearing one. `themeSource` is an override: set it to
   * `light` or `dark` and it supersedes the OS and pins the renderer's own
   * `prefers-color-scheme`, which is the query the `system` choice resolves
   * against. Sending the resolved value therefore froze "Match system" the first
   * time it was applied. `system` releases the override, and is exactly the
   * three-state machine Electron's own documentation describes.
   *
   * The weakest sender on this plane, by construction. Its whole vocabulary is
   * `'system' | 'light' | 'dark'` — a closed set re-validated in main, not a
   * colour, not a settings key, not a path. It starts nothing, addresses no
   * session, reaches no engine object, and never becomes sidecar vocabulary:
   * there is no inbound frame kind for it and the sidecar never learns the app
   * has an appearance. Main's only reaction is to assign
   * `nativeTheme.themeSource`.
   */
  setAppearance(scheme: 'system' | 'light' | 'dark'): void
  /** Persist the bounded glass preference so main can paint renderer-free gaps. */
  setGlassMode(enabled: boolean): void
  getNotificationPreferences(): Promise<NotificationPreferences>
  setNotificationPreferences(value: NotificationPreferences): Promise<NotificationPreferences>
  /** Retry a currently eligible failed turn, selected by its projected result ID. */
  retryTurn(sessionId: SessionId, resultId: string): Promise<import('./notificationNavigation.js').TurnRetryResult>
  reportNotificationRetryBlocked(sessionIds: readonly SessionId[]): void
  /**
   * Ask main's existing account-pool driver for one fresh global snapshot. This
   * has no payload, starts no session, and never becomes sidecar vocabulary.
   */
  refreshAccountsPool(): void
  /**
   * Ask main's existing analytics driver to rebuild the retained-usage snapshot.
   * This has no payload, starts no session, and never becomes sidecar vocabulary.
   */
  refreshUsageDashboard(): void
  /** Read configured agents and extensions without opening a chat session. */
  readSettingsInventory(projectCwd: string | null): Promise<SettingsInventoryReadResult>
  /** Select a project for Settings through a native directory picker, without a chat session. */
  pickSettingsProject(): Promise<{ cwd: string; name: string } | null>
  /** Persist one durable setting in its chosen scope without a chat session. */
  writeDurableSetting(projectCwd: string | null, verb: SettingsVerbMessage): Promise<SettingsWriteReadResult>
  /** Main-owned local diagnostics retrieval; the renderer never supplies a path. */
  openLogsFolder(): void
  saveDiagnosticsBundle(): Promise<SaveDiagnosticsResult>
  /**
   * Open a model-mentioned local file in the operating
   * system's associated application, or a specific chosen editor or file manager.
   * Main resolves the path against the host-owned session cwd and rejects
   * missing or non-file targets.
   */
  openWorkspaceFile(
    appSessionId: SessionId,
    path: string,
    target?: OpenWorkspaceFileTarget,
  ): Promise<boolean>
  /** Read whether the same file-opening policy accepts a target, without opening it. */
  getWorkspaceFileAvailability(appSessionId: SessionId, path: string): Promise<boolean>
  /** Distinguishes temporary host capacity from a file refused by the opening policy. */
  checkWorkspaceFileAvailability(appSessionId: SessionId, path: string): Promise<WorkspaceFileAvailabilityResult>
  /** Main-owned installed-app imagery; default file association uses the same file policy. */
  getExternalAppIcon(request: ExternalAppIconRequest): Promise<ExternalAppIcon>
  captureComputerWindow(request: ComputerWindowCaptureRequest): Promise<ComputerWindowCapture>
  openComputerCaptureSettings(): Promise<void>
  /**
   * Main owns the native chooser and keeps the chosen path private. Image
   * selections return bounded bytes; other files return opaque tokens.
   */
  pickAttachmentFile(
    appSessionId: SessionId,
  ): Promise<AttachmentFileSelection | null>
  /** Preload derives the native path; renderer-authored paths are never accepted. */
  dropAttachmentFile(appSessionId: SessionId, file: File): Promise<AttachmentFileSelection | null>

  /* ----------------------------------------------------------------------- *
   * Control plane (P3-3 — REGISTRY §6.1 / SECURITY-MINIMUM Addendum HC1–HC4).
   * Fixed per-method senders; the renderer never authors a cwd (it requests the
   * native picker, HC1) and never controls a channel name (HC3). Each returns a
   * typed `HostResult` — a failure crosses as data, never a thrown internal
   * error (HC2).
   * ----------------------------------------------------------------------- */

  /**
   * HC1 — request main's NATIVE directory picker. The renderer may request it,
   * never answer it: main returns a one-time `cwdToken` bound to the realpath the
   * user chose (feed it to `createSession`), or null (cancelled). The renderer
   * never sees the path itself — not a listing, not file contents, not even the
   * chosen string.
   */
  pickDirectory(activeSessionId?: SessionId | null): Promise<string | null>
  pickScheduledTaskDirectory(): Promise<string | null>
  /**
   * Create a fresh session rooted at the directory a prior `pickDirectory()`
   * token names. The renderer supplies a token + optional title — it CANNOT
   * author a cwd or a resume id (HC1/T8). To reopen a past session use
   * `restoreSession`, not this.
   */
  createSession(input: CreateSessionInput): Promise<HostResult<SessionDescriptor>>
  /** Create a new host-owned managed chat without a renderer-supplied path. */
  createManagedChat(): Promise<HostResult<SessionDescriptor>>
  /** Manual move: a native picker token, a known workspace ID, or null for Move back. */
  moveSession(appSessionId: SessionId, destination: string | null | import('./projects.js').KnownWorkspace): Promise<HostResult<SessionDescriptor>>
  readProjectRoutes(): Promise<ProjectRouteSnapshot[]>
  readRoutingStorageHealth(): Promise<RoutingStorageHealth>
  inspectRoutingStorage(): Promise<HostResult<void>>
  revalidateRoutingStorage(): Promise<RoutingStorageHealth>
  resolveProjectRoute(command: ProjectRouteCommand): Promise<HostResult<void>>
  getSessionFolderState(appSessionId: SessionId): Promise<HostResult<'available' | 'missing'>>
  recreateManagedChatFolder(appSessionId: SessionId): Promise<HostResult<SessionDescriptor>>
  openSessionFolder(appSessionId: SessionId): Promise<HostResult<void>>
  copySessionFolderPath(appSessionId: SessionId): Promise<HostResult<void>>
  /** Restore a registry row's session by id (registry-mediated; HC2). */
  restoreSession(appSessionId: SessionId): Promise<HostResult<SessionDescriptor>>
  /**
   * Create a FRESH session in an existing workspace named by a REGISTRY id (#15).
   * The renderer passes only a representative session id already rooted at that
   * workspace; the host re-derives + re-validates the cwd from its OWN registry
   * (exactly like `restoreSession`) and spawns a new session there with NO resume.
   * The renderer never authors a cwd (HC1/T8) — this is the per-workspace "+".
   */
  createSessionInWorkspace(
    appSessionId: SessionId,
  ): Promise<HostResult<SessionDescriptor>>
  /** Read local Git branches from a host-owned session workspace. */
  listWorkspaceBranches(appSessionId: SessionId): Promise<HostResult<WorkspaceBranches>>
  listWorkspaceBranches(appSessionId: SessionId, purpose: 'readout'): Promise<HostResult<WorkspaceBranchObservation>>
  /** Switch checkout and start a fresh session on the selected local branch. */
  switchWorkspaceBranch(
    appSessionId: SessionId,
    branch: string,
  ): Promise<SwitchWorkspaceBranchResult>
  /**
   * Instant session open (M2) — fetch a dead session's cached transcript by id,
   * read-only, WITHOUT spawning a sidecar. Modeled exactly on `restoreSession`:
   * id-only, rate/size-guarded, fixed channel. Main validates the id against the
   * host's restorable roster (`host.canPreview`) BEFORE touching disk, then reads
   * the size-bounded, schema-validated, secret-re-scanned cache; a missing /
   * corrupt / non-restorable id resolves to `null` (the no-cache fallback). The
   * cache carries only transcript-bearing frames, so nothing but transcript state
   * is reachable from it. See the instant-session-open design (M2 + Security delta).
   */
  previewSession(appSessionId: SessionId): Promise<TranscriptCache | null>
  /** Graceful close; the row is kept restorable. */
  closeSession(appSessionId: SessionId): Promise<HostResult<void>>
  /**
   * PEER-SESSIONS §6 — set or clear this session's "do not let peers reopen me"
   * standing decision, the user's ONE control over the ruling that a peer
   * message may wake a closed session. HC3 fixed sender, modelled on
   * `closeSession`: a session id and a boolean, nothing else. The renderer
   * authors no path and no rule, and only the user can clear it — no peer, and
   * no reopen, does.
   *
   * Durable host state, so it survives close, park, restore and relaunch, and an
   * unknown id answers `session_not_found` (HC2) rather than reporting a success
   * that persisted nothing.
   */
  setPeerWakeBlocked(
    appSessionId: SessionId,
    blocked: boolean,
  ): Promise<HostResult<void>>
  /** Snapshot of live ∪ restorable sessions. */
  listSessions(): Promise<SessionDescriptor[]>
  /**
   * F2 — the cold-launch sessions-catalog baseline: the global engine-history
   * enumeration a sidecar last persisted to disk, read WITHOUT a live session so
   * the Sessions page shows the operator's real terminal history at startup (when
   * every registry row is merely restorable and nobody has emitted a
   * `sessions.snapshot` frame yet). Read-only, id-less, HC3 fixed-sender — main
   * reads its own registry-dir cache, size-bounds + schema-validates it fail-
   * closed, and returns the parsed snapshot or `null` (missing / corrupt cache).
   * Any live `sessions.snapshot` supersedes this baseline in the renderer.
   */
  readSessionsCatalog(): Promise<SessionsCatalogSnapshot | null>
  /**
   * SESSIONS-UNIFICATION (operator ruling 2026-07-20) — open a terminal-created
   * session (a transcript with no desktop registry row) as a real desktop
   * session, by its ENGINE session id. The renderer authors NO cwd or path
   * (HC1): it passes only the engine id; main validates it (strict UUID shape),
   * resolves the cwd from the sidecar-written baseline cache (engine-derived,
   * never renderer-supplied), and spawns a resume through the SAME machinery
   * `restoreSession` uses. An id already open in the app returns that row
   * (switch, no re-spawn); an id absent from the cache or with an empty recorded
   * cwd fails closed with a typed error the renderer renders honestly. HC3 fixed
   * sender. This is the load-bearing half of the unified-sessions ruling — the
   * companion to `restoreSession` for sessions the app never tracked.
   */
  openHistorySession(
    engineSessionId: string,
  ): Promise<HostResult<SessionDescriptor>>
  /**
   * P4-35 (operator ruling 2026-07-30) — write text to a file the USER chooses.
   * The app's only file sink, and the mirror of `pickDirectory`: the renderer may
   * REQUEST main's native save dialog, never answer it. It supplies the text plus
   * a name SUGGESTION and cannot express a destination (HC1 — `SaveTextInput` has
   * no path field); main sanitizes the suggestion to a basename, asks the user,
   * writes, and returns whether a file was written. The chosen path never crosses
   * back. `ok: true, saved: false` is a dismissed dialog, not a failure.
   *
   * Bounded by `MAX_SAVE_TEXT_BYTES`, its own cap — see `limits.ts` for why this
   * channel does not ride `MAX_FRAME_BYTES` and why that cap is unchanged.
   */
  saveTextToFile(input: SaveTextInput): Promise<SaveTextResult>
  /**
   * Subscribe to the host's row-change stream (the session list is a projection
   * of this, never a poll loop). Returns an unsubscribe function.
   */
  subscribeHost(listener: (event: HostEvent) => void): () => void
  /**
   * DEV preload bundle only. One-way renderer→main debug-state report; stripped
   * from packaged preload builds, and main registers the receiver only under
   * CATCODE_DEBUG_STATE=1.
   */
  reportDebugShellState?: (snapshot: DebugRendererSnapshot) => void
}

/**
 * Renderer-supplied submit options. `goalSnapshot` is intentionally `unknown`
 * on the renderer side — it is validated (and re-typed to the real `ThreadGoal`)
 * at the sidecar boundary via `parseThreadGoal`, never trusted by shape here
 * (SECURITY-MINIMUM T4).
 */
export type SubmitOptions = {
  composer?: boolean
  /** Context selection only; the receiver validates against engine history. */
  observedProposal?: { messageUuid: string; text: string } | null
  isMeta?: boolean
  goalSnapshot?: unknown
  /**
   * An opaque main-issued non-image file selection. Main resolves it to an
   * internal `@` mention and strips this renderer-authored token before the
   * sidecar.
   */
  fileAttachmentToken?: string
  /**
   * The renderer's own correlation id for THIS submit, answered exactly once by
   * a {@link SubmitResultFrame} carrying it back. See that frame for why the
   * renderer cannot correlate without one.
   *
   * Renderer-authored, so it is bounded (`MAX_TEXT_FIELD_CHARS`) and validated
   * at the sidecar like every other renderer-minted id. It authorizes nothing:
   * it names no target, and the only thing it can reach is the renderer's own
   * retained copy of the message it sent.
   */
  submitId?: string
}

export type SubmitPrompt = AppSubmitPrompt

/**
 * Renderer-supplied permission response. The renderer may confirm or deny a
 * prompt the engine raised; it may NOT author a different command inside an
 * allow (SECURITY-MINIMUM T6) nor author permission rules (SECURITY-MINIMUM
 * T6b). "Always allow" is expressed as a SELECTION among the engine-minted
 * `permission_suggestions` on the pending request (`applySuggestions`), never
 * as renderer-authored update objects. All constraints are enforced at the
 * sidecar (decisions/PERMISSION-BOUNDARY.md C1).
 */
export type PermissionResponseInput =
  | {
      behavior: 'allow'
      updatedInput?: Record<string, unknown>
      /** Human qualification of this approval, never an executable input rewrite. */
      acceptFeedback?: string
      /**
       * "Always allow": indices into THIS request's engine-minted
       * `permission_suggestions`. The sidecar validates every index against
       * the pending request and re-attaches the engine's own update objects
       * as `updatedPermissions`; the renderer cannot author rule content.
       * Absent or empty = allow once.
       */
      applySuggestions?: number[]
    }
  | {
      behavior: 'deny'
      message: string
      /** Explicit comment, even if its text matches the legacy plain-deny message. */
      interrupt?: false
    }
