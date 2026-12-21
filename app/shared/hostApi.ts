import type { UsageCollectionResult } from './usageDashboard.js'

import type { SettingsInventory } from './settingsInventoryWorker.js'
import type { ProjectRouteSnapshot, RoutingStorageHealth } from './projectRouting.js'
import type { DesktopProject } from './projects.js'
/**
 * The host control-plane contract (D1 — `decisions/REGISTRY.md` §6.1; trust zone
 * — `decisions/SECURITY-MINIMUM.md` Addendum 2026-07-04, T8 / HC1–HC4).
 *
 * This is the typed seam DR-4 requires: the app's session control plane, designed
 * ONCE as a host API, not ad hoc. Its methods —
 * `createSession / restoreSession / closeSession / listSessions / subscribe` —
 * run in Electron main (the host plane), never cross into a sidecar as frames,
 * and mint engine processes. In v1 the window is client #1 of this API (a direct
 * call, not a wire frame); when a remote client exists the same surface gains a
 * wire encoding (the DR-4 watch-item — `PROTOCOL-ENVELOPE.md` E-3 / §9). Zero new
 * socket frame types are added here.
 *
 * These types live in `app/shared/` beside the wire protocol because they cross
 * the main↔renderer boundary via preload (same as the frame protocol crosses
 * main↔sidecar). They are pure data — no `electron`, no engine, no supervisor
 * import — so both sides typecheck in isolation.
 *
 * **Union separation (F3 §3, normative):** `HostErrorCode` below and the
 * transport-plane `ErrorFrame['code']` in `protocol.ts` are DELIBERATELY separate
 * unions and must never be merged. The same underlying state (a dead session)
 * surfaces as `session_disconnected` on a frame *send* and `session_not_found` on
 * a `restoreSession` of a reaped row — one is transport, one is control-plane;
 * conflating them erases which layer failed.
 */

import type {
  AccountsSnapshot,
  AccountLoginProvider,
  OAuthLoginProgress,
  SessionId,
  SessionsCatalogSnapshot,
} from './protocol.js'
import type { SessionBinding } from './sessionBinding.js'

export type WorkspaceFileAvailabilityResult = 'available' | 'missing' | 'busy'

/* ------------------------------------------------------------------------- *
 * Requests / responses (REGISTRY.md §6.1)
 * ------------------------------------------------------------------------- */

/**
 * Create (or restore) a session — the INTERNAL (main→host) request. `cwd` and
 * `resumeEngineSessionId` and `forked` are MAIN-supplied, never
 * renderer-authored (HC1/T8):
 * `cwd` is a realpath main resolved from a native-picker token, a registry row,
 * or the engine-written sessions catalog; `resumeEngineSessionId` is only ever
 * set by `restoreSession` from a registry row or main's catalog-backed history
 * open. The host re-validates `cwd` regardless of origin (defense in depth). The
 * renderer's create surface is the separate `CreateSessionInput` (a picker token
 * + a title), which cannot express these trusted fields — see
 * `CatCodeBridge.createSession`.
 */
export type CreateSessionRequest = {
  /** Session root. Host re-validates (realpath / exists / isDirectory) — HC1. */
  cwd: string
  /** Host-owned scheduled-run controls; renderer create input cannot carry these. */
  model?: string
  effort?: string
  permissionMode?: 'default' | 'auto'
  /** Present ⇒ restore, not a fresh spawn (REGISTRY.md R3). Main-set only. */
  resumeEngineSessionId?: string
  /** Display only; length-capped by the host (`MAX_SESSION_TITLE_CHARS`). */
  title?: string
  /**
   * Trusted branch provenance supplied by main. Additive control-plane state,
   * never renderer-authored and never sent as a protocol frame.
   */
  forked?: boolean
  /** Main-owned association; omitted means an ordinary project session. */
  binding?: SessionBinding
  /** Host-only stable address used when rehydrating an owned history record. */
  appSessionId?: SessionId
}

/**
 * The RENDERER-facing create input (HC1). The renderer never names a path: it
 * obtains a one-time `cwdToken` from `pickDirectory()` (main's native dialog) and
 * hands it back here. Main resolves the token to a realpath it minted; an unknown
 * or already-consumed token is rejected. There is deliberately NO `cwd` and NO
 * `resumeEngineSessionId` — a compromised renderer can neither author a
 * filesystem path nor forge a resume (restore is only `restoreSession(id)`).
 */
