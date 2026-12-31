import { isFocusedBashJobs } from '../shared/focusedBashJobs.js'
import { isToolActivity } from '../../src/app-runtime/toolActivityContract.js'
/**
 * Sidecar supervisor — the window-independent host module (D6 pin 2 /
 * DIRECTION-REVIEW DR-1).
 *
 * This module has ZERO `electron` imports. It is a plain Node module that
 * Electron main *calls*; the window is client #1 of its spawn/attach/registry
 * API, not its owner. That is what turns the eventual always-on milestone
 * (GOAL_PLAN.md:75) into an *attach* against this same host module rather than a
 * Phase-3 rewrite — a daemon (or a phone) can drive the same API.
 *
 * It uses Node's `child_process` (not `Bun.spawn`), because Electron main runs
 * under Node, not Bun. The child it spawns IS Bun (the engine sidecar).
 *
 * Structured for N sessions from the start (P0-4 N-process verdict): the
 * registry is a `Map<sessionId, SidecarRecord>`. P1-0 spawns exactly one, but
 * adding the Nth is a `.set`, not a rewrite.
 *
 * The IPC channel is a Unix-domain socket (D6 pin 1) — a socket FILE, not stdio
 * and not a child-IPC pipe (both parent-bound). The supervisor allocates the
 * socket path, tells the sidecar where to bind (env), and connects to it.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { connect, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { encodeFrame, FrameDecoder } from '../shared/framing.js'
import { sidecarEnvironment } from '../shared/sidecarEnvironment.js'
import {
  MAX_FRAME_BYTES,
  MAX_QUESTION_REPLY_FRAME_BYTES,
  MAX_QUESTION_REPLY_BYTES_PER_WINDOW,
  MAX_QUEUED_PROMPTS,
  MAX_QUEUED_PROMPT_PREVIEW_CHARS,
  MAX_TEXT_FIELD_CHARS,
  MAX_LARGE_SUBMIT_BYTES_PER_WINDOW,
  MAX_OUTBOUND_FRAME_BYTES,
  MAX_PENDING_HOST_INPUT_BYTES,
  MAX_PENDING_SESSION_INPUT_BYTES,
  MAX_SUBMIT_FRAME_BYTES,
  PARKED_EXIT_CODE,
  RATE_WINDOW_MS,
} from '../shared/limits.js'
import { isImageSubmitPrompt, validateSubmitPromptBudget } from '../shared/submitBudget.js'
import { isBrowserVerb } from '../shared/browserPane.js'
import { MAX_BROWSER_RESULT_BYTES, MAX_BROWSER_RESULT_BYTES_PER_WINDOW } from '../shared/limits.js'
import {
  isServerFrameKind,
  PROTOCOL_VERSION,
  type ClientFrame,
  type ReadyFrame,
  type ServerFrame,
  type SessionId,
  type SidecarClientMessage,
} from '../shared/protocol.js'
import {
  parseOperationalRecord,
  type OperationalEvent,
  type OperationalFields,
  type OperationalLogLevel,
  type OperationalRecord,
} from '../shared/operationalLog.js'
import { isDeliveryStage, isSafeDeliveryIdentifier, type DeliveryTrace, type SidecarDeliveryStageRecord } from '../shared/deliveryTrace.js'
import type { SessionBinding } from '../shared/sessionBinding.js'
import type { UnusableProviders } from '../shared/newChatFallback.js'
import type { RelocationControls } from '../../src/utils/sessionRelocationState.js'

export type SupervisorOptions = {
  startupTimeoutMs?: number
  /** Transport factory override for isolated lifecycle tests. */
  connectSocket?: (path: string) => Socket
  /**
   * Grace period before a closed socket is reported as `disconnected`, so an
   * ordinary process exit is not first announced as a transport failure
   * (`reportSocketLoss`). Defaults to 250 ms; tests inject a small value.
   */
  disconnectSettleMs?: number
  /**
   * Grace period between the polite SIGTERM and the SIGKILL that guarantees the
   * child is actually gone. The sidecar routes SIGTERM to an async `exitCleanly`
   * (`app/sidecar/index.ts`), so a stalled transcript-lease release or a blocked
   * event loop leaves a child that never exits. Defaults to 2 s; tests inject a
   * small value.
   */
  killGraceMs?: number
  /**
   * How to launch the sidecar. In dev this is `bun run <sidecar entry>`; in a
   * packaged app it is the `--compile`d standalone binary. Injected so the
   * supervisor stays runtime-agnostic and testable.
   */
  sidecarCommand: string
  sidecarArgs?: string[]
  /** Extra env for the sidecar (e.g. the P1-0 probe flag). */
  sidecarEnv?: Record<string, string>
  /**
   * Boot cwd for the sidecar. This must match the session-config cwd because
   * engine project identity is initialized from process.cwd().
   */
  sidecarCwd?: string
  /** Main-owned display metadata, resolved from the saved project folder. */
  projectNameForCwd?: (cwd: string) => string | undefined
  /**
   * Directory for per-session socket files. Defaults to a private random temp
   * dir; callers supplying one own its access-control policy.
   */
  socketDir?: string
  /** Structured logger. */
  log?: (line: string) => void
  /** Dedicated sanitized descriptor records. Raw stderr never enters this path. */
  onOperationalRecord?: (record: OperationalRecord) => void
  /** Sidecar-originated causal evidence from FD 3; raw frame data never enters. */
  onDeliveryTraceRecord?: (record: SidecarDeliveryStageRecord) => void
  /** Closed lifecycle events emitted without string-prefix parsing. */
  onOperationalEvent?: (input: {
    event: OperationalEvent
    level: OperationalLogLevel
    appSessionId?: string
    fields?: OperationalFields
  }) => void
}

/** Lifecycle state of a managed sidecar. */
export type SidecarStatus =
  | 'spawning'
  | 'connecting'
  | 'ready'
  | 'disconnected' // socket closed but child may still be alive (F13)
  | 'failed' // launch/connect failed; not usable (F7/F12)
  | 'exited'

/** One managed sidecar. The registry maps sessionId → this. */
type SidecarRecord = {
  terminationStarted?: boolean
  startupTimer?: ReturnType<typeof setTimeout>
  sessionId: SessionId
  /** Process-instance authority; never derived from reusable operating-system ids. */
  generation: string
  child: ChildProcess
  socketPath: string
  socket: Socket | null
  decoder: FrameDecoder
  status: SidecarStatus
  /** Spawn config to re-apply on restart (per-session cwd + resume id). */
  config?: SpawnConfig
  operationalBuffer: string
  browserRequests?: Map<string, number>
}