export type CreateSessionInput = {
  /** A one-time directory token from `pickDirectory()`. */
  cwdToken: string
  /** Display only; length-capped by the host. */
  title?: string
}

/** Bounded, main-authored display metadata. Never accepted as renderer input. */
export type WorkspaceMoveDisplay = {
  id: string
  phase: 'moving' | 'arrived' | 'failed' | 'stopped'
  /** Agent jump execution summary from the durable host record. */
  continuation?: 'waiting' | 'dispatched' | 'finished'
  completion?: 'blocked' | 'checking' | 'review'
  recoveryGeneration?: string
  target: { kind: 'project' | 'chat'; name: string; path: string | null; displayPath?: string }
  transitionId?: string
  afterFrameId?: string | null
  toolUseId?: string
  replacedNotice?: string
  bypassUnavailable?: true
  agentJump?: true
}

/** Live view of a session — the registry row projected with its live status. */
export type SessionDescriptor = {
  appSessionId: SessionId
  /** null until the ready frame arrives (the two-id bridge, REGISTRY.md §2). */
  engineSessionId: string | null
  cwd: string
  /** Explicit association. Absent only in old external fixtures; host always sets it. */
  binding?: SessionBinding
  moving?: boolean
  /** The live choice works, but its durable account affinity still needs saving. */
  accountSelectionUnsaved?: boolean
  workspaceMove?: WorkspaceMoveDisplay | null
  canMoveBack?: boolean
  /** Persisted move seams, ordered as the conversation crossed contexts. */
  contextTransitions?: Array<{
    id: string
    afterFrameId: string | null
    cwd: string
    binding: SessionBinding
  }>
  title: string | null
  /**
   * The session's peer NAME (PEER-SESSIONS §2), or null for a row that predates
   * the field and has not been spawned since — every LIVE session has one,
   * because the spawn path allocates it.
   *
   * On the descriptor, not only in the registry, because the sidebar row and its
   * menu must RENDER from state: a name the renderer could not read would make
   * "Message Bear" and the row subtitle guesswork. Additive control-plane
   * descriptor field, not a wire frame, so no `protocol.ts` version bump (the
   * `lastMessageSentAt` / `titleUpdatedAt` precedent).
   *
   * OPTIONAL, unlike `forked` / `parked`, and deliberately so for now: the host
   * always sets it (`descriptorFromRow`), but many descriptor FIXTURES under
   * `app/main` and `app/renderer` build the type by hand, and a required field
   * would have made this control-plane change edit every one of those files,
   * none of which owns anything in it. Readers use `descriptor.name ?? null`. Tighten to required in
   * the wave that touches those surfaces anyway.
   */
  name?: string | null
  /**
   * The `appSessionId` of the session that created this one, when an agent did
   * (PEER-SESSIONS §2), or null for a user-created session.
   *
   * An ID, deliberately NEVER a name, and no resolved creator name is offered
   * beside it. Names are reused after a reap; ids are not, so a name baked into
   * a descriptor would outlive the row it came from and quietly start pointing
   * at a different session. Readers resolve the id against the sessions they can
   * see and render a creator they cannot find as gone.
   *
   * On the descriptor because the renderer derives the "Bear, created by Alex"
   * seam row from `name` and this (PEER-SESSIONS §6) and may not read the
   * registry itself. Additive control-plane descriptor field, not a wire frame,
   * so no `protocol.ts` version bump. Optional for the same fixture reason as
   * `name` above; the host always sets it, and readers use `?? null`.
   */
  createdBy?: string | null
  /**
   * The user's standing "do not let peers reopen this session" answer
   * (PEER-SESSIONS §6). False for every row that has not been blocked.
   *
   * Here for the same reason `name` is: without it the row menu would be a
   * write-only toggle that cannot show its own state. Additive control-plane
   * descriptor field, not a wire frame. Optional for the same fixture reason as
   * `name` above; the host always sets it, and readers test `=== true`.
   */
  peerWakeBlocked?: boolean
  /**
   * When a peer last created or woke this session, or null if none ever has. An
   * opaque token, compared only for equality: the renderer marks the tab until it
   * has shown the user this exact value. Additive control-plane descriptor field,
   * not a wire frame. Optional for the same fixture reason as `name` above.
   */
  peerOpenedAt?: number | null
  /**
   * Main-supplied branch provenance, persisted by the host registry. Additive
   * control-plane descriptor state, not a wire frame.
   */
  forked: boolean
  /**
   * Wall-clock at which `title` last CHANGED, or null when it never has (also the
   * value for rows persisted before the field existed). Read together with the
   * sessions catalog's `capturedAtMs` (`protocol.ts`) to decide whether the app's
   * own title or the engine transcript's recorded title is the NEWER intent
   * (`app/renderer/src/sessionsCatalogState.ts` `pickTitle`) — without it a
   * terminal `/rename`, which writes only the transcript, could never reach a row
   * the app had already opened. Additive control-plane descriptor field — not a
   * wire frame, so no `protocol.ts` version bump (the `lastMessageSentAt`
   * precedent below).
   */
  titleUpdatedAt: number | null
  /**
   * Live process/transport view. `restorable` is set when no process is live.
   * For a DEAD session the status carries the row's shutdown marking — a
   * crash-marked row (sidecar died without a graceful close, REGISTRY §4.4)
   * surfaces `disconnected`, a clean close surfaces `exited` — so a crash and a
   * close are distinguishable without a new field (P3-5b kill/close parity; the
   * minimal-extension route per the C3 extend-host-vs-change-UI precedent).
   */
  status: 'spawning' | 'ready' | 'disconnected' | 'exited'
  /** Registry row + transcript both present (the row can be re-spawned). */
  restorable: boolean
  /**
   * This dead row's engine was RECLAIMED on purpose (IDLE-PARK), not lost.
   *
   * `status` cannot carry it: a park must project `disconnected` + `restorable`
   * so `foldTabMembership` keeps the tab, which is byte-identical to a crash.
   * IDLE-PARK §11 rejected this field to keep the renderer provably unaware park
   * exists — but the 2026-08-05 ruling WITHDREW that goal ("a park must not
   * present as a failure"), and without a descriptor signal the four
   * descriptor-derived surfaces (Sessions page, ⌘K palette, sidebar row,
   * debug export) went on calling an intentional reclaim `crashed` (§1b).
   *
   * False for every live row, so a restore in flight is never "parked". Pairs
   * with `restorable`: a session parked before it ever ran a turn has no
   * transcript and can never come back, and reads as dead rather than resting
   * (§1c). Additive control-plane field, not a wire frame — no `protocol.ts`
   * version bump (the `lastMessageSentAt` / `titleUpdatedAt` precedent).
   */
  parked: boolean
  createdAt: number
  lastAttachedAt: number
  /**
   * Wall-clock of the last MESSAGE SENT this session (a turn actually ran), or
   * null if none. The Sidebar's row order reads THIS, falling back to
   * `createdAt` when null — NOT `lastAttachedAt`, which every attach/open bumps
   * (the CC-2 bug; see `app/renderer/src/sidebarState.ts` deferred spec + the
   * registry's `markMessageSent`). Additive control-plane descriptor field — not
   * a wire frame, so no `protocol.ts` version bump.
   */
  lastMessageSentAt: number | null
}