export type SupervisorEvent =
  | { type: 'frame'; sessionId: SessionId; frame: ServerFrame }
  | { type: 'status'; sessionId: SessionId; status: SidecarStatus }
  | { type: 'exit'; sessionId: SessionId; code: number | null; signal: string | null }

/**
 * Per-session spawn config (REGISTRY.md §6.1 / §7 item 2). Handed to the sidecar
 * via env — `CATCODE_SIDECAR_CWD` and the optional
 * `CATCODE_SIDECAR_RESUME_SESSION_ID` — exactly like the P1-0
 * `CATCODE_SIDECAR_SESSION_ID` env. This is **main/host-owned input, never
 * renderer input** (SECURITY-MINIMUM T8/HC1): validation-at-API is P3-3's job,
 * but the sidecar still fail-closes on a missing/non-directory cwd.
 */
export type SpawnConfig = {
  /**
   * Session root. Also becomes the child process's actual spawn cwd, because the
   * engine derives project identity from `process.cwd()` at boot
   * (`src/bootstrap/state.ts` getInitialState → `originalCwd`/`projectRoot`).
   */
  cwd: string
  /**
   * When present, session construction resumes THIS engine session through the
   * engine's real resume machinery (not a fresh mint) — REGISTRY.md R3. The
   * sidecar's ready frame then echoes this id as `engineSessionId`.
   */
  resumeEngineSessionId?: string
  /** Reuse a zero-turn engine id without invoking conversation resume. */
  freshEngineSessionId?: string
  /**
   * PEER-SESSIONS §2 / HOST-REQUEST-PLANE §5 — the peer identity and run
   * defaults for this session, carried as five additive env keys beside the cwd.
   *
   * The spawn environment is the ONLY contact main has with a sidecar before its
   * socket is up, and the sidecar needs all of this at construction: its own name
   * and its creator go into the system prompt, which is fixed when the controller
   * is built. So these ride here rather than as a frame. They are the same trust
   * class as `cwd` — main/host-owned input, never renderer-authored — which is
   * what the amended SECURITY-MINIMUM addendum names.
   *
   * **THE ABSENT VALUE IS THE EMPTY STRING, NOT AN UNSET KEY.** Every one of the
   * five is written on every spawn, empty when the field below is undefined,
   * because the spawn env inherits main's own environment and a key left unset
   * would be inherited from it — letting a process outside main name a session
   * (the `CATCODE_SIDECAR_RESUME_SESSION_ID` precedent, same object, same
   * reason). So a READER must test for `''`, not for presence: a sidecar that
   * treats `''` as a real value boots believing it is called the empty string,
   * was created by the empty string, and should run the empty-string model.
   */
  /** This session's own name, allocated by the host against the registry. */
  name?: string
  /** The creating session's `appSessionId`. An id, never a name. */
  createdBy?: string
  /** The creating session's name — a LABEL for prompt text, not an address. */
  createdByName?: string
  /** Model and reasoning effort the created session starts on (PEER-SESSIONS R7). */
  model?: string | null
  /** Host-owned saved account IDs, never credential material. */
  accountSelection?: import('../shared/sessionAccountSelection.js').SessionAccountSelection
  effort?: string
  /** Host-restored session mode; empty when no mode is supplied. */
  permissionMode?: RelocationControls['mode']
  /** Mode to return to when a relocated Plan session exits Plan. */
  prePlanMode?: RelocationControls['prePlanMode']
  /** Selected Fast state from the session's live run controls. */
  fastMode?: boolean
  /** An explicit relocation selection outranks the older transcript model. */
  preferSpawnModel?: boolean
  /** Providers with no working account, for a new chat on the saved model. */
  unusableProviders?: UnusableProviders
  /** Host-validated session association, available before engine bootstrap. */
  binding?: SessionBinding
  /** Trusted main-owned conversation branch provenance. */
  forked?: boolean
  /** Host-owned notice persisted when an absent managed folder is recreated. */
  recreatedFolderNotice?: boolean
}

export type SendFailureCode =
  | 'session_not_found'
  | 'session_not_ready'
  | 'session_disconnected'

export class SidecarSendError extends Error {
  readonly code: SendFailureCode | 'bad_request'
  readonly retryable: boolean

  constructor(code: SendFailureCode | 'bad_request', message: string) {
    super(message)
    this.name = 'SidecarSendError'
    this.code = code
    this.retryable = code === 'session_not_ready'
  }
}

export function isSidecarSendError(error: unknown): error is SidecarSendError {
  return error instanceof SidecarSendError
}

export class SidecarSupervisor {
  private shutdownPromise?: Promise<{ confirmed: boolean; unresolvedSessionIds: string[] }>
  private readonly registry = new Map<SessionId, SidecarRecord>()
  // Raw kills stay invisible to listSessions, but their children remain owned
  // until exit so a later explicit stop can still confirm them.
  private readonly terminating = new Map<SessionId, Set<SidecarRecord>>()
  private readonly stopping = new Map<SessionId, Set<SidecarRecord>>()
  private largeSendWindowStart = 0
  private largeSendBytes = 0
  private browserSendWindowStart = 0
  private browserSendBytes = 0
  private questionSendWindowStart = 0
  private questionSendBytes = 0
  private readonly listeners = new Set<(event: SupervisorEvent) => void>()
  private readonly options: Required<Pick<SupervisorOptions, 'sidecarCommand'>> &
    SupervisorOptions
  private readonly socketDir: string
  private readonly log: (line: string) => void

  private operational(
    event: OperationalEvent,
    level: OperationalLogLevel,
    appSessionId?: string,
    fields: OperationalFields = {},
  ): void {
    this.options.onOperationalEvent?.({ event, level, ...(appSessionId ? { appSessionId } : {}), fields })
  }

  /** Monotonic counter → short, collision-free socket filenames. */
  private socketSeq = 0

  /**
   * Terminal once `shutdown()` has run. A supervisor is never reused after
   * teardown (main nulls it and `ensureHost` builds a fresh one on reactivate),
   * so this only ever catches a spawn that was ALREADY IN FLIGHT when the window
   * closed — the fire-and-forget primary-session create, which awaits the
   * registry launch gate and can resume after `shutdownAll()`. Without it that
   * continuation spawns an unreachable sidecar into a torn-down supervisor,
   * outliving the window it was supposed to die with (D6).
   */
  private closed = false

  /**
   * Pending `reportSocketLoss` settles. Held so teardown can drop them: a timer
   * that fired after `shutdown()` would emit a `disconnected` for a session the
   * supervisor no longer manages.
   */
  private readonly disconnectTimers = new Set<ReturnType<typeof setTimeout>>()

  /**
   * How long a socket close waits to see whether the child was simply exiting
   * (`reportSocketLoss`). Long enough to cover the observed few-millisecond gap
   * between FIN and reap with headroom, short enough that a genuine drop with a
   * living child is still reported promptly. Injectable so tests need no wall
   * clock.
   */
  private readonly disconnectSettleMs: number

  /** Grace period before a SIGTERMed sidecar is force-killed (`terminateChild`). */
  private readonly killGraceMs: number

  constructor(options: SupervisorOptions) {
    this.options = options
    this.disconnectSettleMs = options.disconnectSettleMs ?? 250
    this.killGraceMs = options.killGraceMs ?? 2_000
    // A Unix-domain socket path is bounded by the platform's `sun_path` (104
    // bytes on Darwin, 108 on Linux). The macOS `$TMPDIR` (/var/folders/…) plus
    // a UUID filename overflows it, so use a short random `/tmp/cc-*` directory
    // and short per-session filenames. The old predictable PID directory was
    // pre-creatable by another local user, turning its socket into an unauthenticated
    // control channel. The registry still keys sessions by the real sessionId;
    // the socket name is an internal handle only.
    if (options.socketDir) {
      // This is an explicit host/test override. Never chmod an existing caller
      // path here: it could be a shared directory such as `/tmp`.
      this.socketDir = options.socketDir
      if (!existsSync(this.socketDir)) {
        mkdirSync(this.socketDir, { recursive: true, mode: 0o700 })
      }
    } else {
      this.socketDir = createPrivateSocketDir()
    }
    this.log = options.log ?? (line => process.stderr.write(`${line}\n`))
  }