/**
 * The control-plane error vocabulary. SEPARATE union from the transport
 * `ErrorFrame['code']` (F3 §3 — never merge).
 */
export type HostErrorCode =
  /** HC1 validation failed (not a dir / not absolute / vanished). */
  | 'invalid_cwd'
  /** Id not in live map ∪ registry (HC2). */
  | 'session_not_found'
  /** The requested control action must wait for an in-progress operation. */
  | 'session_busy'
  /** `MAX_LIVE_SESSIONS` or the spawn rate cap hit (HC4). */
  | 'session_limit'
  /** Sidecar process failed to start / never sent a valid ready frame. */
  | 'spawn_failed'
  /** Registry file unwritable — sessions still work, persistence degrades. */
  | 'registry_unavailable'
  /**
   * The row exists and the caller may name it, but no restore can reach it.
   *
   * Deliberately NOT `session_not_found`, and that separation is the whole
   * point of the code. A caller that cannot restore a session has to know
   * whether waiting would help: `session_not_found` covers both an id nobody
   * holds AND a row whose spawn is already in flight, so the peer plane reads
   * it as "already restoring, wait for ready" and sits through the full wake
   * timeout. For a settled `disconnected` process that readiness never comes:
   * nothing reconnects a lost socket, and only a user-driven restart in place
   * clears the state. One code that means "stop waiting, this one is stuck".
   */
  | 'session_unreachable'
  | 'bypass_unavailable'
  /**
   * A close tried to stop the engine and could not confirm that it stopped, so
   * it may still be running. A close that refuses before trying to stop uses
   * `session_unreachable` instead, so the user can be told why nothing stopped.
   */
  | 'stop_unconfirmed'
  /** Git branch inspection or a safe checkout was refused. */
  | 'branch_unavailable'
  | 'managed_storage_missing'
  | 'managed_storage_invalid'