  /** Bounded NDJSON decode for the dedicated sidecar diagnostics descriptor. */
  private consumeOperationalRecords(record: SidecarRecord, text: string): void {
    record.operationalBuffer += text
    if (record.operationalBuffer.length > 64 * 1024) {
      record.operationalBuffer = ''
      this.log(`[supervisor] dropped oversized operational diagnostics for ${record.sessionId}`)
      // This is the one site where sidecar records provably vanish. A dev stderr
      // line does not survive into the export, so the loss has to be stated in
      // the record stream itself or the bundle will claim coverage it lost.
      this.operational('log.coverage.incomplete', 'error', record.sessionId, {
        source: 'sidecar',
        reason: 'buffer_overflow',
        expected: false,
      })
      return
    }
    const lines = record.operationalBuffer.split('\n')
    record.operationalBuffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.length === 0) continue
      try {
        const value = JSON.parse(line)
        const traceRecord = parseSidecarDeliveryStageRecord(value)
        if (traceRecord) {
          if (traceRecord.sessionId !== record.sessionId) {
            this.log(`[supervisor] dropped invalid delivery trace for ${record.sessionId}`)
            continue
          }
          this.options.onDeliveryTraceRecord?.(traceRecord)
          continue
        }
        const parsed = parseOperationalRecord(value)
        if (!parsed || parsed.process !== 'sidecar' || parsed.appSessionId !== record.sessionId) {
          this.log(`[supervisor] dropped invalid operational record for ${record.sessionId}`)
          continue
        }
        this.options.onOperationalRecord?.(parsed)
      } catch {
        this.log(`[supervisor] dropped malformed operational record for ${record.sessionId}`)
      }
    }
  }

  /** Max Unix-domain socket path length (`sun_path`) for this platform. */
  private get maxSocketPathBytes(): number {
    return process.platform === 'linux' ? 108 : 104
  }

  /** Subscribe to all supervisor events (frames, status, exits). */
  subscribe(listener: (event: SupervisorEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Spawn a new sidecar for a session and connect to its socket. Returns once
   * the child is launched; readiness is signalled asynchronously via a `status`
   * event (and the sidecar's own `app.ready` frame).
   *
   * `config` (REGISTRY.md §7 item 2): the caller-chosen working directory and an
   * optional engine session to resume. Absent (P1-0/probe callers), the
   * supervisor's `sidecarCwd` option is used and no resume is requested.
   */
  spawnSession(sessionId: SessionId = randomUUID(), config?: SpawnConfig): SessionId {
    // Throwing (rather than returning) matches the other refusals here; the
    // host's spawn already converts a synchronous throw into a typed
    // `spawn_failed` and cleans up the row it just wrote (`host.ts` spawn).
    if (this.closed) {
      throw new Error('supervisor has shut down; refusing to spawn')
    }
    if (this.registry.has(sessionId) || this.terminating.get(sessionId)?.size) {
      throw new Error(`session ${sessionId} already exists`)
    }
    // Per-session cwd wins over the supervisor-wide default; it must be both the
    // child's spawn cwd AND the env the sidecar validates, because the engine's
    // project identity is initialized from process.cwd() at boot.
    const spawnCwd = config?.cwd ?? this.options.sidecarCwd

    // Short internal socket filename (not the UUID sessionId) to stay under the
    // platform `sun_path` limit. Fail loudly here if it would overflow rather
    // than let the sidecar throw a cryptic "Failed to listen".
    const socketPath = join(this.socketDir, `s${this.socketSeq++}.sock`)
    if (Buffer.byteLength(socketPath) >= this.maxSocketPathBytes) {
      throw new Error(
        `socket path too long (${Buffer.byteLength(socketPath)} ≥ ${this.maxSocketPathBytes}): ${socketPath}. ` +
          'Pass a shorter socketDir.',
      )
    }
    // A stale socket file from a crashed prior run would block bind.
    if (existsSync(socketPath)) {
      rmSync(socketPath, { force: true })
    }

    const generation = globalThis.crypto.randomUUID()
    const env = sidecarEnvironment(this.options.sidecarEnv)
    const child = spawn(this.options.sidecarCommand, this.options.sidecarArgs ?? [], {
      // FD 3 is a separate NDJSON diagnostics stream. stdout/stderr deliberately
      // stay inherited for development and are never persisted wholesale.
      stdio: ['ignore', 'inherit', 'inherit', 'pipe'],
      // Actual spawn cwd: the engine reads process.cwd() at boot for project
      // identity (src/bootstrap/state.ts getInitialState → originalCwd), so the
      // child must actually start here — the env alone is not enough.
      cwd: spawnCwd,
      env: {
        ...env,
        CATCODE_SIDECAR_SOCKET: socketPath,
        CATCODE_SIDECAR_SESSION_ID: sessionId,
        CATCODE_SIDECAR_GENERATION: generation,
        // Host-owned inputs (T8/HC1). Only set the cwd env when we have one so
        // the sidecar's own missing-cwd guard still fires for misconfigured
        // callers. The resume id rides env only when a resume was requested.
        ...(spawnCwd !== undefined ? { CATCODE_SIDECAR_CWD: spawnCwd } : {}),
        CATCODE_SIDECAR_PROJECT_NAME: spawnCwd !== undefined && config?.binding?.kind !== 'managed'
          ? this.options.projectNameForCwd?.(spawnCwd) ?? ''
          : '',
        ...(config?.resumeEngineSessionId !== undefined
          ? { CATCODE_SIDECAR_RESUME_SESSION_ID: config.resumeEngineSessionId }
          : { CATCODE_SIDECAR_RESUME_SESSION_ID: '' }),
        CATCODE_SIDECAR_FRESH_SESSION_ID: config?.freshEngineSessionId ?? '',
        // PEER-SESSIONS §2/§5 — same host-owned trust class as the cwd above.
        // Each key is written UNCONDITIONALLY, empty when the host had no value,
        // exactly as the resume id above is. The env spread at the top of this
        // object inherits main's own environment, so a key merely left unset
        // would be inherited: a `CATCODE_SIDECAR_NAME` in the parent process
        // would silently name every session that was not given one, which is a
        // process outside main authoring identity the amended SECURITY-MINIMUM
        // addendum says only main may author. Empty means unset, and a reader
        // must treat it that way.
        CATCODE_SIDECAR_NAME: config?.name ?? '',
        CATCODE_SIDECAR_CREATED_BY: config?.createdBy ?? '',
        CATCODE_SIDECAR_CREATED_BY_NAME: config?.createdByName ?? '',
        CATCODE_SIDECAR_MODEL: config?.model ?? '',
        CATCODE_SIDECAR_ACCOUNT_SELECTION: JSON.stringify(config?.accountSelection ?? {}),
        CATCODE_SIDECAR_EFFORT: config?.effort ?? '',
        CATCODE_SIDECAR_PERMISSION_MODE: config?.permissionMode ?? '',
        CATCODE_SIDECAR_PRE_PLAN_MODE: config?.prePlanMode ?? '',
        CATCODE_SIDECAR_FAST_MODE: config?.fastMode === undefined ? '' : config.fastMode ? '1' : '0',
        CATCODE_SIDECAR_PREFER_SPAWN_MODEL: config?.preferSpawnModel === true ? '1' : '',
        CATCODE_SIDECAR_UNUSABLE_PROVIDERS: config?.unusableProviders ? JSON.stringify(config.unusableProviders) : '',
        CATCODE_SESSION_BINDING_JSON: JSON.stringify(config?.binding ?? { kind: 'project' }),
        CATCODE_SESSION_FORKED: config?.forked === true ? 'true' : 'false',
        CATCODE_SESSION_RECREATED_FOLDER: config?.recreatedFolderNotice === true ? 'true' : 'false',
        CATCODE_OPERATIONAL_FD: '3',
        CATCODE_OPERATIONAL_LAUNCH_ID: process.env.CATCODE_OPERATIONAL_LAUNCH_ID ?? '',
      },
    })
    this.operational('sidecar.spawn.started', 'info', sessionId, { pid: child.pid ?? 0 })

    const record: SidecarRecord = {
      sessionId,
      generation,
      child,
      socketPath,
      socket: null,
      // Outbound = trusted engine output; use the large sanity cap so a big but
      // valid SDK event (image/tool result) is not rejected (F3).
      decoder: new FrameDecoder(MAX_OUTBOUND_FRAME_BYTES),
      status: 'spawning',
      // Retained so restartSession re-roots the fresh engine process in the same
      // cwd and re-resumes the same engine session (REGISTRY.md §2: a restarted
      // engine re-announces its engineSessionId in its new ready frame).
      ...(config ? { config } : {}),
      operationalBuffer: '',
    }
    this.registry.set(sessionId, record)
    record.startupTimer = setTimeout(() => {
      if (this.registry.get(sessionId) !== record || record.status === 'ready' || record.status === 'exited') return
      this.setStatus(record, 'failed')
      record.socket?.destroy()
      this.terminateChild(record)
    }, this.options.startupTimeoutMs ?? 10_000)

    const operational = child.stdio[3]
    if (operational) {
      operational.on('data', chunk => this.consumeOperationalRecords(record, String(chunk)))
      operational.on('error', () => {
        this.log(`[supervisor] operational descriptor closed for ${sessionId}`)
      })
    }

    // F7 — a spawn error (e.g. ENOENT: bun not on PATH, missing packaged binary)
    // emits an 'error' event; without a listener Node treats it as unhandled and
    // can terminate Electron main. Handle it as a session failure instead.
    child.on('error', error => {
      clearTimeout(record.startupTimer)
      this.log(`[supervisor] sidecar ${sessionId} spawn error: ${error.message}`)
      this.operational('sidecar.spawn.failed', 'error', sessionId, { reason: 'spawn_error' })
      this.setStatus(record, 'failed')
    })

    child.on('exit', (code, signal) => {
      clearTimeout(record.startupTimer)
      this.cleanupSocketFile(record)
      // F11 — only report the exit if this record is still the registered one.
      // After a restart, the OLD child's async exit must not mark the live
      // replacement dead.
      if (this.registry.get(sessionId) !== record) {
        return
      }
      this.emit({ type: 'exit', sessionId, code, signal })
      // A host-initiated idle park is a DESIGNED exit that happens to be
      // non-zero: the sidecar self-exits with `PARKED_EXIT_CODE` precisely so
      // the host can classify it without a socket frame (`app/host/host.ts`
      // `markParked`, IDLE-PARK.md §2). Judging expectedness on `code === 0`
      // alone therefore filed every park as an unexplained failure, which is
      // what made "did an engine ever actually crash" unanswerable from a log
      // window in which all 11 abnormal exits were parks.
      const parked = code === PARKED_EXIT_CODE
      const cleanExit = code === 0 || parked
      this.operational('sidecar.exit', cleanExit ? 'info' : 'error', sessionId, {
        ...(code === null ? {} : { exitCode: code }),
        ...(signal === null ? {} : { signal }),
        expected: cleanExit,
      })
      // Only claim lost coverage when there is evidence of it. A leftover buffer
      // means a partial NDJSON record was cut off mid-write; an abnormal exit means
      // the stream ended abnormally. A clean exit with an empty buffer lost
      // nothing, and reporting it anyway pinned the export's coverage verdict to
      // "incomplete" for every ordinary session close. A park closes its stream
      // as deliberately as a zero exit does, so it belongs on the same side of
      // this test: it was reporting one false `log.coverage.incomplete` per park.
      const truncatedRecord = record.operationalBuffer.length > 0
      if (truncatedRecord || !cleanExit) {
        this.operational('log.coverage.incomplete', cleanExit ? 'warn' : 'error', sessionId, {
          source: 'sidecar',
          reason: truncatedRecord ? 'stream_closed_mid_record' : 'stream_closed_on_abnormal_exit',
          expected: false,
        })
      }
      this.setStatus(record, 'exited')
      // Crash isolation: one sidecar dying does not touch the others. Restart
      // is left to the caller's policy (the app owns restart cadence).
    })

    // The sidecar creates the socket file after it boots; poll-connect until it
    // exists, then attach.
    this.connectWhenReady(record)
    return sessionId
  }

  /** Emit a status change only if it actually changed and the record is current. */
  private setStatus(record: SidecarRecord, status: SidecarStatus): void {
    if (this.registry.get(record.sessionId) !== record) return
    if (record.status === status) return
    record.status = status
    this.emit({ type: 'status', sessionId: record.sessionId, status })
  }

  /** Send an allowlisted client message to a session's sidecar. */
  send(sessionId: SessionId, message: SidecarClientMessage): void {
    const record = this.registry.get(sessionId)
    if (!record) {
      // §7: this message is forwarded verbatim into a user-facing toast, so it
      // carries no session id. Main logs the id alongside it on stderr.
      throw new SidecarSendError(
        'session_not_found',
        'That session is no longer available.',
      )
    }
    if (!record.socket || record.status !== 'ready') {
      const code = sendFailureCodeForStatus(record.status)
      throw new SidecarSendError(
        code,
        code === 'session_not_ready'
          ? 'That session is still starting. Try again in a moment.'
          : 'That session is not connected.',
      )
    }
    const frame: ClientFrame = {
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      message,
    }
    const imageSubmit = message.type === 'app.submit' && isImageSubmitPrompt(message.prompt)
    if (message.type === 'app.submit') {
      const problem = validateSubmitPromptBudget(message.prompt)
      if (problem) throw new SidecarSendError('bad_request', problem)
      if (Buffer.byteLength(JSON.stringify({ ...frame, message: { ...message, prompt: '' } })) > MAX_FRAME_BYTES) {
        throw new SidecarSendError('bad_request', 'This request is too large to send.')
      }
    }
    const encoded = encodeFrame(frame)
    const payloadBytes = encoded.byteLength - 4
    const questionReply = message.type === 'askUserQuestion.reply'
    const browserResult = message.type === 'host.result' &&
      (record.browserRequests?.get(message.requestId) ?? 0) > Date.now()
    if (payloadBytes > (browserResult ? MAX_BROWSER_RESULT_BYTES : questionReply ? MAX_QUESTION_REPLY_FRAME_BYTES : imageSubmit ? MAX_SUBMIT_FRAME_BYTES : MAX_FRAME_BYTES)) {
      throw new SidecarSendError('bad_request', 'That message is too large to send. Shorten it and try again.')
    }
    // write(false) already accepted the bytes. Admission must happen BEFORE
    // writing, and must include all sessions sharing this host.
    const pending = [...this.registry.values()].reduce(
      (total, session) => total + (session.socket?.writableLength ?? 0), 0,
    )
    if (record.socket.writableLength + encoded.byteLength > MAX_PENDING_SESSION_INPUT_BYTES ||
        pending + encoded.byteLength > MAX_PENDING_HOST_INPUT_BYTES) {
      throw new SidecarSendError('bad_request', 'Messages are still being sent. Wait a moment and try again.')
    }
    if (browserResult) {
      const now = Date.now()
      if (now < this.browserSendWindowStart || now - this.browserSendWindowStart >= RATE_WINDOW_MS) {
        this.browserSendWindowStart = now
        this.browserSendBytes = 0
      }
      if (this.browserSendBytes + payloadBytes > MAX_BROWSER_RESULT_BYTES_PER_WINDOW) {
        throw new SidecarSendError('bad_request', 'Browser images are being sent too quickly. Wait a moment and try again.')
      }
      this.browserSendBytes += payloadBytes
    } else if (questionReply) {
      const now = Date.now()
      if (now < this.questionSendWindowStart || now - this.questionSendWindowStart >= RATE_WINDOW_MS) {
        this.questionSendWindowStart = now
        this.questionSendBytes = 0
      }
      if (this.questionSendBytes + payloadBytes > MAX_QUESTION_REPLY_BYTES_PER_WINDOW) {
        throw new SidecarSendError('bad_request', 'Too many requests at once. Wait a moment and try again.')
      }
      this.questionSendBytes += payloadBytes
    } else if (payloadBytes > MAX_FRAME_BYTES) {
      const now = Date.now()
      if (now < this.largeSendWindowStart || now - this.largeSendWindowStart >= RATE_WINDOW_MS) {
        this.largeSendWindowStart = now
        this.largeSendBytes = 0
      }
      if (this.largeSendBytes + payloadBytes > MAX_LARGE_SUBMIT_BYTES_PER_WINDOW) {
        throw new SidecarSendError('bad_request', 'Images are being sent too quickly. Wait a moment and try again.')
      }
      this.largeSendBytes += payloadBytes
    }
    record.socket.write(encoded)
    if (message.type === 'host.result') record.browserRequests?.delete(message.requestId)
  }

  /** Kill and deregister one session's sidecar. */
  killSession(sessionId: SessionId): void {
    const record = this.registry.get(sessionId)
    if (!record) return
    record.socket?.destroy()
    clearTimeout(record.startupTimer)
    this.terminateChild(record)
    if (record.child.pid === undefined || record.child.exitCode !== null || record.child.signalCode !== null) {
      this.cleanupSocketFile(record)
    } else {
      record.child.once('exit', () => this.cleanupSocketFile(record))
    }
    this.registry.delete(sessionId)
  }

  /** Confirm exit of captured children, not socket closure or a reusable PID. */
  async stopSession(sessionId: SessionId, timeoutMs = this.killGraceMs + 1_000): Promise<boolean> {
    const current = this.registry.get(sessionId)
    if (current) this.trackTerminatingChild(current)
    const records = this.terminating.get(sessionId)
    if (!records || records.size === 0) return true
    this.stopping.set(sessionId, records)
    const results = await Promise.all([...records].map(record => {
      const child = record.child
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        records.delete(record)
        if (this.registry.get(sessionId) === record) this.killSession(sessionId)
        return Promise.resolve(true)
      }
      return new Promise<boolean>(resolve => {
        const finish = (confirmed: boolean) => {
          clearTimeout(timer)
          child.off('exit', exited)
          resolve(confirmed)
        }
        const exited = () => finish(true)
        const timer = setTimeout(() => finish(false), timeoutMs)
        child.once('exit', exited)
        if (this.registry.get(sessionId) === record) this.killSession(sessionId)
        else this.terminateChild(record)
      })
    }))
    if (this.terminating.get(sessionId) === records && records.size === 0) this.terminating.delete(sessionId)
    if (this.stopping.get(sessionId) === records && records.size === 0) this.stopping.delete(sessionId)
    // A concurrent spawn is not part of this stop. Do not kill it, or let the
    // caller mark its session clean based on the previous generation's exit.
    return results.every(Boolean) && records.size === 0 && !this.registry.has(sessionId)
  }

  /** Restart a session's sidecar in place (fresh process = fresh STATE singleton). */
  async restartSession(sessionId: SessionId, configOverride?: SpawnConfig): Promise<void> {
    const record = this.registry.get(sessionId)
    if (!record) {
      throw new Error(`session ${sessionId} does not exist`)
    }
    const config = configOverride ?? record.config
    if (!await this.stopSession(sessionId)) throw new Error('The previous session is still stopping. Wait before trying again.')
    // Re-apply the same spawn config so the fresh process re-roots in the same
    // cwd and re-resumes the same engine session.
    this.spawnSession(sessionId, config)
  }

  /** Close admission and await captured children; preserve unconfirmed evidence. */
  shutdown(): Promise<{ confirmed: boolean; unresolvedSessionIds: string[] }> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.closed = true
    for (const timer of this.disconnectTimers) clearTimeout(timer)
    this.disconnectTimers.clear()
    const ids = [...new Set([...this.registry.keys(), ...this.terminating.keys()])]
    this.shutdownPromise = Promise.all(ids.map(async id => ({ id, confirmed: await this.stopSession(id) }))).then(results => {
      const unresolvedSessionIds = results.filter(result => !result.confirmed).map(result => result.id)
      if (unresolvedSessionIds.length === 0) {
        try { rmSync(this.socketDir, { recursive: true, force: true }) } catch { /* best effort */ }
      }
      return { confirmed: unresolvedSessionIds.length === 0, unresolvedSessionIds }
    })
    return this.shutdownPromise
  }

  /** Snapshot of the current registry (for a future durable registry / UI). */
  listSessions(): Array<{ sessionId: SessionId; status: SidecarRecord['status'] }> {
    const sessions = new Map<SessionId, SidecarRecord['status']>(
      [...this.registry.values()].map(record => [record.sessionId, record.status]),
    )
    for (const [sessionId, records] of this.stopping) {
      if (!sessions.has(sessionId) && records.size > 0) sessions.set(sessionId, 'disconnected')
    }
    return [...sessions].map(([sessionId, status]) => ({ sessionId, status }))
  }

  /** Status of one listed session, including tombstones and unconfirmed stops. */
  getSessionStatus(sessionId: SessionId): SidecarRecord['status'] | undefined {
    const record = this.registry.get(sessionId)
    if (record) return record.status
    if (this.stopping.get(sessionId)?.size) return 'disconnected'
  }

  /** Advisory process id for crash/liveness probes; not a routing identity. */
  getSessionProcessId(sessionId: SessionId): number | undefined {
    return this.registry.get(sessionId)?.child.pid
  }

  getSessionExitCode(sessionId: SessionId): number | null {
    return this.registry.get(sessionId)?.child.exitCode ?? null
  }

  /** The current socket's process instance, replaced on every spawn/restart. */
  getSessionGeneration(sessionId: SessionId): string | undefined {
    return this.registry.get(sessionId)?.generation
  }

  /**
   * Advisory socket path for a live session — the registry persists it as the
   * §9-A3 orphan-identity signal and the v2 re-attach seed (REGISTRY.md R2). A
   * cleanup/identity hint only, never a routing identity (routing is the
   * in-memory map). Undefined once the session is killed/deregistered.
   */
  getSessionSocketPath(sessionId: SessionId): string | undefined {
    return this.registry.get(sessionId)?.socketPath
  }

  /* --------------------------------------------------------------------- */

  private connectWhenReady(record: SidecarRecord, attempt = 0): void {
    const MAX_ATTEMPTS = 200 // ~10s at 50ms
    if (this.closed || this.registry.get(record.sessionId) !== record) {
      return // session was killed/replaced while we were waiting
    }
    if (record.status === 'exited' || record.status === 'failed') {
      return
    }

    if (!existsSync(record.socketPath)) {
      if (attempt >= MAX_ATTEMPTS) {
        // F12 — do not silently abandon a slow/hung sidecar. Mark it failed,
        // kill the orphaned child, and surface the state so the app can retry.
        this.log(
          `[supervisor] sidecar ${record.sessionId} never created its socket; marking failed and killing child`,
        )
        this.terminateChild(record)
        this.setStatus(record, 'failed')
        return
      }
      setTimeout(() => this.connectWhenReady(record, attempt + 1), 50)
      return
    }

    // bind() makes a Unix socket visible just before listen() can accept a
    // connection. Only the first attach may retry that gap, never a live stream.
    let canRetryRefusal = record.status === 'spawning'
    this.setStatus(record, 'connecting')

    // Keep the local writable half open until the explicit `end` handler runs.
    // This makes remote FIN observable rather than relying on an implicit close.
    const socket = this.options.connectSocket?.(record.socketPath) ??
      connect({ path: record.socketPath, allowHalfOpen: true })
    record.socket = socket
    const current = () => record.socket === socket && this.registry.get(record.sessionId) === record &&
      record.status !== 'failed' && record.status !== 'exited' && !this.closed

    socket.on('connect', () => {
      canRetryRefusal = false
      if (!current()) { socket.destroy(); return }
      this.setStatus(record, 'connecting')
      this.operational('sidecar.socket.connected', 'info', record.sessionId)
    })

    // JSON decoding allocates both UUIDs for every frame. The replay buffer
    // and delivery trace can keep thousands of those frames per connection.
    const traceSource = { streamEpoch: '', sourceProcessInstanceId: '' }
    socket.on('data', chunk => {
      if (!current()) return
      const results = record.decoder.push(chunk)
      for (const result of results) {
        if (result.kind === 'error') {
          this.log(`[supervisor] frame decode error from ${record.sessionId}: ${result.reason}`)
          socket.destroy()
          return
        }
        // Two distinct drops: a payload that is not a frame at all, and a frame
        // whose delivery envelope is malformed. unwrapServerFrame would collapse
        // both, but they are not the same failure and are reported separately.
        if (!isObjectRecord(result.payload)) {
          this.log(
            `[supervisor] dropped frame from ${record.sessionId}: frame was not an object`,
          )
          continue
        }
        const serverFrame = unwrapServerFrame(result.payload, traceSource)
        if (!serverFrame) {
          this.log(`[supervisor] dropped malformed outbound envelope from ${record.sessionId}`)
          continue
        }
        if (serverFrame.kind === 'ready') {
          const readyError = validateReadyFrame(record.sessionId, serverFrame)
          if (readyError) {
            this.log(
              `[supervisor] invalid ready frame from ${record.sessionId}: ${readyError}`,
            )
            this.terminateChild(record)
            this.setStatus(record, 'failed')
            socket.destroy()
            return
          }
          this.setStatus(record, 'ready')
          clearTimeout(record.startupTimer)
          this.emit({
            type: 'frame',
            sessionId: record.sessionId,
            frame: serverFrame,
          })
          continue
        }

        if (serverFrame.sessionId !== record.sessionId) {
          this.log(
            `[supervisor] dropped frame from ${record.sessionId}: frame sessionId ${String(
              serverFrame.sessionId,
            )} did not match connection`,
          )
          continue
        }
        if (record.status !== 'ready') {
          this.log(
            `[supervisor] dropped ${String(serverFrame.kind)} frame from ${record.sessionId} before a valid ready frame`,
          )
          this.terminateChild(record)
          this.setStatus(record, 'failed')
          socket.destroy()
          return
        }
        this.emit({
          type: 'frame',
          sessionId: record.sessionId,
          frame: serverFrame,
        })
      }
    })

    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (canRetryRefusal && error.code === 'ECONNREFUSED' && current() && record.status === 'connecting') {
        record.socket = null
        socket.destroy()
        setTimeout(() => this.connectWhenReady(record, attempt + 1), 50)
        return
      }
      this.log(`[supervisor] socket error for ${record.sessionId}: ${error.message}`)
    })

    socket.on('end', () => {
      if (record.socket !== socket) {
        return
      }
      record.socket = null
      record.decoder.reset()
      this.reportSocketLoss(record)
      socket.destroy()
    })

    socket.on('close', () => {
      if (record.socket !== socket) {
        return // a newer socket already replaced this one
      }
      record.socket = null
      record.decoder.reset()
      this.reportSocketLoss(record)
    })
  }

  /**
   * F13 — the socket closed. Do NOT keep reporting 'ready'. If the child is gone
   * the 'exit' handler will move to 'exited'; otherwise reflect the disconnected
   * state so a UI/policy can react.
   *
   * SETTLED, not immediate, because a socket close and a process death are the
   * same event seen twice. A dying child FINs first and is reaped a few
   * milliseconds later (measured ~7 ms for an idle-park self-exit), so reporting
   * `disconnected` synchronously announced a transport FAILURE for every ordinary
   * process exit, and consumers that classify on the exit CODE then had to
   * overwrite it. Downstream that read as a crash: an intentional idle-park
   * flashed "This session lost its connection" and a Restart button before
   * settling (IDLE-PARK.md §1a).
   *
   * `record.socket` is cleared SYNCHRONOUSLY above, so `send` still fails fast
   * during the settle window — only the status EVENT waits. If the child really
   * is gone, `child.on('exit')` moves the record to `'exited'` inside the window
   * and the re-check below drops the redundant event; a genuine drop with a
   * living child still reports, one settle-interval later.
   */
  private reportSocketLoss(record: SidecarRecord): void {
    if (record.status !== 'ready' && record.status !== 'connecting') return
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(timer)
      // Re-checked at fire time: the record may have been replaced, killed, or
      // already moved to a terminal state by the exit this close belonged to.
      if (this.registry.get(record.sessionId) !== record) return
      if (record.status !== 'ready' && record.status !== 'connecting') return
      this.operational('sidecar.disconnected', 'warn', record.sessionId, { reason: 'socket_closed' })
      this.setStatus(record, 'disconnected')
    }, this.disconnectSettleMs)
    timer.unref?.()
    this.disconnectTimers.add(timer)
  }

  private trackTerminatingChild(record: SidecarRecord): void {
    const { sessionId, child } = record
    const records = this.terminating.get(sessionId) ?? new Set<SidecarRecord>()
    if (records.has(record)) return
    records.add(record)
    this.terminating.set(sessionId, records)
    child.once('exit', () => {
      records.delete(record)
      if (records.size === 0) {
        if (this.terminating.get(sessionId) === records) this.terminating.delete(sessionId)
        if (this.stopping.get(sessionId) === records) this.stopping.delete(sessionId)
      }
    })
  }

  /**
   * Terminate a child for real. D6's die-with-window guarantee (SESSION-LIFETIME
   * §2) is that the engine process is GONE, not that a signal was sent, and the
   * sidecar's SIGTERM handler is asynchronous — so SIGTERM alone can leave a
   * child that outlives the supervisor. `killSession` deregisters the row in the
   * same tick. Capturing the child directly keeps escalation independent of
   * deregistration; explicit host close additionally awaits stopSession's exit
   * confirmation before clearing the registry's advisory pid.
   *
   * The force-kill timer holds the child directly rather than the registry, so
   * deregistration cannot strand it. It keeps the parent alive through escalation
   * and is cleared as soon as the child exits on its own.
   */
  private terminateChild(record: SidecarRecord): void {
    const child = record.child
    // No pid means the spawn itself failed (F7, e.g. ENOENT); there is nothing
    // to signal and no escalation to schedule.
    if (child.pid === undefined) return
    if (child.exitCode !== null || child.signalCode !== null) return
    if (record.terminationStarted) return
    record.terminationStarted = true
    this.trackTerminatingChild(record)
    try { child.kill('SIGTERM') }
    catch (error) {
      this.log(`[supervisor] sidecar ${record.sessionId} SIGTERM failed: ${String(error)}`)
    }
    let childExited = false
    const forceKillTimer = setTimeout(() => {
      if (childExited) return
      this.log(
        `[supervisor] sidecar ${record.sessionId} did not exit on SIGTERM; sending SIGKILL`,
      )
      try { child.kill('SIGKILL') }
      catch (error) { this.log(`[supervisor] sidecar ${record.sessionId} SIGKILL failed: ${String(error)}`) }
      record.terminationStarted = false
    }, this.killGraceMs)
    child.once('exit', () => {
      childExited = true
      clearTimeout(forceKillTimer)
    })
  }

  private cleanupSocketFile(record: SidecarRecord): void {
    try {
      if (existsSync(record.socketPath)) {
        rmSync(record.socketPath, { force: true })
      }
    } catch {
      // best-effort
    }
  }

  private emit(event: SupervisorEvent): void {
    if (event.type === 'frame' && event.frame.kind === 'host.request' && isBrowserVerb(event.frame.verb)) {
      const record = this.registry.get(event.sessionId)
      if (record) {
        const pending = record.browserRequests ??= new Map()
        const now = Date.now()
        for (const [id, expires] of pending) if (expires <= now) pending.delete(id)
        if (pending.size < 120) pending.set(event.frame.requestId, now + 30_000)
      }
    }
    for (const listener of this.listeners) {
      listener(event)
    }
  }
}