/** Local branches for a host-validated session workspace. */
export type WorkspaceBranchObservation = {
  current: string | null
  detached?: string
  recordedBranch?: string | null
}

export type WorkspaceBranches = WorkspaceBranchObservation & {
  branches: string[]
  dirty: boolean
  occupied?: Record<string, string>
  otherChats?: Array<{ appSessionId: SessionId; title: string }>
}

/** A failed spawn can follow a successful checkout, so callers must know it moved. */
export type SwitchWorkspaceBranchResult =
  | HostResult<SessionDescriptor>
  | { ok: false; branchChanged: true; error: HostError }

/** A typed host failure — never a bare thrown string (REGISTRY.md §6.1). */
export type HostError = {
  code: HostErrorCode
  message: string
}

/**
 * Every host method returns this discriminated result (or void-on-ok for
 * `closeSession`), so a failure is a typed value the caller pattern-matches —
 * never an exception carrying internal state across the boundary (HC2).
 */
export type HostResult<T> = { ok: true; value: T } | { ok: false; error: HostError }

export const MAX_ATTACHMENT_SOURCE_IMAGE_BYTES = 25 * 1024 * 1024

export type AttachmentImageMediaType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/gif'
  | 'image/webp'

export type AttachmentFileTokenSelection = {
  kind: 'file'
  name: string
  token: string
}

/**
 * A file chosen in main's native dialog. Images cross as bounded bytes so the
 * renderer can use its normal image-paste pipeline. Every other file stays an
 * opaque, session-bound token whose resolved path remains in main until submit.
 */
export type AttachmentFileSelection =
  | AttachmentFileTokenSelection
  | {
      kind: 'image'
      name: string
      mediaType: AttachmentImageMediaType
      bytes: Uint8Array
    }
  | {
      kind: 'error'
      message: string
    }

/* ------------------------------------------------------------------------- *
 * P4-35 — the file sink (operator ruling 2026-07-30)
 * ------------------------------------------------------------------------- */

/**
 * Why `saveTextToFile` fails, as a THIRD union — deliberately neither
 * `HostErrorCode` nor `ErrorFrame['code']`, for the same reason those two are
 * separate (F3 §3, above). This is not a session control-plane call: it names no
 * session, touches no registry row, mints no process, and reaches no host method.
 * Adding `invalid_name`/`write_failed` to `HostErrorCode` would put a
 * file-sink outcome into the vocabulary a `createSession`/`restoreSession` caller
 * pattern-matches, which erases which plane failed exactly as merging the other
 * two would.
 */
export type SaveTextErrorCode =
  /** The suggested name sanitized to nothing usable (HC1 — see the sanitizer). */
  | 'invalid_name'
  /** Text absent, not a string, or past `MAX_SAVE_TEXT_BYTES`. */
  | 'invalid_text'
  /** The user chose a destination and the write itself failed. */
  | 'write_failed'

/**
 * The outcome of a save. `ok: true, saved: false` is the user DISMISSING the
 * native dialog — a normal outcome, not a failure, so the caller can stay silent
 * instead of reporting an error the user caused on purpose.
 *
 * HC1: there is no path anywhere in this type. The renderer learns whether a file
 * was written, never where. It already knows the directory it cannot name, because
 * the user picked it in main's own dialog.
 */
export type SaveTextResult =
  | { ok: true; saved: boolean }
  | { ok: false; error: { code: SaveTextErrorCode; message: string } }

/**
 * A save REQUEST as the renderer may express it (HC1). There is deliberately no
 * `path` and no `directory`: the renderer offers the text plus a name SUGGESTION,
 * and main decides the destination by asking the user. `suggestedName` is treated
 * as hostile — main reduces it to a basename and never joins it to a directory
 * itself (`sanitizeSaveFileName`).
 */
export type SaveTextInput = {
  text: string
  suggestedName: string
}

/** Read-only, session-independent settings catalogs for a known workspace. */
export type SettingsInventoryReadResult =
  | { ok: true; inventory: SettingsInventory }
  | { ok: false; error: { code: 'invalid_project' | 'unavailable'; message: string } }

export type SettingsWriteReadResult =
  | { ok: true; message: string }
  | { ok: false; error: { code: 'invalid_project' | 'invalid_write' | 'unavailable'; message: string } }

/* ------------------------------------------------------------------------- *
 * HostEvent — the row-change stream (REGISTRY.md §6.1)
 * ------------------------------------------------------------------------- */

/**
 * Row-level change notifications derived from supervisor events. The renderer's
 * session list is a PROJECTION of this stream, never a poll loop:
 *  - `session-added`   — a new row exists (create / restore).
 *  - `session-status`  — a live row's status changed (spawning→ready→…exited).
 *  - `session-removed` — a row left the live∪restorable set (reaped).
 *  - `sessions-catalog` — the global cross-workspace sessions catalog (engine
 *    transcript history) refreshed. Catalog owner decision #4 (shape (b),
 *    `docs/migration/decisions/CATALOG-OWNERSHIP.md`): main re-spawns a
 *    disposable engine-graph worker on a timer, which enumerates the catalog off
 *    any sidecar; main delivers the accepted snapshot to the renderer here.
 *    Read-only OUTBOUND display metadata (C3 precedent) — NOT a roster row and
 *    NOT a renderer-authored write; carries no session descriptor. `secretGuard`
 *    ran on it at the worker and again at main's parse boundary.
 *  - `accounts-pool` — the global account pool (Codex + Anthropic) refreshed.
 *    Accounts owner (`docs/migration/decisions/ACCOUNTS-OWNERSHIP.md`): the pool
 *    is process-GLOBAL vault state with no session input, so main re-spawns a
 *    disposable engine-graph worker on a timer exactly as it does for the
 *    catalog, and delivers the accepted snapshot here. This is what lets the
 *    Accounts page show live usage with NO session open. Read-only OUTBOUND and
 *    ALREADY redacted (no token, no vault path by construction); `secretGuard`
 *    ran on it at the worker and again at main's parse boundary. The event never
 *    carries a renderer-authored write. A successful session-independent profile
 *    deletion causes main to emit the worker's freshly redacted pool here.
 *  - `usage-dashboard` carries the independently validated usage worker result.
 *    Success and failure are explicit; the renderer retains the last successful
 *    snapshot with its original UTC cutoff. See USAGE-DASHBOARD.md.
 *
 * The first three carry the full descriptor (except `removed`, which carries only
 * the id) so a subscriber can update without a follow-up read.
 */
export type HostEvent =
  | { type: 'notification-open'; appSessionId: SessionId; accounts: boolean }
  // `newPeer` is live creation only, never a restore or part of a roster snapshot.
  | { type: 'session-added'; session: SessionDescriptor; newPeer?: true }
  | { type: 'session-status'; session: SessionDescriptor }
  | { type: 'session-removed'; appSessionId: SessionId }
  | { type: 'sessions-catalog'; catalog: SessionsCatalogSnapshot }
  | { type: 'accounts-pool'; pool: AccountsSnapshot }
  | { type: 'account-oauth'; provider: AccountLoginProvider; progress: OAuthLoginProgress | null }
  | { type: 'usage-dashboard'; result: UsageCollectionResult }
  | { type: 'usage-dashboard-loading' }
  | { type: 'project-routing'; appSessionId: SessionId; snapshot: ProjectRouteSnapshot | null }
  | { type: 'routing-storage-health'; health: RoutingStorageHealth }
  | { type: 'projects'; projects: DesktopProject[] }

/* ------------------------------------------------------------------------- *
 * Bounds (HC4 + title cap)
 * ------------------------------------------------------------------------- */