export function createPrivateSocketDir(): string {
  if (process.platform === 'win32') {
    return join(process.env.TEMP ?? 'C:\\Temp', `catcode-${process.pid}`)
  }
  const dir = mkdtempSync('/tmp/cc-')
  chmodSync(dir, 0o700)
  return dir
}

/**
 * Sidecar production wraps raw frames only on the Unix socket so the trace can
 * be minted at its earliest desktop boundary. The wrapper is strict and is
 * removed here; all existing host/renderer code still receives `ServerFrame`.
 */
function unwrapServerFrame(
  payload: unknown,
  source: { streamEpoch: string; sourceProcessInstanceId: string },
): ServerFrame | null {
  if (!isObjectRecord(payload)) return null
  const candidate = payload.kind === 'sidecar.delivery-envelope' ? payload.frame : payload
  if (isObjectRecord(candidate) && candidate.kind === 'event' && isObjectRecord(candidate.event) && candidate.event.type === 'tool.activity' && !isToolActivity(candidate.event)) return null
  if (isObjectRecord(candidate) && candidate.kind === 'tasks.snapshot' && isObjectRecord(candidate.tasks) &&
    candidate.tasks.focusedBashJobs !== undefined && !isFocusedBashJobs(candidate.tasks.focusedBashJobs)) return null
  if (isObjectRecord(candidate) && candidate.kind === 'submit.result' && candidate.queued !== undefined &&
    (candidate.accepted !== true || typeof candidate.queued !== 'boolean')) return null
  if (isObjectRecord(candidate) && candidate.kind === 'queued-prompts.snapshot') {
    const recovered = candidate.recoveredPrompts === undefined ? [] : candidate.recoveredPrompts
    if (!isQueuePreviewList(candidate.prompts) || !isQueuePreviewList(recovered) ||
        candidate.prompts.length + recovered.length > MAX_QUEUED_PROMPTS) return null
    if (candidate.recoveredPromptCount !== undefined &&
        (typeof candidate.recoveredPromptCount !== 'number' || !Number.isSafeInteger(candidate.recoveredPromptCount) ||
          candidate.recoveredPromptCount < recovered.length)) return null
  }
  if (payload.kind !== 'sidecar.delivery-envelope') return payload as ServerFrame
  if (Object.keys(payload).length !== 3 || !isObjectRecord(payload.frame) || !isDeliveryTrace(payload.deliveryTrace)) {
    return null
  }
  const trace = payload.deliveryTrace
  if (source.streamEpoch !== trace.streamEpoch) source.streamEpoch = trace.streamEpoch
  if (source.sourceProcessInstanceId !== trace.sourceProcessInstanceId) {
    source.sourceProcessInstanceId = trace.sourceProcessInstanceId
  }
  // This is the decoder's fresh JSON object, still private to this socket.
  // Reuse the equal strings before publishing the read-only envelope.
  return { ...(payload.frame as ServerFrame), deliveryTrace: Object.assign(trace, source) }
}