/**
 * Concurrency cap (HC4): at most this many engine processes live at once —
 * `createSession` refuses beyond it with `session_limit`. Under the N-process
 * model each live session is a real sidecar, so this is the standing-fleet half
 * of HC4's fork-bomb defense (the rate cap below is the burst half).
 *
 * Deliberately SEPARATE from the registry's `MAX_REGISTRY_SESSIONS` row bound,
 * which it was fused with until 2026-07-26. That bound is a file-growth
 * backstop over live + closed-but-restorable rows and had to be raised to stop
 * browsing from evicting restorable sessions; this one bounds *processes* and
 * must not move with it. Value unchanged (32) across that split — the effective
 * live limit is exactly what it has always been.
 */
export const MAX_LIVE_SESSIONS = 32

/**
 * Spawn rate cap (HC4): at most this many `createSession` spawns per
 * `SPAWN_RATE_WINDOW_MS`, extending T7's flood posture to process creation so a
 * compromised renderer cannot fork-bomb the machine. Paired with
 * `MAX_LIVE_SESSIONS`; either breach → `session_limit`.
 */
export const MAX_SPAWNS_PER_WINDOW = 8
export const SPAWN_RATE_WINDOW_MS = 10_000

/** Max `title` length the host will store (display-only, length-capped §6.1). */
export const MAX_SESSION_TITLE_CHARS = 200

/**
 * The typed host API surface. The renderer reaches it only through main
 * (preload exposes fixed senders per method — HC3); a daemon (v2) would call the
 * same interface directly.
 */
export type HostApi = {
  createSession(req: CreateSessionRequest): Promise<HostResult<SessionDescriptor>>
  createManagedChat(): Promise<HostResult<SessionDescriptor>>
  getSessionFolderState(appSessionId: SessionId): Promise<HostResult<'available' | 'missing'>>
  recreateManagedChatFolder(appSessionId: SessionId): Promise<HostResult<SessionDescriptor>>
  restoreSession(appSessionId: SessionId): Promise<HostResult<SessionDescriptor>>
  /**
   * Create a FRESH session in an existing workspace, named by a REGISTRY id (a
   * representative session already rooted at that workspace's cwd) — the
   * per-workspace "+" (#15). The renderer authors NO path: the host looks the id
   * up in its OWN registry, RE-VALIDATES the row's cwd (realpath / exists /
   * isDirectory — never trusting a stale row), and spawns a brand-new session
   * there with NO resume (a new `appSessionId`, no `resumeEngineSessionId`). The
   * cwd is sourced from the registry exactly as `restoreSession` sources it, so a
   * compromised renderer can neither author nor smuggle a filesystem path
   * (HC1/T8). Unlike restore this needs neither a transcript nor an
   * engineSessionId on the row.
   */
  createSessionInWorkspace(
    appSessionId: SessionId,
  ): Promise<HostResult<SessionDescriptor>>
  closeSession(appSessionId: SessionId): Promise<HostResult<void>>
  /**
   * Set or clear this row's "do not let peers reopen this session" flag
   * (PEER-SESSIONS §6) — the user's one control over the ruling that a peer
   * message may wake a closed session. Renderer-facing: the sidebar row menu
   * reaches it through one fixed preload sender (HC3, the `closeSession`
   * precedent), and it takes a session id and a boolean, nothing else. No
   * sidecar surface: no frame carries it and no peer can clear it.
   *
   * Durable (a registry field), so it survives close, park, restore and
   * relaunch. An unknown id is `session_not_found` (HC2), never a silent
   * success — a toggle that reports OK while persisting nothing is how a
   * write-only control lies to the user.
   */
  setPeerWakeBlocked(
    appSessionId: SessionId,
    blocked: boolean,
  ): Promise<HostResult<void>>
  listSessions(): SessionDescriptor[]
  /**
   * IDLE-PARK §1c — may this row's engine session id be resumed if its live
   * process is reclaimed? Unlike `canPreview`, this deliberately permits a live
   * row: the park driver asks before it sends a reclaim request. The host owns
   * this read because it alone knows both transcript existence and this-run
   * resume-failure verdicts.
   */
  canResume(appSessionId: SessionId): boolean
  /**
   * IS-A — read-only restorability gate for the transcript-cache preview path.
   * True only for a not-live row with a non-null engineSessionId (the descriptor's
   * `restorable`); main calls it before reading a cache off disk.
   */
  canPreview(appSessionId: SessionId): boolean
  subscribe(cb: (event: HostEvent) => void): () => void
}