function isQueuePreviewList(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.length <= MAX_QUEUED_PROMPTS && !value.some(item =>
    !isObjectRecord(item) || typeof item.id !== 'string' || !item.id.length || item.id.length > 200 ||
    typeof item.text !== 'string' || item.text.length > MAX_QUEUED_PROMPT_PREVIEW_CHARS ||
    (item.submitId !== undefined && (typeof item.submitId !== 'string' || !item.submitId.length || item.submitId.length > MAX_TEXT_FIELD_CHARS)) ||
    Object.keys(item).some(key => !['id', 'text', 'submitId'].includes(key)))
}

function isDeliveryTrace(value: unknown): value is DeliveryTrace {
  if (!isObjectRecord(value) || Object.keys(value).length !== 9) return false
  return (
    isTraceUuid(value.streamEpoch) &&
    typeof value.sequence === 'number' && Number.isSafeInteger(value.sequence) && value.sequence > 0 &&
    isTraceUuid(value.traceId) &&
    typeof value.deliveryAttempt === 'number' && Number.isSafeInteger(value.deliveryAttempt) && value.deliveryAttempt > 0 &&
    typeof value.replay === 'boolean' &&
    isTraceUuid(value.sourceProcessInstanceId) &&
    typeof value.sourceWallTimestamp === 'string' && !Number.isNaN(Date.parse(value.sourceWallTimestamp)) &&
    typeof value.sourceMonotonicTimestampMs === 'number' && Number.isFinite(value.sourceMonotonicTimestampMs) && value.sourceMonotonicTimestampMs >= 0 &&
    typeof value.connectionEpoch === 'number' && Number.isSafeInteger(value.connectionEpoch) && value.connectionEpoch > 0
  )
}

function isTraceUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function parseSidecarDeliveryStageRecord(value: unknown): SidecarDeliveryStageRecord | null {
  if (!isObjectRecord(value) || Object.keys(value).length !== 9 || value.recordKind !== 'delivery.trace') return null
  if (
    typeof value.sessionId !== 'string' || value.sessionId.length < 1 || value.sessionId.length > 128 ||
    !isDeliveryTrace(value.trace) ||
    !['engine.produced', 'sidecar.received', 'sidecar.socket.queued', 'sidecar.socket.sent'].includes(value.stage as string) ||
    !isServerFrameKind(value.frameKind) ||
    typeof value.wallTimestamp !== 'string' || Number.isNaN(Date.parse(value.wallTimestamp)) ||
    typeof value.monotonicTimestampMs !== 'number' || !Number.isFinite(value.monotonicTimestampMs) || value.monotonicTimestampMs < 0 ||
    !isSafeDeliveryIdentifier(value.processInstanceId) ||
    typeof value.processStartedAt !== 'string' || Number.isNaN(Date.parse(value.processStartedAt))
  ) return null
  return value as SidecarDeliveryStageRecord
}

function sendFailureCodeForStatus(status: SidecarStatus): SendFailureCode {
  if (status === 'spawning' || status === 'connecting') return 'session_not_ready'
  return 'session_disconnected'
}

function validateReadyFrame(
  sessionId: SessionId,
  frame: ServerFrame,
): string | null {
  const ready = frame as ReadyFrame
  if (ready.protocolVersion !== PROTOCOL_VERSION) {
    return 'missing or wrong protocolVersion'
  }
  if (ready.sessionId !== sessionId || typeof ready.sessionId !== 'string') {
    return 'sessionId does not match supervisor record'
  }
  if (
    typeof ready.engineSessionId !== 'string' ||
    ready.engineSessionId.length === 0
  ) {
    return 'missing engineSessionId'
  }
  if (
    !isObjectRecord(ready.payload) ||
    ready.payload.type !== 'app.ready'
  ) {
    return 'payload is not app.ready'
  }
  return null
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
