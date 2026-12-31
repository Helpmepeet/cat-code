/**
 * Host composition-layer tests (P3-3 — REGISTRY §6/§6.1 · SECURITY-MINIMUM
 * Addendum HC1–HC4). Covers all five methods, every HostErrorCode path, the HC2
 * id fuzz, the HC4 caps, closeSession replay eviction + clean-restorable row, and
 * the HostEvent stream on status/exit/add/remove.
 *
 * Hermetic: a FAKE supervisor (drives spawn/ready/status/exit deterministically,
 * reports pid/socketPath) + the REAL registry over an injected temp dir. No
 * electron, no real process tree, no real sockets.
 */

import { afterEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createSessionBranchReader, createWorkspaceBranchSwitcher } from '../main/workspaceBranches.js'
import { createAttachmentFileTokenStore } from '../main/mainDecisions.js'
import { WorkspaceJumpCoordinator } from '../main/workspaceJumpCoordinator.js'
import { SessionCloseCoordinator } from '../main/sessionCloseCoordinator.js'

import { NAME_REPAIR_WINDOW_MS, REGISTRY_VERSION, SessionRegistry } from './registry.js'
import { PEER_NAME_POOL } from './peerNames.js'
import { Host, type CwdValidation, type HostOptions } from './host.js'
import { ManagedStorage } from './managedStorage.js'
import { AttachmentGate } from '../main/attachmentGate.js'
import { PROTOCOL_VERSION, type SessionId } from '../shared/protocol.js'
import type {
  SidecarStatus,
  SupervisorEvent,
} from '../supervisor/supervisor.js'
import type { HostEvent } from '../shared/hostApi.js'
import {
  MAX_SPAWNS_PER_WINDOW,
  SPAWN_RATE_WINDOW_MS,
} from '../shared/hostApi.js'
import {
  PARKED_EXIT_CODE,
  RESUME_BUSY_EXIT_CODE,
  RESUME_FAILED_EXIT_CODE,
} from '../shared/limits.js'
import { createShellState, reduceShellState } from '../renderer/src/shellState.js'
import { mergeRosterSnapshot } from '../renderer/src/rosterBootstrap.js'
import { writeSessionRelocation } from '../../src/utils/sessionRelocationState.js'
import type { UnusableProviders } from '../shared/newChatFallback.js'
import { readWorkspaceJump, writeWorkspaceJump, type WorkspaceJumpStateV2 } from '../../src/utils/workspaceJumpState.js'

/* ------------------------------------------------------------------------- *
 * Fake supervisor — the exact public surface the host calls.
 * ------------------------------------------------------------------------- */

type FakeRecord = {
  accountSelection?: import('../shared/sessionAccountSelection.js').SessionAccountSelection
  sessionId: SessionId
  generation: string
  status: SidecarStatus
  exitCode?: number | null
  pid: number
  socketPath: string
  cwd: string
  resumeEngineSessionId?: string
  recreatedFolderNotice?: boolean
  /** PEER-SESSIONS §2 — recorded so a test can prove what reached the spawn env. */
  name?: string
  createdBy?: string
  createdByName?: string
  model?: string
  effort?: string
  unusableProviders?: UnusableProviders
}

/** The peer half of the real `SpawnConfig` (`app/supervisor/supervisor.ts`). */
type FakeSpawnConfig = {
  accountSelection?: import('../shared/sessionAccountSelection.js').SessionAccountSelection
  cwd: string
  resumeEngineSessionId?: string
  recreatedFolderNotice?: boolean
  name?: string
  createdBy?: string
  createdByName?: string
  model?: string
  effort?: string
  unusableProviders?: UnusableProviders
}

class FakeSupervisor {
  readonly records = new Map<SessionId, FakeRecord>()
  readonly spawnedIds: SessionId[] = []
  readonly sent: Array<{ sessionId: SessionId; message: unknown }> = []
  onSend?: (sessionId: SessionId, message: unknown) => void
  private readonly listeners = new Set<(e: SupervisorEvent) => void>()
  private pidSeq = 10000
  private sockSeq = 0

  /** If set, the NEXT spawnSession throws (spawn_failed path). */
  throwOnNextSpawn: Error | null = null

  /** Mirrors the real supervisor's terminal state after `shutdown()`. */
  private closed = false

  subscribe(listener: (e: SupervisorEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  spawnSession(sessionId: SessionId, config?: FakeSpawnConfig): SessionId {
    if (this.closed) {
      throw new Error('supervisor has shut down; refusing to spawn')
    }
    if (this.throwOnNextSpawn) {
      const err = this.throwOnNextSpawn
      this.throwOnNextSpawn = null
      throw err
    }
    if (this.records.has(sessionId)) throw new Error('duplicate id')
    this.spawnedIds.push(sessionId)
    this.records.set(sessionId, {
      sessionId,
      generation: randomUUID(),
      status: 'spawning',
      pid: ++this.pidSeq,
      socketPath: `/tmp/fake/s${this.sockSeq++}.sock`,
      cwd: config?.cwd ?? '',
      accountSelection: config?.accountSelection,
      ...(config?.resumeEngineSessionId !== undefined
        ? { resumeEngineSessionId: config.resumeEngineSessionId }
        : {}),
      recreatedFolderNotice: config?.recreatedFolderNotice,
      ...(config?.name !== undefined ? { name: config.name } : {}),
      ...(config?.createdBy !== undefined ? { createdBy: config.createdBy } : {}),
      ...(config?.createdByName !== undefined
        ? { createdByName: config.createdByName }
        : {}),
      ...(config?.model !== undefined ? { model: config.model } : {}),
      ...(config?.effort !== undefined ? { effort: config.effort } : {}),
      ...(config?.unusableProviders ? { unusableProviders: config.unusableProviders } : {}),
    })
    return sessionId
  }

  killSession(sessionId: SessionId): void {
    const record = this.records.get(sessionId)
    if (!record) return
    this.records.delete(sessionId)
    // The REAL supervisor emits NO exit after a kill (it deregisters first;
    // the F11 guard drops the child's late exit). This synthetic exit is
    // deliberately HARSHER than reality: it exercises the host's `closing`
    // suppression — without which a host-asked kill would be mis-marked as a
    // crash (F3).
    this.emit({ type: 'exit', sessionId, code: null, signal: 'SIGTERM' })
  }

  async stopSession(sessionId: SessionId): Promise<boolean> {
    this.killSession(sessionId)
    return true
  }

  async restartSession(sessionId: SessionId, config?: FakeSpawnConfig): Promise<void> {
    const record = this.records.get(sessionId)
    if (!record) throw new Error('no such session')
    // Fresh child = new pid + socketPath (what SF5 must re-record).
    record.pid = ++this.pidSeq
    record.generation = randomUUID()
    record.socketPath = `/tmp/fake/s${this.sockSeq++}.sock`
    record.status = 'spawning'
    record.cwd = config?.cwd ?? record.cwd
    record.accountSelection = config?.accountSelection
    record.unusableProviders = config?.unusableProviders
    record.recreatedFolderNotice = config?.recreatedFolderNotice
    if (config?.resumeEngineSessionId !== undefined) {
      record.resumeEngineSessionId = config.resumeEngineSessionId
    } else {
      delete record.resumeEngineSessionId
    }
    // A restart re-applies the peer identity too: the fresh process must boot
    // knowing its own name and its creator's LABEL, or a live session becomes
    // unaddressable and a created one holds an id it cannot render.
    if (config?.name !== undefined) record.name = config.name
    if (config?.createdBy !== undefined) record.createdBy = config.createdBy
    if (config?.createdByName !== undefined) {
      record.createdByName = config.createdByName
    }
  }

  async shutdown(): Promise<{ confirmed: boolean; unresolvedSessionIds: string[] }> {
    this.closed = true
    const ids = [...this.records.keys()]
    this.records.clear()
    for (const sessionId of ids) {
      this.emit({ type: 'exit', sessionId, code: null, signal: 'SIGTERM' })
    }
    return { confirmed: true, unresolvedSessionIds: [] }
  }

  listSessions(): Array<{ sessionId: SessionId; status: SidecarStatus }> {
    return [...this.records.values()].map(r => ({
      sessionId: r.sessionId,
      status: r.status,
    }))
  }

  getSessionStatus(sessionId: SessionId): SidecarStatus | undefined {
    return this.records.get(sessionId)?.status
  }

  getSessionProcessId(sessionId: SessionId): number | undefined {
    return this.records.get(sessionId)?.pid
  }

  getSessionExitCode(sessionId: SessionId): number | null {
    return this.records.get(sessionId)?.exitCode ?? null
  }

  getSessionGeneration(sessionId: SessionId): string | undefined {
    return this.records.get(sessionId)?.generation
  }

  getSessionSocketPath(sessionId: SessionId): string | undefined {
    return this.records.get(sessionId)?.socketPath
  }

  send(sessionId: SessionId, message: unknown): null {
    this.sent.push({ sessionId, message })
    this.onSend?.(sessionId, message)
    return null
  }

  /* --- test drivers --- */

  /** Drive a ready frame (the two-id bridge fires here). */
  emitReady(sessionId: SessionId, engineSessionId: string): void {
    const record = this.records.get(sessionId)
    if (record) record.status = 'ready'
    this.emit({
      type: 'frame',
      sessionId,
      frame: {
        kind: 'ready',
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        engineSessionId,
        payload: { type: 'app.ready' } as never,
      },
    })
  }

  /**
   * Drive an outbound engine `EventFrame` (the CC-2 message-sent path). `event`
   * is the raw `AppSessionEvent` the engine forwards; `replay:true` marks a
   * history frame the resumed sidecar re-emits at OPEN/restore.
   */
  emitEventFrame(
    sessionId: SessionId,
    event: unknown,
    opts: { replay?: true } = {},
  ): void {
    this.emit({
      type: 'frame',
      sessionId,
      frame: {
        kind: 'event',
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        ...(opts.replay ? { replay: true } : {}),
        event,
      } as never,
    })
  }

  setStatus(sessionId: SessionId, status: SidecarStatus): void {
    const record = this.records.get(sessionId)
    if (record) record.status = status
    this.emit({ type: 'status', sessionId, status })
  }

  /**
   * Drive a REAL crash: the child dies WITHOUT killSession, so the record
   * STAYS registered with a terminal status (the real supervisor deregisters
   * only on killSession — supervisor.ts child.on('exit') keeps the record).
   * This is the `kill <pid>` shape the P3-5b GUI acceptance exercised.
   */
  emitCrash(sessionId: SessionId): void {
    const record = this.records.get(sessionId)
    if (record) record.status = 'exited'
    this.emit({ type: 'exit', sessionId, code: 1, signal: null })
    this.emit({ type: 'status', sessionId, status: 'exited' })
  }

  /**
   * IDLE-PARK — a gated self-exit: the sidecar flushed + exited with
   * `PARKED_EXIT_CODE`. Same tombstone-kept shape as `emitCrash` (the record
   * stays registered), but the exit CODE tells the host it is a park, not a crash.
   */
  emitPark(sessionId: SessionId): void {
    const record = this.records.get(sessionId)
    if (record) record.status = 'exited'
    this.emit({ type: 'exit', sessionId, code: PARKED_EXIT_CODE, signal: null })
    this.emit({ type: 'status', sessionId, status: 'exited' })
  }

  /**
   * The sidecar refusing an unresumable engine session id: `resumeEngineSession`
   * threw `SidecarResumeError` and the process self-exited with
   * `RESUME_FAILED_EXIT_CODE` (app/sidecar/index.ts). Same tombstone-kept shape
   * as `emitCrash` — only the exit CODE distinguishes the two.
   */
  emitResumeFailed(sessionId: SessionId): void {
    const record = this.records.get(sessionId)
    if (record) record.status = 'exited'
    this.emit({
      type: 'exit',
      sessionId,
      code: RESUME_FAILED_EXIT_CODE,
      signal: null,
    })
    this.emit({ type: 'status', sessionId, status: 'exited' })
  }

  emitResumeBusy(sessionId: SessionId): void {
    const record = this.records.get(sessionId)
    if (record) record.status = 'exited'
    this.emit({
      type: 'exit',
      sessionId,
      code: RESUME_BUSY_EXIT_CODE,
      signal: null,
    })
    this.emit({ type: 'status', sessionId, status: 'exited' })
  }

  emit(event: SupervisorEvent): void {
    const record = this.records.get(event.sessionId)
    if (record && event.type === 'exit') record.exitCode = event.code
    for (const listener of this.listeners) listener(event)
  }
}

/* ------------------------------------------------------------------------- *
 * Harness
 * ------------------------------------------------------------------------- */

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'catcode-host-'))
  tempDirs.push(dir)
  return dir
}

function writeTranscript(storageDir: string, engineSessionId: string): void {
  const dir = join(storageDir, 'transcripts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${engineSessionId}.jsonl`), `${JSON.stringify({
    type: 'user', sessionId: engineSessionId, message: { role: 'user', content: 'Saved conversation' },
  })}\n`)
}

/**
 * Supervisor events are handled on an async task (fill → persist → real lock),
 * so a test that drives an event must let that settle. Poll briefly until
 * `predicate` holds (host event emitted / row updated) rather than guessing a
 * fixed number of microtask hops.
 *
 * Throwing on exhaustion is the whole point (matching `waitFor` in
 * `sidecarServer.test.ts`): a wait that gives up quietly lets the assertion
 * after it pass for the OPPOSITE reason, because the state it was waiting for
 * never arriving usually satisfies the same "not yet / still false" check.
 */
async function settle(predicate: () => boolean, tries = 1500): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error(`settle: predicate never held after ${tries} tries`)
}

/** A deliberate drain: give an async task room to run so a test can then prove it did NOT. */
async function drain(tries = 25): Promise<void> {
  for (let i = 0; i < tries; i++) {
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

type Harness = {
  host: Host
  supervisor: FakeSupervisor
  registry: SessionRegistry
  storageDir: string
  cwd: string
  events: HostEvent[]
  evicted: SessionId[]
  logs: string[]
  now: () => number
  setNow: (v: number) => void
}

function makeHost(
  overrides: {
    validateCwd?: (cwd: string) => CwdValidation
    registry?: SessionRegistry
    managedStorage?: ManagedStorage
    relocate?: HostOptions['relocate']
    peerMoveState?: HostOptions['peerMoveState']
    peerMoveSettled?: HostOptions['peerMoveSettled']
    prepareMoveReplayRecovery?: HostOptions['prepareMoveReplayRecovery']
    cancelMoveReplayCoalescing?: HostOptions['cancelMoveReplayCoalescing']
    prepareSessionRecovery?: HostOptions['prepareSessionRecovery']
    prepareWorkspaceRecovery?: HostOptions['prepareWorkspaceRecovery']
    cancelWorkspaceRecovery?: HostOptions['cancelWorkspaceRecovery']
    hasPendingSubmit?: HostOptions['hasPendingSubmit']
    unusableProviders?: HostOptions['unusableProviders']
  } = {},
): Harness {
  const storageDir = tempDir()
  const cwd = join(storageDir, 'project')
  mkdirSync(cwd, { recursive: true })

  const supervisor = new FakeSupervisor()
  const logs: string[] = []
  const registry =
    overrides.registry ??
    new SessionRegistry({
      storageDir,
      log: line => logs.push(line),
      transcriptPathFor: (_cwd, engineSessionId) =>
        join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
    })

  let nowValue = 1_000_000
  const now = () => nowValue
  const setNow = (v: number) => {
    nowValue = v
  }

  const events: HostEvent[] = []
  const evicted: SessionId[] = []

  const host = new Host({
    supervisor: supervisor as never,
    registry,
    managedStorage: overrides.managedStorage,
    relocate: overrides.relocate,
    peerMoveState: overrides.peerMoveState,
    peerMoveSettled: overrides.peerMoveSettled,
    prepareMoveReplayRecovery: overrides.prepareMoveReplayRecovery,
    cancelMoveReplayCoalescing: overrides.cancelMoveReplayCoalescing,
    prepareSessionRecovery: overrides.prepareSessionRecovery,
    prepareWorkspaceRecovery: overrides.prepareWorkspaceRecovery,
    cancelWorkspaceRecovery: overrides.cancelWorkspaceRecovery,
    hasPendingSubmit: overrides.hasPendingSubmit,
    unusableProviders: overrides.unusableProviders,
    validateCwd:
      overrides.validateCwd ??
      ((c: string): CwdValidation =>
        c === cwd || c === storageDir
          ? { ok: true, realpath: c }
          : { ok: false }),
    evictReplay: id => evicted.push(id),
    log: line => logs.push(line),
    now,
  })
  host.subscribe(e => events.push(e))

  return { host, supervisor, registry, storageDir, cwd, events, evicted, logs, now, setNow }
}

function emitMoveReadyContext(supervisor: FakeSupervisor, appSessionId: SessionId): void {
  supervisor.emit({ type: 'frame', sessionId: appSessionId, frame: {
    kind: 'run-controls.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: appSessionId,
    runControls: { model: { selected: 'claude-opus-4-1' }, effort: { selected: null }, fast: { active: false } },
  } as never })
  supervisor.emit({ type: 'frame', sessionId: appSessionId, frame: {
    kind: 'permission.context', protocolVersion: PROTOCOL_VERSION, sessionId: appSessionId,
    context: { mode: 'default', permissionClassifierEnabled: false },
  } as never })
}

test('browser folders require live permission context and include engine additional directories', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  expect(h.host.getBrowserFolders(id)).toBeNull()
  h.supervisor.emit({ type: 'frame', sessionId: id, frame: {
    kind: 'permission.context', protocolVersion: PROTOCOL_VERSION, sessionId: id,
    context: { mode: 'default', permissionClassifierEnabled: false,
      additionalWorkingDirectories: [{ path: h.storageDir, source: 'session' }] },
  } as never })
  await settle(() => h.host.getBrowserFolders(id) !== null)
  expect(h.host.getBrowserFolders(id)).toEqual([h.cwd, h.storageDir])
  h.supervisor.emitReady(id, randomUUID())
  await settle(() => h.host.getBrowserFolders(id) === null)
})

test('workspace reservation rejects stale process authority and serializes manual move, restart, close and checkout', async () => {
  const storageRoot = tempDir()
  const managedStorage = new ManagedStorage({ appDataBase: join(storageRoot, 'user-data'), ownershipDir: join(storageRoot, 'ownership') })
  const h = makeHost({ managedStorage, validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false } })
  const created = await h.host.createManagedChat()
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  const engine = randomUUID()
  h.supervisor.emitReady(id, engine)
  await settle(() => h.registry.findSession(id)?.engineSessionId === engine)
  const operation = randomUUID()
  expect((await h.host.reserveWorkspaceJump(id, operation, randomUUID())).ok).toBe(false)
  expect((await h.host.reserveWorkspaceJump(id, operation, h.host.getSessionGeneration(id)!)).ok).toBe(true)
  const accepted: import('../../src/utils/workspaceJumpState.js').WorkspaceJumpState = {
    version: 1, appSessionId: id, engineSessionId: engine, operationId: operation,
    sourceGeneration: h.host.getSessionGeneration(id)!,
    source: { cwd: created.value.cwd, binding: created.value.binding! },
    target: { cwd: realpathSync(h.cwd), binding: { kind: 'project' } },
    acceptedAt: 1, phase: 'accepted', location: 'source', consumed: false, cancelled: false,
    requiresUserReconciliation: false, sourceOutcomePersisted: false,
    continuation: { id: randomUUID(), state: 'not_admitted' },
  }
  h.host.publishWorkspaceJumpDisplay(accepted)
  const acceptedDescriptor = h.host.listSessions().find(row => row.appSessionId === id)
  expect(acceptedDescriptor?.workspaceMove?.phase).toBe('moving')
  expect(acceptedDescriptor?.workspaceMove?.target.path).toBe(realpathSync(h.cwd))
  expect(acceptedDescriptor?.moving).toBe(false)
  const eventCount = h.events.length
  const started = performance.now()
  for (let observation = 0; observation < 1000; observation++) h.host.publishWorkspaceJumpDisplay(accepted)
  console.info('handoff polling fixture', JSON.stringify({ observations: 1000, elapsedMs: performance.now() - started, emittedStatuses: h.events.length - eventCount }))
  expect(h.events.length).toBe(eventCount)
  expect(h.events.at(-1)?.type).toBe('session-status')
  h.host.publishWorkspaceJumpDisplay({ ...accepted, engineSessionId: randomUUID(), phase: 'settled', outcome: 'failed' })
  expect(h.host.listSessions().find(row => row.appSessionId === id)?.workspaceMove?.phase).toBe('moving')
  expect(h.host.getListedSession(id)).toEqual(h.host.listSessions().find(row => row.appSessionId === id))
  expect((await h.host.moveSession(id, h.cwd)).ok).toBe(false)
  expect((await h.host.restartSession(id)).ok).toBe(false)
  expect((await h.host.closeSession(id)).ok).toBe(false)
  expect(h.host.beginBranchSwitch()).toBe(false)
  expect(h.supervisor.records.has(id)).toBe(true)
  h.host.releaseWorkspaceJump(id, randomUUID())
  expect(h.host.isWorkspaceJumpReserved(id)).toBe(true)
  h.host.releaseWorkspaceJump(id, operation)
  expect(h.host.beginBranchSwitch()).toBe(true)
  h.host.endBranchSwitch()
  expect((await h.host.closeSession(id)).ok).toBe(true)
})

test('agent move reports durable destination when relocation commits but its result pipe fails', async () => {
  const storageRoot = tempDir()
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = storageRoot
  try {
    const managedStorage = new ManagedStorage({ appDataBase: join(storageRoot, 'user-data'), ownershipDir: join(storageRoot, 'ownership') })
    const h = makeHost({ managedStorage,
      validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
      relocate: async request => {
        writeSessionRelocation({ version: 1, ...request, original: request.source,
          phase: 'complete', backup: join(storageRoot, 'private-backup'), movedAt: Date.now() })
        throw new Error('result pipe failed after atomic publication')
      },
    })
    const created = await h.host.createManagedChat()
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.appSessionId
    const engine = randomUUID()
    writeTranscript(h.storageDir, engine)
    h.supervisor.emitReady(id, engine)
    emitMoveReadyContext(h.supervisor, id)
    await settle(() => h.registry.findSession(id)?.engineSessionId === engine)
    const operation = randomUUID()
    expect((await h.host.reserveWorkspaceJump(id, operation, h.host.getSessionGeneration(id)!)).ok).toBe(true)
    h.supervisor.onSend = (sessionId, message) => {
      if ((message as { type?: string }).type === 'app.park') h.supervisor.emitPark(sessionId)
    }
    const moved = await h.host.moveWorkspaceJump(id, operation, h.cwd, () => true)
    expect(moved.result.ok).toBe(false)
    expect(moved.location).toBe('destination')
    expect(moved.relocation?.phase).toBe('complete')
    expect(h.registry.findSession(id)?.cwd).toBe(realpathSync(h.cwd))
    expect(h.supervisor.spawnedIds).toHaveLength(1)
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
})

test.each(['spawn', 'ready'] as const)('manual move preserves its committed destination when replacement %s fails', async failure => {
  const storageRoot = tempDir()
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = storageRoot
  try {
    const managedStorage = new ManagedStorage({
      appDataBase: join(storageRoot, 'user-data'), ownershipDir: join(storageRoot, 'ownership'),
    })
    const h = makeHost({
      managedStorage,
      validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
      relocate: async request => {
        writeSessionRelocation({ version: 1, ...request, original: request.source,
          phase: 'complete', backup: join(storageRoot, 'private-backup'), movedAt: Date.now() })
        if (failure === 'spawn') h.supervisor.throwOnNextSpawn = new Error('replacement spawn refused')
      },
    })
    const created = await h.host.createManagedChat()
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.appSessionId
    const engineSessionId = randomUUID()
    writeTranscript(h.storageDir, engineSessionId)
    h.supervisor.emitReady(id, engineSessionId)
    emitMoveReadyContext(h.supervisor, id)
    await settle(() => h.registry.findSession(id)?.engineSessionId === engineSessionId)
    h.supervisor.onSend = (sessionId, message) => {
      if ((message as { type?: string }).type === 'app.park') h.supervisor.emitPark(sessionId)
    }
    const moving = h.host.moveSession(id, h.cwd)
    if (failure === 'ready') {
      await settle(() => h.supervisor.spawnedIds.length === 2)
      h.supervisor.emitCrash(id)
    }
    expect(await moving).toMatchObject({
      ok: false,
      error: { message: 'The Chat moved, but could not reopen. Restore it from the sidebar.' },
    })
    expect(h.registry.findSession(id)?.cwd).toBe(realpathSync(h.cwd))
    expect(h.registry.findSession(id)?.binding).toEqual({ kind: 'project' })
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
})

async function movedReservedJump(storageRoot: string, beforePermission?: (h: Harness, appSessionId: SessionId) => Promise<void>): Promise<{ h: Harness; state: WorkspaceJumpStateV2 }> {
  const managedStorage = new ManagedStorage({ appDataBase: join(storageRoot, 'user-data'), ownershipDir: join(storageRoot, 'ownership') })
  const h = makeHost({ managedStorage,
    validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
    relocate: async request => {
      expect(h.supervisor.records.get(request.appSessionId)?.status).toBe('exited')
      expect(h.host.isMoving(request.appSessionId)).toBe(true)
      expect(await h.host.restartSession(request.appSessionId, { workspaceJumpReserved: true }))
        .toMatchObject({ ok: false, error: { code: 'session_unreachable', message: 'This Chat is moving' } })
      writeSessionRelocation({ version: 1, ...request, original: request.source,
        phase: 'complete', backup: join(storageRoot, 'private-backup'), movedAt: 2 })
    },
  })
  const created = await h.host.createManagedChat()
  if (!created.ok) throw new Error(created.error.message)
  const appSessionId = created.value.appSessionId, engineSessionId = randomUUID(), operationId = randomUUID()
  writeTranscript(h.storageDir, engineSessionId)
  h.supervisor.emitReady(appSessionId, engineSessionId)
  emitMoveReadyContext(h.supervisor, appSessionId)
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === engineSessionId)
  await h.registry.markInputAccepted(appSessionId)
  const sourceGeneration = h.host.getSessionGeneration(appSessionId)!
  expect((await h.host.reserveWorkspaceJump(appSessionId, operationId, sourceGeneration)).ok).toBe(true)
  h.supervisor.onSend = (id, message) => {
    if ((message as { type?: string }).type === 'app.park') h.supervisor.emitPark(id)
  }
  const moving = h.host.moveWorkspaceJump(appSessionId, operationId, h.cwd, () => true)
  let completed = false
  void moving.then(() => { completed = true })
  await settle(() => h.supervisor.spawnedIds.length === 2)
  h.supervisor.emitReady(appSessionId, engineSessionId)
  if (beforePermission) {
    await beforePermission(h, appSessionId)
    expect(completed).toBe(false)
  }
  emitMoveReadyContext(h.supervisor, appSessionId)
  const moved = await moving
  expect(moved.result.ok).toBe(true)
  expect(moved.location).toBe('destination')
  const state: WorkspaceJumpStateV2 = {
    version: 2, revision: 1, origin: 'fresh', appSessionId, engineSessionId, operationId, sourceGeneration,
    source: { cwd: created.value.cwd, binding: created.value.binding! },
    target: { cwd: realpathSync(h.cwd), binding: { kind: 'project' } },
    acceptedAt: 1, phase: 'settled', location: 'destination', consumed: true,
    continuation: { id: randomUUID(), admissionGeneration: h.host.getSessionGeneration(appSessionId)!,
      dispatch: 'consumed', outcome: 'pending', receiptRevision: 1, checkpointSha256: null },
    cancellation: null, review: { required: false, noticeUuid: null, reconciledInputUuid: null },
    release: { target: 'held', authorizedRevision: null, confirmed: null },
  }
  writeWorkspaceJump(state)
  return { h, state }
}

test('workspace jump ready cannot complete host movement before restored permission context', async () => {
  const storageRoot = tempDir(), previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = storageRoot
  try {
    await movedReservedJump(storageRoot, async (h, id) => {
      h.supervisor.emit({ type: 'frame', sessionId: id, frame: {
        kind: 'run-controls.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: id,
        runControls: { model: { selected: 'claude-opus-4-1' }, effort: { selected: null }, fast: { active: false } },
      } as never })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(h.host.isMoving(id)).toBe(true)
    })
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
})

for (const localReservation of [false, true]) {
  test.each(['exited', 'failed', 'disconnected'] as const)(
    `explicit restart recovers a lost destination transport without releasing its ${localReservation ? 'local and durable' : 'durable-only'} jump hold (%s)`,
    async status => {
      const storageRoot = tempDir(), previousConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = storageRoot
      try {
        const { h, state } = await movedReservedJump(storageRoot)
        const id = state.appSessionId
        if (!localReservation) h.host.releaseWorkspaceJump(id, state.operationId)
        const generation = h.host.getSessionGeneration(id), pid = h.supervisor.getSessionProcessId(id)
        h.supervisor.setStatus(id, status)
        h.supervisor.sent.length = 0
        h.evicted.length = 0

        const restarted = await h.host.restartSession(id, { workspaceJumpReserved: true })
        expect(restarted.ok).toBe(true)
        expect(h.host.getSessionGeneration(id)).not.toBe(generation)
        expect(h.supervisor.getSessionProcessId(id)).not.toBe(pid)
        expect(h.supervisor.records.get(id)).toMatchObject({
          status: 'spawning', cwd: state.target.cwd, resumeEngineSessionId: state.engineSessionId,
        })
        expect(h.registry.findSession(id)).toMatchObject({
          cwd: state.target.cwd, binding: state.target.binding, engineSessionId: state.engineSessionId,
          enginePid: h.supervisor.getSessionProcessId(id), socketPath: h.supervisor.getSessionSocketPath(id),
        })
        expect(h.evicted).toEqual([id])
        expect(readWorkspaceJump(id)).toEqual(state)
        expect(h.host.isWorkspaceJumpReserved(id)).toBe(localReservation)
        expect(h.supervisor.sent).toEqual([])
        if (localReservation) expect(h.host.beginBranchSwitch()).toBe(false)

        const replacementGeneration = h.host.getSessionGeneration(id)
        expect((await h.host.restartSession(id, { workspaceJumpReserved: true })).ok).toBe(false)
        expect(h.host.getSessionGeneration(id)).toBe(replacementGeneration)
      } finally {
        if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      }
    },
  )
}

test.each(['spawning', 'connecting', 'ready'] as const)('reserved restart leaves a healthy or starting destination alone (%s)', async status => {
  const storageRoot = tempDir(), previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = storageRoot
  try {
    const { h, state } = await movedReservedJump(storageRoot)
    const id = state.appSessionId, generation = h.host.getSessionGeneration(id)
    h.supervisor.setStatus(id, status)
    h.evicted.length = 0
    expect((await h.host.restartSession(id)).ok).toBe(false)
    h.host.releaseWorkspaceJump(id, state.operationId)
    expect((await h.host.restartSession(id, { workspaceJumpReserved: true })).ok).toBe(false)
    expect(h.host.getSessionGeneration(id)).toBe(generation)
    expect(h.evicted).toEqual([])
    expect(readWorkspaceJump(id)).toEqual(state)
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
})

test('reserved recovery restart still refuses an unfinished move and failed resume preflight', async () => {
  const storageRoot = tempDir(), previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = storageRoot
  try {
    const { h, state } = await movedReservedJump(storageRoot)
    const id = state.appSessionId, generation = h.host.getSessionGeneration(id)
    h.supervisor.setStatus(id, 'disconnected')
    h.evicted.length = 0
    writeSessionRelocation({ version: 1, appSessionId: id, engineSessionId: state.engineSessionId,
      original: state.source, source: state.source, target: state.target, phase: 'moving',
      controls: { mode: 'default' }, backup: join(storageRoot, 'private-backup'), movedAt: 2 })
    const unfinished = await h.host.restartSession(id, { workspaceJumpReserved: true })
    expect(unfinished).toMatchObject({ ok: false, error: { code: 'session_unreachable' } })
    writeSessionRelocation({ version: 1, appSessionId: id, engineSessionId: state.engineSessionId,
      original: state.source, source: state.source, target: state.target, phase: 'complete',
      controls: { mode: 'default' }, backup: join(storageRoot, 'private-backup'), movedAt: 2 })
    rmSync(join(h.storageDir, 'transcripts', `${state.engineSessionId}.jsonl`))
    const missingTranscript = await h.host.restartSession(id, { workspaceJumpReserved: true })
    expect(missingTranscript).toMatchObject({ ok: false, error: { code: 'session_not_found' } })
    expect(h.host.getSessionGeneration(id)).toBe(generation)
    expect(h.host.isWorkspaceJumpReserved(id)).toBe(true)
    expect(h.evicted).toEqual([])
    expect(readWorkspaceJump(id)).toEqual(state)
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
})

test.each(['pending delivery', 'in-flight reservation'] as const)(
  'peer work arriving during park aborts relocation and recovery holds ready until history completes (%s)',
  async workKind => {
  const storageRoot = tempDir()
  const managedStorage = new ManagedStorage({
    appDataBase: join(storageRoot, 'user-data'),
    ownershipDir: join(storageRoot, 'config', 'chat-workspaces'),
  })
  const validateCwd = (cwd: string): CwdValidation =>
    existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false }
  const gate = new AttachmentGate()
  gate.onRendererReady()
  const peerStates = new Map<string, { pending: number; reservations: number }>()
  let childAppSessionId = ''
  let relocationCalls = 0
  const recoveries: SessionId[] = []
  const h = makeHost({
    managedStorage,
    validateCwd,
    prepareSessionRecovery: id => recoveries.push(id),
    peerMoveState: id => peerStates.get(id) ?? { pending: 0, reservations: 0 },
    relocate: async () => { relocationCalls += 1 },
    prepareMoveReplayRecovery: id => {
      gate.clearSession(id)
      gate.startRelocationReplayCoalescing(id)
    },
    cancelMoveReplayCoalescing: id => gate.cancelRelocationReplayCoalescing(id),
  })
  const delivered: unknown[] = []
  h.supervisor.subscribe(event => {
    if (event.type === 'frame') delivered.push(...gate.onFrame(event.sessionId, event.frame))
  })
  const created = await h.host.createManagedChat()
  if (!created.ok) throw new Error(created.error.message)
  const appSessionId = created.value.appSessionId
  // Peer work belongs to a retained child row. Managed parent rows do not
  // themselves have peer deliveries or wake reservations.
  childAppSessionId = randomUUID()
  const childEngineSessionId = randomUUID()
  writeTranscript(h.storageDir, childEngineSessionId)
  await h.registry.upsertOnSpawn({
    appSessionId: childAppSessionId,
    cwd: h.cwd,
    binding: { kind: 'project' },
    engineSessionId: childEngineSessionId,
    createdBy: appSessionId,
  })
  await h.registry.markClean(childAppSessionId)
  peerStates.set(childAppSessionId, { pending: 0, reservations: 0 })
  const engineSessionId = randomUUID()
  h.supervisor.emitReady(appSessionId, engineSessionId)
  emitMoveReadyContext(h.supervisor, appSessionId)
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === engineSessionId)
  delivered.length = 0
  h.supervisor.onSend = (id, message) => {
    if (id === appSessionId && (message as { type?: string }).type === 'app.park') {
      peerStates.set(childAppSessionId, workKind === 'pending delivery'
        ? { pending: 1, reservations: 0 }
        : { pending: 0, reservations: 1 })
      h.supervisor.emitPark(id)
    }
  }

  const moving = h.host.moveSession(appSessionId, h.cwd)
  await settle(() => h.supervisor.spawnedIds.length === 2)
  expect(relocationCalls).toBe(0)
  h.supervisor.emitReady(appSessionId, engineSessionId)
  emitMoveReadyContext(h.supervisor, appSessionId)
  const result = await moving
  expect(result.ok).toBe(false)
  expect(delivered.some(frame => (frame as { kind?: string }).kind === 'ready')).toBe(false)
  expect(relocationCalls).toBe(0)

  expect(recoveries).toEqual([])
  expect(gate.isReplayCoalescing(appSessionId)).toBe(true)
  const replay = {
    kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: appSessionId, replay: true,
    event: { type: 'message', message: { type: 'user', message: { role: 'user', content: 'retained' } } },
  } as never
  expect(gate.onFrame(appSessionId, replay)).toEqual([])
  const complete = { kind: 'history.replay.complete', protocolVersion: PROTOCOL_VERSION, sessionId: appSessionId } as never
  const released = gate.onFrame(appSessionId, complete)
  expect(released).toContainEqual(replay)
  expect(released).toContainEqual(complete)
  expect(gate.isReplayCoalescing(appSessionId)).toBe(false)
  },
)

test('a worker-refused move keeps the reopened conversation behind replay completion', async () => {
  const storageRoot = tempDir()
  const managedStorage = new ManagedStorage({
    appDataBase: join(storageRoot, 'user-data'),
    ownershipDir: join(storageRoot, 'config', 'chat-workspaces'),
  })
  const validateCwd = (cwd: string): CwdValidation =>
    existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false }
  const gate = new AttachmentGate()
  gate.onRendererReady()
  let sourceCachePreservationRequested = false
  const h = makeHost({
    managedStorage,
    validateCwd,
    peerMoveState: () => ({ pending: 0, reservations: 0 }),
    relocate: async () => { throw new Error('injected relocation refusal') },
    prepareMoveReplayRecovery: (id, options) => {
      sourceCachePreservationRequested = options.persistSourceCache
      gate.clearSession(id)
      gate.startRelocationReplayCoalescing(id)
    },
    cancelMoveReplayCoalescing: id => gate.cancelRelocationReplayCoalescing(id),
  })
  const delivered: unknown[] = []
  h.supervisor.subscribe(event => {
    if (event.type === 'frame') delivered.push(...gate.onFrame(event.sessionId, event.frame))
  })
  const created = await h.host.createManagedChat()
  if (!created.ok) throw new Error(created.error.message)
  const appSessionId = created.value.appSessionId
  const engineSessionId = randomUUID()
  h.supervisor.emitReady(appSessionId, engineSessionId)
  emitMoveReadyContext(h.supervisor, appSessionId)
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === engineSessionId)
  delivered.length = 0
  h.supervisor.onSend = (id, message) => {
    if (id === appSessionId && (message as { type?: string }).type === 'app.park') h.supervisor.emitPark(id)
  }

  const moving = h.host.moveSession(appSessionId, h.cwd)
  await settle(() => h.supervisor.spawnedIds.length === 2)
  const display = h.host.listSessions().find(row => row.appSessionId === appSessionId)?.workspaceMove
  expect(display?.phase).toBe('moving')
  expect(display?.target.path).toBe(realpathSync(h.cwd))
  h.supervisor.emitReady(appSessionId, engineSessionId)
  emitMoveReadyContext(h.supervisor, appSessionId)
  const result = await moving
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.message).toBe('Could not move this Chat. Its saved history is retained.')
  expect(h.registry.findSession(appSessionId)?.cwd).toBe(created.value.cwd)
  const failedDisplay = h.host.listSessions().find(row => row.appSessionId === appSessionId)?.workspaceMove
  expect(failedDisplay?.id).toBe(display?.id)
  expect(failedDisplay?.phase).toBe('failed')
  expect(delivered.some(frame => (frame as { kind?: string }).kind === 'ready')).toBe(false)
  expect(sourceCachePreservationRequested).toBe(true)

  const ready = { kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: appSessionId,
    engineSessionId, payload: { type: 'app.ready' } } as never
  expect(gate.isReplayCoalescing(appSessionId)).toBe(true)
  const replay = { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: appSessionId,
    replay: true, event: { type: 'message', message: { type: 'user' } } } as never
  expect(gate.onFrame(appSessionId, replay)).toEqual([])
  const released = gate.onFrame(appSessionId, {
    kind: 'history.replay.complete', protocolVersion: PROTOCOL_VERSION, sessionId: appSessionId,
  } as never)
  expect(released[0]).toMatchObject(ready)
  expect(released).toContainEqual(replay)
})

/* ------------------------------------------------------------------------- *
 * createSession — happy path + engineSessionId bridge + session-added
 * ------------------------------------------------------------------------- */

test('only a new chat on the saved model is told which providers cannot serve it', async () => {
  const h = makeHost({ unusableProviders: () => ({ openai: 'free_plan' }) })
  const spawn = async (over: object) => {
    const created = await h.host.createSession({ cwd: h.cwd, ...over })
    if (!created.ok) throw new Error(created.error.message)
    return h.supervisor.records.get(created.value.appSessionId)?.unusableProviders
  }
  expect(await spawn({})).toEqual({ openai: 'free_plan' })
  expect(await spawn({ model: 'gpt-6-luna' })).toBeUndefined()
  expect(await spawn({ resumeEngineSessionId: crypto.randomUUID() })).toBeUndefined()

  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(created.error.message)
  h.supervisor.records.get(created.value.appSessionId)!.unusableProviders = undefined
  expect((await h.host.restartSession(created.value.appSessionId)).ok).toBe(true)
  expect(h.supervisor.records.get(created.value.appSessionId)?.unusableProviders).toEqual({ openai: 'free_plan' })
})

test('createSession spawns, persists a live row, and emits session-added', async () => {
  const h = makeHost()
  const result = await h.host.createSession({ cwd: h.cwd, title: 'work' })

  expect(result.ok).toBe(true)
  if (!result.ok) return
  const { appSessionId } = result.value
  expect(result.value.status).toBe('spawning')
  expect(result.value.cwd).toBe(h.cwd)
  expect(result.value.title).toBe('work')
  expect(result.value.engineSessionId).toBeNull()
  expect(result.value.forked).toBe(false)

  // Row persisted, live, addressed by the same id, cwd captured.
  const row = h.registry.findSession(appSessionId)
  expect(row?.shutdown).toBeNull()
  expect(row?.cwd).toBe(h.cwd)
  expect(row?.enginePid).toBe(h.supervisor.getSessionProcessId(appSessionId))
  expect(row?.socketPath).toBe(h.supervisor.getSessionSocketPath(appSessionId))

  // Spawn config carried the cwd (fresh spawn = no resume).
  const spawned = h.supervisor.records.get(appSessionId)
  expect(spawned?.cwd).toBe(h.cwd)
  expect(spawned?.resumeEngineSessionId).toBeUndefined()

  expect(h.events.some(e => e.type === 'session-added')).toBe(true)
})

test('managed chats keep separate folders and can rehydrate identity after registry eviction', async () => {
  const storageRoot = tempDir()
  const managedStorage = new ManagedStorage({
    appDataBase: join(storageRoot, 'user-data'),
    ownershipDir: join(storageRoot, 'config', 'chat-workspaces'),
  })
  const validateCwd = (cwd: string): CwdValidation =>
    existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false }
  const h = makeHost({ managedStorage, validateCwd })
  const first = await h.host.createManagedChat()
  const second = await h.host.createManagedChat()
  expect(first.ok && second.ok).toBe(true)
  if (!first.ok || !second.ok) return
  expect(first.value.cwd).not.toBe(second.value.cwd)
  expect(first.value.binding?.kind).toBe('managed')
  expect(h.registry.findSession(first.value.appSessionId)?.binding).toEqual(first.value.binding)
  expect(h.supervisor.records.get(first.value.appSessionId)?.name).toBeUndefined()
  expect(h.supervisor.records.get(first.value.appSessionId)?.recreatedFolderNotice).toBe(false)
  writeFileSync(join(first.value.cwd, 'report.md'), 'first')
  writeFileSync(join(second.value.cwd, 'report.md'), 'second')
  expect(readFileSync(join(first.value.cwd, 'report.md'), 'utf8')).toBe('first')
  expect(readFileSync(join(second.value.cwd, 'report.md'), 'utf8')).toBe('second')

  const engineId = randomUUID()
  h.supervisor.emitReady(first.value.appSessionId, engineId)
  await settle(() => h.registry.findSession(first.value.appSessionId)?.engineSessionId === engineId)
  expect(managedStorage.findByEngineSession(engineId)?.appSessionId).toBe(first.value.appSessionId)
  await h.host.closeSession(first.value.appSessionId)

  // A fresh registry models eviction: the host-owned ledger still establishes
  // the app id, storage binding, and original files for catalog-only history.
  const freshDir = tempDir()
  const freshRegistry = new SessionRegistry({
    storageDir: freshDir,
    transcriptPathFor: (_cwd, id) => join(freshDir, 'transcripts', `${id}.jsonl`),
  })
  writeTranscript(freshDir, engineId)
  const transcriptPath = join(freshDir, 'transcripts', `${engineId}.jsonl`)
  const originalTranscript = readFileSync(transcriptPath, 'utf8')
  const freshSupervisor = new FakeSupervisor()
  const freshHost = new Host({
    supervisor: freshSupervisor as never,
    registry: freshRegistry,
    managedStorage,
    validateCwd,
  })
  const adopted = await freshHost.adoptManagedHistorySession(engineId)
  expect(adopted.ok).toBe(true)
  if (!adopted.ok) return
  expect(adopted.value.appSessionId).toBe(first.value.appSessionId)
  expect(adopted.value.cwd).toBe(first.value.cwd)
  expect(adopted.value.binding).toEqual(first.value.binding)
  expect(freshHost.canPreview(first.value.appSessionId)).toBe(true)

  rmSync(first.value.cwd, { recursive: true, force: true })
  expect(await freshHost.getSessionFolderState(first.value.appSessionId)).toEqual({ ok: true, value: 'missing' })
  expect(freshHost.canPreview(first.value.appSessionId)).toBe(true)
  const refused = await freshHost.restoreSession(first.value.appSessionId)
  expect(refused.ok ? null : refused.error.code).toBe('managed_storage_missing')
  freshSupervisor.throwOnNextSpawn = new Error('temporary spawn failure')
  const firstRecreate = await freshHost.recreateManagedChatFolder(first.value.appSessionId)
  expect(firstRecreate.ok ? null : firstRecreate.error.code).toBe('spawn_failed')
  if (first.value.binding?.kind !== 'managed') throw new Error('expected managed binding')
  expect(managedStorage.wasRecreated(first.value.binding)).toBe(true)
  expect(readFileSync(transcriptPath, 'utf8')).toBe(originalTranscript)
  expect(existsSync(join(first.value.cwd, 'tmp'))).toBe(true)
  expect(existsSync(join(first.value.cwd, 'report.md'))).toBe(false)
  writeFileSync(join(first.value.cwd, 'keep.txt'), 'created after failed start')

  const retriedRecreate = await freshHost.recreateManagedChatFolder(first.value.appSessionId)
  expect(retriedRecreate.ok).toBe(true)
  expect(freshSupervisor.records.get(first.value.appSessionId)?.recreatedFolderNotice).toBe(true)
  expect(readFileSync(transcriptPath, 'utf8')).toBe(originalTranscript)
  expect(readFileSync(join(first.value.cwd, 'keep.txt'), 'utf8')).toBe('created after failed start')
  freshSupervisor.emitReady(first.value.appSessionId, engineId)
  await settle(() => freshRegistry.findSession(first.value.appSessionId)?.engineSessionId === engineId)
  const restarted = await freshHost.restartSession(first.value.appSessionId)
  expect(restarted.ok).toBe(true)
  expect(freshSupervisor.records.get(first.value.appSessionId)?.recreatedFolderNotice).toBe(true)
})

test('another app-data profile cannot preview or resume a managed chat with shared ownership records', async () => {
  const root = tempDir()
  const ownershipDir = join(root, 'config', 'chat-workspaces')
  const owner = new ManagedStorage({ appDataBase: join(root, 'first-profile'), ownershipDir })
  const h = makeHost({
    managedStorage: owner,
    validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
  })
  const created = await h.host.createManagedChat()
  if (!created.ok || created.value.binding?.kind !== 'managed') throw new Error('expected managed chat')
  const engineId = randomUUID()
  h.supervisor.emitReady(created.value.appSessionId, engineId)
  await settle(() => h.registry.findSession(created.value.appSessionId)?.engineSessionId === engineId)
  writeTranscript(h.storageDir, engineId)
  await h.host.closeSession(created.value.appSessionId)
  expect(h.host.canResume(created.value.appSessionId)).toBe(true)
  expect(h.host.canPreview(created.value.appSessionId)).toBe(true)

  const foreign = new Host({
    supervisor: new FakeSupervisor() as never,
    registry: h.registry,
    managedStorage: new ManagedStorage({ appDataBase: join(root, 'second-profile'), ownershipDir }),
    validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
  })
  expect(foreign.canResume(created.value.appSessionId)).toBe(false)
  expect(foreign.canPreview(created.value.appSessionId)).toBe(false)
  const restore = await foreign.restoreSession(created.value.appSessionId)
  expect(restore.ok ? null : restore.error.code).toBe('managed_storage_invalid')
})

test('startup skips ownership reads for project paths that cannot be managed folders', async () => {
  const root = tempDir()
  const ownershipDir = join(root, 'config', 'chat-workspaces')
  const storage = new ManagedStorage({ appDataBase: join(root, 'user-data'), ownershipDir })
  const owned = storage.create()
  if (!owned.ok) throw new Error('expected managed chat')
  const engineSessionId = randomUUID()
  const appSessionId = randomUUID()
  expect(storage.recordSessionIdentity(owned.binding, appSessionId, engineSessionId)).toBe(true)
  const managedRoot = join(owned.cwd, '..')
  const alias = join(root, owned.binding.storageId)
  symlinkSync(owned.cwd, alias)
  const paths = [
    alias,
    join(`${managedRoot}-other`, owned.binding.storageId),
    join(managedRoot, 'nested', owned.binding.storageId),
    join(managedRoot, 'project-without-a-storage-id'),
  ]
  const storageDir = tempDir()
  const registry = new SessionRegistry({
    storageDir,
    transcriptPathFor: (_cwd, id) => join(storageDir, 'transcripts', `${id}.jsonl`),
  })
  const sessions = paths.map((cwd, index) => ({
    cwd,
    // The first row carries the original identity, as a moved chat might.
    appSessionId: index === 0 ? appSessionId : randomUUID(),
    engineSessionId: index === 0 ? engineSessionId : randomUUID(),
    shutdown: 'clean',
  }))
  for (const row of sessions) writeTranscript(storageDir, row.engineSessionId)
  writeFileSync(registry.filePath, JSON.stringify({ registryVersion: REGISTRY_VERSION, sessions }))

  const reads = spyOn(fs, 'readFileSync')
  try {
    const host = new Host({
      supervisor: new FakeSupervisor() as never,
      registry,
      managedStorage: storage,
      validateCwd: cwd => ({ ok: true, realpath: cwd }),
      launched: registry.launch(),
    })
    await host.whenReady()
    expect(registry.sessions.map(row => row.binding)).toEqual(paths.map(() => ({ kind: 'project' })))
    const filePathsRead = reads.mock.calls.map(([path]) => path).filter(path => typeof path === 'string')
    const ownerPrefix = join(ownershipDir, 'managed-storage', owned.binding.storageRootId) + sep
    expect(filePathsRead.filter(path => path.startsWith(ownerPrefix))).toHaveLength(0)
    expect(filePathsRead.filter(path => path.startsWith(join(ownershipDir, 'managed-storage-root-')))).toHaveLength(1)
  } finally {
    reads.mockRestore()
  }
})

test.each([
  { rootRecord: 'profile', folder: 'available' },
  { rootRecord: 'legacy', folder: 'missing' },
])('a stripped managed binding is repaired with a $rootRecord root and $folder folder before peer naming', async ({ rootRecord, folder }) => {
  const storageRoot = tempDir()
  const ownershipDir = join(storageRoot, 'config', 'chat-workspaces')
  const managedStorage = new ManagedStorage({
    appDataBase: join(storageRoot, 'user-data'),
    ownershipDir,
  })
  const validateCwd = (cwd: string): CwdValidation =>
    existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false }
  const h = makeHost({ managedStorage, validateCwd })
  const created = await h.host.createManagedChat()
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const engineId = randomUUID()
  h.supervisor.emitReady(created.value.appSessionId, engineId)
  await settle(() => h.registry.findSession(created.value.appSessionId)?.engineSessionId === engineId)
  writeTranscript(h.storageDir, engineId)
  await h.host.closeSession(created.value.appSessionId)

  const document = JSON.parse(readFileSync(h.registry.filePath, 'utf8')) as {
    sessions: Array<Record<string, unknown>>
  }
  const row = document.sessions.find(item => item.appSessionId === created.value.appSessionId)!
  delete row.binding
  row.name = 'StalePeerName'
  const otherAppSessionId = randomUUID()
  document.sessions.push({ ...row, appSessionId: otherAppSessionId, name: 'OtherPeerName' })
  writeFileSync(h.registry.filePath, JSON.stringify(document))
  if (rootRecord === 'legacy') {
    const scopedRecord = readdirSync(ownershipDir).find(name => name.startsWith('managed-storage-root-'))
    if (!scopedRecord) throw new Error('expected profile root record')
    renameSync(join(ownershipDir, scopedRecord), join(ownershipDir, 'managed-storage-root.json'))
  }
  if (folder === 'missing') rmSync(created.value.cwd, { recursive: true })

  const freshRegistry = new SessionRegistry({
    storageDir: h.storageDir,
    transcriptPathFor: (_cwd, id) => join(h.storageDir, 'transcripts', `${id}.jsonl`),
  })
  const freshHost = new Host({
    supervisor: new FakeSupervisor() as never,
    registry: freshRegistry,
    managedStorage,
    validateCwd,
    launched: freshRegistry.launch(),
  })
  const state = await freshHost.getSessionFolderState(created.value.appSessionId)
  expect(state).toEqual({ ok: true, value: folder })
  const restored = freshRegistry.findSession(created.value.appSessionId)
  expect(restored?.binding).toEqual(created.value.binding)
  expect(restored?.name).toBeUndefined()
  expect(freshRegistry.findSession(otherAppSessionId)?.binding).toEqual({ kind: 'project' })
  expect(freshHost.listSessions().find(item => item.appSessionId === created.value.appSessionId)?.binding)
    .toEqual(created.value.binding)
})

test('a managed branch is discoverable from durable ownership before its first open', async () => {
  const storageRoot = tempDir()
  const managedStorage = new ManagedStorage({
    appDataBase: join(storageRoot, 'user-data'),
    ownershipDir: join(storageRoot, 'config', 'chat-workspaces'),
  })
  const validateCwd = (cwd: string): CwdValidation =>
    existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false }
  const h = makeHost({ managedStorage, validateCwd })
  const source = await h.host.createManagedChat()
  expect(source.ok).toBe(true)
  if (!source.ok) return
  if (source.value.binding?.kind !== 'managed') throw new Error('expected managed binding')
  const branchEngineId = randomUUID()
  expect(h.host.recordManagedBranch(source.value.appSessionId, branchEngineId)).toBe(true)
  const owned = managedStorage.findByEngineSession(branchEngineId)
  if (!owned) throw new Error('expected durable branch identity')
  expect(owned?.appSessionId).not.toBe(source.value.appSessionId)
  expect(owned.binding).toEqual(source.value.binding)
  expect(h.host.recordManagedBranch(source.value.appSessionId, branchEngineId)).toBe(true)
  expect(managedStorage.findByEngineSession(branchEngineId)?.appSessionId).toBe(owned.appSessionId)

  const freshDir = tempDir()
  const registry = new SessionRegistry({
    storageDir: freshDir,
    transcriptPathFor: (_cwd, id) => join(freshDir, 'transcripts', `${id}.jsonl`),
  })
  writeTranscript(freshDir, branchEngineId)
  const restarted = new Host({
    supervisor: new FakeSupervisor() as never,
    registry,
    managedStorage,
    validateCwd,
  })
  const adopted = await restarted.adoptManagedHistorySession(branchEngineId, 'Branch', true)
  expect(adopted.ok).toBe(true)
  if (adopted.ok) {
    expect(adopted.value.appSessionId).toBe(owned.appSessionId)
    expect(adopted.value.binding).toEqual(source.value.binding)
    expect(adopted.value.forked).toBe(true)
  }
})

test('managed submit waits for a durable ready identity after storage failure', async () => {
  const storageRoot = tempDir()
  const ownershipDir = join(storageRoot, 'config', 'chat-workspaces')
  const managedStorage = new ManagedStorage({
    appDataBase: join(storageRoot, 'user-data'),
    ownershipDir,
  })
  const validateCwd = (cwd: string): CwdValidation =>
    existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false }
  const h = makeHost({ managedStorage, validateCwd })
  const created = await h.host.createManagedChat()
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const engineId = randomUUID()

  // An invalid root record makes `readRoot` throw on the ready callback. The
  // callback must settle, and a submit must remain blocked until repair.
  const record = readdirSync(ownershipDir).find(name => name.startsWith('managed-storage-root-'))
  if (!record) throw new Error('expected managed root record')
  const recordPath = join(ownershipDir, record)
  const validRoot = readFileSync(recordPath, 'utf8')
  writeFileSync(recordPath, '{broken')
  h.supervisor.emitReady(created.value.appSessionId, engineId)
  await settle(() => h.registry.findSession(created.value.appSessionId)?.engineSessionId === engineId)
  expect(h.host.ensureManagedSubmitIdentity(created.value.appSessionId)).toBe(false)
  writeFileSync(recordPath, validRoot)
  expect(h.host.ensureManagedSubmitIdentity(created.value.appSessionId)).toBe(true)
  if (created.value.binding?.kind !== 'managed') throw new Error('expected managed binding')
  expect(managedStorage.hasSessionIdentity(created.value.binding, created.value.appSessionId, engineId)).toBe(true)
})

// Opening a session from history is a `createSession` with a resume target and a
// FRESH appSessionId, so it takes the new-row path. Before this, the row carried
// no engine id until the ready frame echoed one back — and for that whole window
// the renderer could not join it to its own transcript entry
// (`sessionsCatalogState.ts` keys the merge on `engineSessionId`), so it both
// duplicated the history row and sorted to the top of the sidebar on
// `createdAtMs` as if it were brand-new activity (`sidebarState.ts`
// `sidebarActivityKey`). The visible symptom was a row jumping to the top on
// open and then dropping back once the frame landed.
test('a resume-create exposes engineSessionId immediately, before any ready frame', async () => {
  const h = makeHost()
  const result = await h.host.createSession({
    cwd: h.cwd,
    resumeEngineSessionId: 'engine-history-7',
  })

  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.status).toBe('spawning')
  // The descriptor the renderer sees FIRST already carries the id.
  expect(result.value.engineSessionId).toBe('engine-history-7')
  expect(h.registry.findSession(result.value.appSessionId)?.engineSessionId).toBe(
    'engine-history-7',
  )
  // And the resume still reaches the sidecar unchanged.
  expect(
    h.supervisor.records.get(result.value.appSessionId)?.resumeEngineSessionId,
  ).toBe('engine-history-7')
  expect(result.value.forked).toBe(false)
})

test('trusted fork provenance survives descriptor projection, close/restore, and restart', async () => {
  const h = makeHost()
  writeTranscript(h.storageDir, 'engine-fork-7')
  const created = await h.host.createSession({
    cwd: h.cwd,
    resumeEngineSessionId: 'engine-fork-7',
    forked: true,
  })

  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  expect(created.value.forked).toBe(true)
  expect(h.registry.findSession(appSessionId)?.forked).toBe(true)
  expect(
    h.events.find(
      event =>
        event.type === 'session-added' &&
        event.session.appSessionId === appSessionId,
    ),
  ).toMatchObject({ session: { forked: true } })

  expect((await h.host.closeSession(appSessionId)).ok).toBe(true)
  const restored = await h.host.restoreSession(appSessionId)
  expect(restored.ok).toBe(true)
  if (!restored.ok) return
  expect(restored.value.forked).toBe(true)

  expect((await h.host.restartSession(appSessionId)).ok).toBe(true)
  expect(h.registry.findSession(appSessionId)?.forked).toBe(true)
  expect(
    h.host.listSessions().find(session => session.appSessionId === appSessionId)
      ?.forked,
  ).toBe(true)
})

test('concurrent restores elect one owner without replacing its new sidecar', async () => {
  const h = makeHost()
  writeTranscript(h.storageDir, 'engine-restore-race')
  const created = await h.host.createSession({
    cwd: h.cwd,
    resumeEngineSessionId: 'engine-restore-race',
  })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  await h.host.closeSession(created.value.appSessionId)

  const [winner, loser] = await Promise.all([
    h.host.restoreSession(created.value.appSessionId),
    h.host.restoreSession(created.value.appSessionId),
  ])

  expect([winner, loser].filter(result => result.ok)).toHaveLength(1)
  expect([winner, loser].filter(result => !result.ok)).toHaveLength(1)
  expect(h.supervisor.records.get(created.value.appSessionId)?.status).toBe('spawning')
  expect(h.registry.findSession(created.value.appSessionId)?.shutdown).toBeNull()
})

test('ready frame bridges engineSessionId into the row and emits session-status', async () => {
  const h = makeHost()
  const result = await h.host.createSession({ cwd: h.cwd })
  expect(result.ok).toBe(true)
  if (!result.ok) return
  const { appSessionId } = result.value

  h.events.length = 0
  h.supervisor.emitReady(appSessionId, 'engine-abc')
  await settle(() => h.events.some(e => e.type === 'session-status'))

  expect(h.registry.findSession(appSessionId)?.engineSessionId).toBe('engine-abc')
  const statusEvent = h.events.find(e => e.type === 'session-status')
  expect(statusEvent).toBeDefined()
  if (statusEvent?.type === 'session-status') {
    expect(statusEvent.session.status).toBe('ready')
    expect(statusEvent.session.engineSessionId).toBe('engine-abc')
    // A LIVE ready session is NOT a restore candidate — restorable is set only
    // when no process is live (app/shared/hostApi.ts:74). It becomes restorable
    // on close/crash (see the closeSession test), never while ready.
    expect(statusEvent.session.restorable).toBe(false)
  }
})

test('CC-2: a live result event frame stamps lastMessageSentAt and surfaces it; replay/user/non-message frames do NOT', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-1')
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-1')

  // Opening/attaching a session (create + ready frame) has SENT nothing.
  expect(h.registry.findSession(appSessionId)?.lastMessageSentAt).toBeNull()

  // NONE of: a replayed turn-end (open/restore history), a live user/tool_result
  // frame (we key on `result`, not `user`), or a live non-message event frame
  // (goal snapshot) may stamp recency.
  h.supervisor.emitEventFrame(
    appSessionId,
    { type: 'message', message: { type: 'result', subtype: 'success' } },
    { replay: true },
  )
  h.supervisor.emitEventFrame(appSessionId, {
    type: 'message',
    message: { type: 'user', message: { role: 'user', content: [] } },
  })
  h.supervisor.emitEventFrame(appSessionId, { type: 'goal.snapshot', snapshot: null })
  // Let any (erroneous) async bump drain, then assert it never happened.
  await drain()
  expect(h.registry.findSession(appSessionId)?.lastMessageSentAt).toBeNull()

  // A live (non-replay) `result` frame = a turn actually ran → stamp + surface
  // the refreshed descriptor so the sidebar's recency updates live.
  h.events.length = 0
  const before = Date.now()
  h.supervisor.emitEventFrame(appSessionId, {
    type: 'message',
    message: { type: 'result', subtype: 'success' },
  })
  // Settle on the EMITTED event, not the in-memory field: markMessageSent sets
  // the field before its persist resolves and before emitStatus fires, so the
  // event is the later, complete signal.
  await settle(() => h.events.some(e => e.type === 'session-status'))

  const stamped = h.registry.findSession(appSessionId)?.lastMessageSentAt
  expect(typeof stamped).toBe('number')
  expect(stamped as number).toBeGreaterThanOrEqual(before)
  // The descriptor carries the field through to the renderer (mapping wired).
  const statusEvent = h.events.find(e => e.type === 'session-status')
  expect(statusEvent).toBeDefined()
  if (statusEvent?.type === 'session-status') {
    expect(statusEvent.session.lastMessageSentAt).toBe(stamped ?? null)
  }
})

/* ------------------------------------------------------------------------- *
 * HC1 — invalid_cwd
 * ------------------------------------------------------------------------- */

test('setTitle — persists on the row, surfaces the descriptor, caps length, no-ops on empty/bad id', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value

  const before = h.events.length
  await h.host.setTitle(appSessionId, 'Fix login button')

  // Durable on the row AND surfaced on the descriptor (the sidebar's source).
  expect(h.registry.findSession(appSessionId)?.title).toBe('Fix login button')
  expect(
    h.host.listSessions().find(s => s.appSessionId === appSessionId)?.title,
  ).toBe('Fix login button')
  // A HostEvent was emitted so the renderer relabels the tab/sidebar live.
  expect(h.events.length).toBeGreaterThan(before)

  // Empty title is a no-op — never clobbers a real title with a blank.
  await h.host.setTitle(appSessionId, '')
  expect(h.registry.findSession(appSessionId)?.title).toBe('Fix login button')

  // Length-capped to MAX_SESSION_TITLE_CHARS (200).
  await h.host.setTitle(appSessionId, 'x'.repeat(500))
  expect(h.registry.findSession(appSessionId)?.title?.length).toBe(200)

  // A malformed id resolves to a silent no-op (defensive; never throws).
  await expect(
    h.host.setTitle('not-a-uuid' as never, 'ignored'),
  ).resolves.toBeUndefined()
})

test('setTitle surfaces titleUpdatedAt on the descriptor (the renderer title-precedence input)', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  const find = () =>
    h.host.listSessions().find(s => s.appSessionId === appSessionId) ?? null

  // A session created without a title recorded no intent — null, so the renderer
  // lets any real transcript title win.
  expect(created.value.titleUpdatedAt).toBeNull()
  expect(find()?.titleUpdatedAt).toBeNull()

  const before = Date.now()
  await h.host.setTitle(appSessionId, 'Fix login button')
  const stamped = find()?.titleUpdatedAt
  expect(typeof stamped).toBe('number')
  expect(stamped!).toBeGreaterThanOrEqual(before)
})

test('createSession rejects a cwd that is not an existing directory (invalid_cwd)', async () => {
  const h = makeHost()
  const result = await h.host.createSession({ cwd: '/no/such/dir' })
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.error.code).toBe('invalid_cwd')
  // Nothing spawned, no row written.
  expect(h.supervisor.records.size).toBe(0)
  expect(h.registry.sessions.length).toBe(0)
})

test('createSession rejects an empty/absent cwd (invalid_cwd) without touching validateCwd', async () => {
  const h = makeHost()
  for (const bad of ['', undefined, null, 42, {}]) {
    const result = await h.host.createSession({ cwd: bad as never })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_cwd')
  }
  expect(h.supervisor.records.size).toBe(0)
})

test('createSession canonicalizes the cwd — the row + spawn use the realpath', async () => {
  const h = makeHost({
    validateCwd: (c: string) =>
      c === '/link/to/proj'
        ? { ok: true, realpath: '/real/proj' }
        : { ok: false },
  })
  const result = await h.host.createSession({ cwd: '/link/to/proj' })
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.cwd).toBe('/real/proj')
  expect(h.supervisor.records.get(result.value.appSessionId)?.cwd).toBe('/real/proj')
})

/* ------------------------------------------------------------------------- *
 * spawn_failed
 * ------------------------------------------------------------------------- */

test('createSession reports spawn_failed when the supervisor throws, and marks the dead row clean', async () => {
  const h = makeHost()
  h.supervisor.throwOnNextSpawn = new Error('socket path too long')
  const result = await h.host.createSession({ cwd: h.cwd })

  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.error.code).toBe('spawn_failed')
  // The row we pre-wrote is marked clean (not a phantom live crash) + removed.
  const rows = h.registry.sessions
  expect(rows.length).toBe(1)
  expect(rows[0]?.shutdown).toBe('clean')
  expect(h.events.some(e => e.type === 'session-removed')).toBe(true)
})

/* ------------------------------------------------------------------------- *
 * HC4 — session_limit (rate cap + row cap)
 * ------------------------------------------------------------------------- */

function branchGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).replace(/\n$/, '')
}

function initializeBranchRepo(cwd: string): void {
  branchGit(cwd, 'init', '-b', 'main')
  branchGit(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial')
  branchGit(cwd, 'branch', 'target')
}

async function readyBranchChat(h: Harness, openingCwd: string, actualCwd = openingCwd): Promise<SessionId> {
  const created = await h.host.createSession({ cwd: openingCwd })
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  const engineId = randomUUID()
  h.supervisor.emitReady(id, engineId)
  await settle(() => h.registry.findSession(id)?.engineSessionId === engineId)
  h.supervisor.emit({
    type: 'frame', sessionId: id,
    frame: { kind: 'activity', protocolVersion: PROTOCOL_VERSION, sessionId: id, presence: 'idle',
      workspace: { cwd: actualCwd, lastWorkingBranch: 'main' } },
  })
  return id
}

function branchCoordinator(
  h: Harness,
  transfers: Array<[SessionId, SessionId]> = [],
  transferFiles?: (from: SessionId, to: SessionId) => void,
  closeRequested?: (id: SessionId) => boolean,
) {
  return createWorkspaceBranchSwitcher({
    host: h.host,
    closeRequested,
    switchingSessionIds: new Set(),
    sessionsWithSubmit: new Set(),
    isWorkspaceReserved: () => false,
    isLive: id => h.supervisor.records.has(id),
    validateCwd: cwd => ({ ok: existsSync(cwd) }),
    transferFiles: (from, to) => { transfers.push([from, to]); transferFiles?.(from, to) },
    log: message => h.logs.push(message),
  })
}

test('main branch transaction guards the actual checkout, not another chat opening folder', async () => {
  const h = makeHost({ validateCwd: cwd => ({ ok: true, realpath: cwd }) })
  initializeBranchRepo(h.cwd)
  const outside = tempDir()
  initializeBranchRepo(outside)
  const source = await readyBranchChat(h, h.cwd)
  const other = await readyBranchChat(h, outside, h.cwd)
  const switchBranch = branchCoordinator(h)
  const refused = await switchBranch(source, 'target')
  expect(refused.ok).toBe(false)
  if (!refused.ok) expect(refused.error.message).toContain('other live sessions')
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
  // The same other chat now actually works elsewhere. Its opening folder
  // remains irrelevant and no longer blocks the target checkout.
  h.supervisor.emit({
    type: 'frame', sessionId: other,
    frame: { kind: 'activity', protocolVersion: PROTOCOL_VERSION, sessionId: other, presence: 'idle',
      workspace: { cwd: outside, lastWorkingBranch: 'main' } },
  })
  const switched = await switchBranch(source, 'target')
  expect(switched.ok).toBe(true)
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('target')
})

test('main branch transaction uses entered worktree cwd and reserves before Git mutation', async () => {
  const h = makeHost({ validateCwd: cwd => ({ ok: true, realpath: cwd }) })
  initializeBranchRepo(h.cwd)
  const worktree = join(h.storageDir, 'entered-worktree')
  branchGit(h.cwd, 'worktree', 'add', '-b', 'entered', worktree)
  const source = await readyBranchChat(h, h.cwd, worktree)
  const admitted = h.host.beginBranchReplacement.bind(h.host)
  h.host.beginBranchReplacement = id => {
    expect(branchGit(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe('entered')
    const result = admitted(id)
    if (result.ok) writeFileSync(join(h.cwd, '.git', 'reserved-before-switch'), '')
    return result
  }
  const hook = join(h.cwd, '.git', 'hooks', 'post-checkout')
  writeFileSync(hook, `#!/bin/sh\ntest -f "${join(h.cwd, '.git', 'reserved-before-switch')}"\n`)
  chmodSync(hook, 0o755)
  const transfers: Array<[SessionId, SessionId]> = []
  const result = await branchCoordinator(h, transfers)(source, 'target')
  expect(result.ok).toBe(true)
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
  expect(branchGit(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe('target')
  if (result.ok) {
    expect(h.supervisor.records.get(result.value.appSessionId)?.cwd).toBe(worktree)
    expect(transfers).toEqual([[source, result.value.appSessionId]])
  }
})

test('a worktree return during async Git preflight is refused until branch handoff settles', async () => {
  const h = makeHost({ validateCwd: cwd => ({ ok: true, realpath: cwd }) })
  initializeBranchRepo(h.cwd)
  const worktree = join(h.storageDir, 'independent-worktree')
  branchGit(h.cwd, 'worktree', 'add', '-b', 'independent', worktree)
  const source = await readyBranchChat(h, h.cwd)
  const other = await readyBranchChat(h, h.cwd, worktree)
  const observe = h.host.getWorkspaceObservation.bind(h.host)
  let transitionAttempted = false
  let attempted!: () => void
  const attemptedTransition = new Promise<void>(resolve => { attempted = resolve })
  h.host.getWorkspaceObservation = id => {
    const snapshot = observe(id)
    if (id === other && !transitionAttempted) {
      transitionAttempted = true
      // Schedule after the observation is captured, during real subprocess
      // preflight, rather than relying on another last-moment observation.
      setImmediate(() => {
        expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
        expect(h.host.beginWorkspaceTransition(other, 'return-during-preflight')).toBe(false)
        attempted()
      })
    }
    return snapshot
  }
  const switching = branchCoordinator(h)(source, 'target')
  await attemptedTransition
  const result = await switching
  expect(transitionAttempted).toBe(true)
  expect(result.ok).toBe(true)
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('target')
  expect(branchGit(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe('independent')
  expect(observe(other)?.cwd).toBe(worktree)
  expect(h.host.beginWorkspaceTransition(other, 'return-after-handoff')).toBe(true)
  expect(h.host.finishWorkspaceTransition(other, 'return-after-handoff', h.cwd)).toBe(true)
})

test('an admitted worktree return excludes branch mutation until its fresh observation is published', async () => {
  const h = makeHost({ validateCwd: cwd => ({ ok: true, realpath: cwd }) })
  initializeBranchRepo(h.cwd)
  const worktree = join(h.storageDir, 'independent-worktree')
  branchGit(h.cwd, 'worktree', 'add', '-b', 'independent', worktree)
  const source = await readyBranchChat(h, h.cwd)
  const other = await readyBranchChat(h, h.cwd, worktree)
  expect(h.host.beginWorkspaceTransition(other, 'return-first')).toBe(true)
  expect((await branchCoordinator(h)(source, 'target')).ok).toBe(false)
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
  expect(h.host.finishWorkspaceTransition(other, 'wrong-operation', h.cwd)).toBe(false)
  expect(h.host.beginBranchReplacement(source).ok).toBe(false)
  expect(h.host.finishWorkspaceTransition(other, 'return-first', h.cwd)).toBe(true)
  expect(h.host.getWorkspaceObservation(other)?.cwd).toBe(h.cwd)
  const refused = await branchCoordinator(h)(source, 'target')
  expect(refused.ok).toBe(false)
  if (!refused.ok) expect(refused.error.message).toContain('other live sessions')
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
})

test('uncertain transition holds do not expire, but closing or restarting the owner releases them', async () => {
  const h = makeHost()
  const source = await readyBranchChat(h, h.cwd)
  const other = await readyBranchChat(h, h.cwd)
  expect(h.host.beginWorkspaceTransition(other, 'lost-reply')).toBe(true)
  h.setNow(h.now() + 1_000_000)
  expect(h.host.beginBranchReplacement(source).ok).toBe(false)
  // A ready frame may come from a reconnect, not a new process.
  h.supervisor.emitReady(other, randomUUID())
  expect(h.host.beginBranchReplacement(source).ok).toBe(false)
  await h.supervisor.restartSession(other, { cwd: h.cwd })
  h.supervisor.emitReady(other, randomUUID())
  expect(h.host.beginBranchReplacement(source).ok).toBe(true)
  h.host.endBranchSwitch()
  expect(h.host.beginWorkspaceTransition(other, 'close-before-finish')).toBe(true)
  await h.host.closeSession(other)
  expect(h.host.beginBranchReplacement(source).ok).toBe(true)
  h.host.endBranchSwitch()
})

test('main branch transaction refuses the rate limit before Git moves', async () => {
  const h = makeHost()
  initializeBranchRepo(h.cwd)
  const source = await readyBranchChat(h, h.cwd)
  for (let i = 1; i < MAX_SPAWNS_PER_WINDOW; i++) {
    const extra = await h.host.createSession({ cwd: h.cwd })
    if (!extra.ok) throw new Error(extra.error.message)
    await h.host.closeSession(extra.value.appSessionId)
  }
  const transfers: Array<[SessionId, SessionId]> = []
  const result = await branchCoordinator(h, transfers)(source, 'target')
  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.error.code).toBe('session_limit')
    expect(result.error.message).toBe('Wait a moment before switching branches.')
  }
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
  expect(h.supervisor.records.has(source)).toBe(true)
  expect(transfers).toEqual([])
})

test('main branch transaction reports checkout movement without retiring the original on failed handoff below cap', async () => {
  const h = makeHost()
  initializeBranchRepo(h.cwd)
  const source = await readyBranchChat(h, h.cwd)
  h.supervisor.throwOnNextSpawn = new Error('cannot spawn replacement')
  const transfers: Array<[SessionId, SessionId]> = []
  const result = await branchCoordinator(h, transfers)(source, 'target')
  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect('branchChanged' in result && result.branchChanged).toBe(true)
    expect(result.error.message).toContain('new chat could not start')
  }
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('target')
  expect(h.supervisor.records.has(source)).toBe(true)
  expect(transfers).toEqual([])
  expect(h.events.some(event => event.type === 'session-removed' && event.appSessionId === source)).toBe(false)
})

test('main branch transaction preserves Git partial success without spawning or transferring files', async () => {
  const h = makeHost()
  initializeBranchRepo(h.cwd)
  const source = await readyBranchChat(h, h.cwd)
  const hook = join(h.cwd, '.git', 'hooks', 'post-checkout')
  writeFileSync(hook, '#!/bin/sh\nmv .git .git-hidden\n')
  chmodSync(hook, 0o755)
  let replacementCalls = 0
  const complete = h.host.completeBranchReplacement.bind(h.host)
  h.host.completeBranchReplacement = async cwd => { replacementCalls++; return complete(cwd) }
  const transfers: Array<[SessionId, SessionId]> = []
  const result = await branchCoordinator(h, transfers)(source, 'target')
  expect(!result.ok && 'branchChanged' in result && result.branchChanged).toBe(true)
  expect(branchGit(h.cwd, '--git-dir', join(h.cwd, '.git-hidden'), 'symbolic-ref', '--short', 'HEAD')).toBe('target')
  expect(replacementCalls).toBe(0)
  expect(transfers).toEqual([])
  expect(h.supervisor.records.has(source)).toBe(true)
  expect((await h.host.createSession({ cwd: h.cwd })).ok).toBe(true)
})

test('main branch transaction does not transfer file capabilities when closing the original fails', async () => {
  const h = makeHost()
  initializeBranchRepo(h.cwd)
  const source = await readyBranchChat(h, h.cwd)
  const tokens = createAttachmentFileTokenStore()
  const file = tokens.mint(source, '/private/unsent.md')
  const transfers: Array<[SessionId, SessionId]> = []
  h.host.closeSession = async () => ({ ok: false, error: { code: 'session_unreachable', message: 'close failed' } })
  const result = await branchCoordinator(h, transfers, (from, to) => tokens.transfer(from, to))(source, 'target')
  expect(!result.ok && 'branchChanged' in result && result.branchChanged).toBe(true)
  if (!result.ok) expect(result.error.message).toContain('previous chat could not close')
  expect(transfers).toEqual([])
  expect(tokens.resolve(source, file.token)).toBe('/private/unsent.md')
  expect(h.supervisor.records.has(source)).toBe(true)
})

test('main branch transaction at cap retains the original tab and file capability on failed replacement', async () => {
  const h = makeHost()
  initializeBranchRepo(h.cwd)
  const source = await readyBranchChat(h, h.cwd)
  const { MAX_LIVE_SESSIONS } = await import('../shared/hostApi.js')
  // Unrelated live processes also report their actual cwd, so the receiving
  // guard must let them pass before exercising replacement-capacity handling.
  const outside = tempDir()
  initializeBranchRepo(outside)
  for (let i = 1; i < MAX_LIVE_SESSIONS; i++) {
    h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
    await readyBranchChat(h, h.cwd, outside)
  }
  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const tokens = createAttachmentFileTokenStore()
  const file = tokens.mint(source, '/private/unsent.md')
  const transfers: Array<[SessionId, SessionId]> = []
  const switchBranch = branchCoordinator(h, transfers, (from, to) => tokens.transfer(from, to))
  const originalDescriptor = h.host.listSessions().find(row => row.appSessionId === source)!
  const originalShell = reduceShellState(createShellState(), { type: 'session-added', session: originalDescriptor })
  const eventStart = h.events.length
  h.supervisor.throwOnNextSpawn = new Error('cannot spawn at cap')
  const result = await switchBranch(source, 'target')
  expect(result.ok).toBe(false)
  expect(!result.ok && 'branchChanged' in result && result.branchChanged).toBe(true)
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('target')
  expect(h.supervisor.records.has(source)).toBe(false)
  expect(h.registry.findSession(source)).toBeDefined()
  expect(h.events.some(event => event.type === 'session-removed' && event.appSessionId === source)).toBe(false)
  expect(tokens.resolve(source, file.token)).toBe('/private/unsent.md')
  expect(transfers).toEqual([])
  const updatedShell = h.events.slice(eventStart).reduce(reduceShellState, originalShell)
  const hydratedShell = mergeRosterSnapshot(updatedShell, h.host.listSessions(), new Set())
  expect(hydratedShell.byId[source]).toEqual(originalDescriptor)
  expect(hydratedShell.tabs[source]).toBe(true)
})

test('branch readout addresses one host row without enumerating the session roster', async () => {
  const h = makeHost()
  initializeBranchRepo(h.cwd)
  const id = await readyBranchChat(h, h.cwd)
  h.host.listSessions = () => { throw new Error('Readout enumerated all sessions') }
  const reader = createSessionBranchReader({
    host: () => h.host,
    isLive: candidate => h.supervisor.records.has(candidate),
    readSaved: async () => { throw new Error('Live readout started a saved-history worker') },
  })
  expect(await reader(id)).toEqual({ ok: true, value: { current: 'main', recordedBranch: 'main' } })
  expect(h.host.getSessionDescriptor({ id })).toBeUndefined()
})

test('branch replacement reserves rate before checkout and retains the original on spawn failure', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const id = created.value.appSessionId
  h.supervisor.emitReady(id, randomUUID())
  expect(h.host.beginBranchReplacement(id).ok).toBe(true)
  expect((await h.host.createSession({ cwd: h.cwd })).ok).toBe(false)
  h.supervisor.throwOnNextSpawn = new Error('replacement failed')
  expect((await h.host.completeBranchReplacement(h.cwd)).ok).toBe(false)
  expect(h.supervisor.records.has(id)).toBe(true)
  h.host.endBranchSwitch()
  expect((await h.host.createSession({ cwd: h.cwd })).ok).toBe(true)
})

test('branch replacement transfers the saturated live slot without increasing the cap', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('fixture create failed')
  const id = created.value.appSessionId
  const { MAX_LIVE_SESSIONS } = await import('../shared/hostApi.js')
  h.supervisor.emitReady(id, randomUUID())
  for (let i = 1; i < MAX_LIVE_SESSIONS; i++) {
    h.supervisor.records.set(`live-${i}`, {
      sessionId: `live-${i}`, generation: randomUUID(), status: 'ready',
      pid: i, socketPath: `/tmp/fake-${i}`, cwd: h.cwd,
    })
  }
  expect(h.host.beginBranchReplacement(id).ok).toBe(true)
  const replacement = await h.host.completeBranchReplacement(h.cwd)
  expect(replacement.ok).toBe(true)
  expect(h.supervisor.records.has(id)).toBe(false)
  expect(h.supervisor.records.size).toBe(MAX_LIVE_SESSIONS)
  h.host.endBranchSwitch()
  expect((await h.host.createSession({ cwd: h.cwd })).ok).toBe(false)
})

test('branch replacement refuses a saturated spawn rate before stopping the original', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('fixture create failed')
  for (let i = 1; i < MAX_SPAWNS_PER_WINDOW; i++) {
    const next = await h.host.createSession({ cwd: h.cwd })
    if (!next.ok) throw new Error('fixture create failed')
    await h.host.closeSession(next.value.appSessionId)
  }
  const admission = h.host.beginBranchReplacement(created.value.appSessionId)
  expect(admission.ok).toBe(false)
  if (!admission.ok) expect(admission.error.code).toBe('session_limit')
  expect(h.supervisor.records.has(created.value.appSessionId)).toBe(true)
})

test('host tracks engine workspace observations rather than the opening folder', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('fixture create failed')
  const id = created.value.appSessionId
  h.supervisor.emit({
    type: 'frame', sessionId: id,
    frame: { kind: 'activity', protocolVersion: PROTOCOL_VERSION, sessionId: id, presence: 'idle',
      workspace: { cwd: '/entered-worktree', lastWorkingBranch: 'recorded' } },
  })
  expect(h.host.getWorkspaceObservation(id)).toEqual({ cwd: '/entered-worktree', lastWorkingBranch: 'recorded' })
  h.supervisor.emitReady(id, randomUUID())
  expect(h.host.getWorkspaceObservation(id)).toBeUndefined()
})

test('branch switch admission blocks concurrent spawns and releases cleanly', async () => {
  const h = makeHost()
  expect(h.host.beginBranchSwitch()).toBe(true)
  expect(h.host.beginBranchSwitch()).toBe(false)
  const blocked = await h.host.createSession({ cwd: h.cwd })
  expect(blocked.ok).toBe(false)
  if (!blocked.ok) expect(blocked.error.code).toBe('branch_unavailable')
  h.host.endBranchSwitch()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
})

test('branch switch admission waits for a previously reserved spawn', async () => {
  const h = makeHost()
  const originalUpsert = h.registry.upsertOnSpawn.bind(h.registry)
  let releasePersist!: () => void
  let enteredPersist!: () => void
  const heldPersist = new Promise<void>(resolve => { releasePersist = resolve })
  const entered = new Promise<void>(resolve => { enteredPersist = resolve })
  h.registry.upsertOnSpawn = async input => {
    enteredPersist()
    await heldPersist
    return originalUpsert(input)
  }
  const creating = h.host.createSession({ cwd: h.cwd })
  await entered
  expect(h.host.beginBranchSwitch()).toBe(false)
  releasePersist()
  expect((await creating).ok).toBe(true)
  expect(h.host.beginBranchSwitch()).toBe(true)
  h.host.endBranchSwitch()
})

test('createSession enforces the spawn rate cap (HC4 → session_limit)', async () => {
  const h = makeHost()
  // Fill the window.
  for (let i = 0; i < MAX_SPAWNS_PER_WINDOW; i++) {
    const r = await h.host.createSession({ cwd: h.cwd })
    expect(r.ok).toBe(true)
  }
  const overflow = await h.host.createSession({ cwd: h.cwd })
  expect(overflow.ok).toBe(false)
  if (!overflow.ok) expect(overflow.error.code).toBe('session_limit')

  // Advancing past the window frees the cap again.
  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const next = await h.host.createSession({ cwd: h.cwd })
  expect(next.ok).toBe(true)
})

test('a backward wall-clock jump resets the host spawn-rate window', async () => {
  const h = makeHost()
  for (let index = 0; index < MAX_SPAWNS_PER_WINDOW; index += 1) {
    expect((await h.host.createSession({ cwd: h.cwd })).ok).toBe(true)
  }
  expect((await h.host.createSession({ cwd: h.cwd })).ok).toBe(false)

  h.setNow(h.now() - SPAWN_RATE_WINDOW_MS - 1)
  expect((await h.host.createSession({ cwd: h.cwd })).ok).toBe(true)
})

test('restartSession shares the HC4 spawn-rate cap', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return

  // The initial create consumes one slot; restarts consume the remaining slots.
  for (let i = 1; i < MAX_SPAWNS_PER_WINDOW; i++) {
    const restarted = await h.host.restartSession(created.value.appSessionId)
    expect(restarted.ok).toBe(true)
  }

  const refused = await h.host.restartSession(created.value.appSessionId)
  expect(refused.ok).toBe(false)
  if (!refused.ok) expect(refused.error.code).toBe('session_limit')

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const resumed = await h.host.restartSession(created.value.appSessionId)
  expect(resumed.ok).toBe(true)
})

test('restarting a terminal tombstone cannot exceed the live-process cap', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return

  const target = h.supervisor.records.get(created.value.appSessionId)
  expect(target).toBeDefined()
  if (!target) return
  target.status = 'exited'

  const { MAX_LIVE_SESSIONS } = await import('../shared/hostApi.js')
  for (let i = 0; i < MAX_LIVE_SESSIONS; i++) {
    h.supervisor.records.set(`live-restart-${i}`, {
      sessionId: `live-restart-${i}`,
      generation: randomUUID(),
      status: 'ready',
      cwd: h.cwd,
      pid: i + 1,
      socketPath: `/tmp/live-restart-${i}.sock`,
    })
  }
  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)

  const result = await h.host.restartSession(created.value.appSessionId)
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_limit')
  expect(h.supervisor.records.get(created.value.appSessionId)?.status).toBe('exited')
  expect(
    h.supervisor
      .listSessions()
      .filter(record => record.status !== 'exited' && record.status !== 'failed'),
  ).toHaveLength(MAX_LIVE_SESSIONS)
})

test('createSession enforces the live-process bound (HC4 → session_limit)', async () => {
  // A tiny fake registry that reports a saturated live set via the supervisor.
  const h = makeHost()
  // Stuff the supervisor with MAX_LIVE_SESSIONS live records directly.
  const { MAX_LIVE_SESSIONS } = await import('../shared/hostApi.js')
  for (let i = 0; i < MAX_LIVE_SESSIONS; i++) {
    h.supervisor.records.set(`live-${i}`, {
      sessionId: `live-${i}`,
      generation: randomUUID(),
      status: 'ready',
      pid: 1000 + i,
      socketPath: `/tmp/s${i}`,
      cwd: h.cwd,
    })
  }
  const result = await h.host.createSession({ cwd: h.cwd })
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_limit')
})

test('HC4 admits only one concurrent create into the final live slot', async () => {
  const h = makeHost()
  const { MAX_LIVE_SESSIONS } = await import('../shared/hostApi.js')
  for (let i = 0; i < MAX_LIVE_SESSIONS - 1; i++) {
    h.supervisor.records.set(`live-${i}`, {
      sessionId: `live-${i}`,
      generation: randomUUID(),
      status: 'ready',
      cwd: h.cwd,
      pid: i + 1,
      socketPath: `/tmp/live-${i}.sock`,
    })
  }

  const results = await Promise.all([
    h.host.createSession({ cwd: h.cwd }),
    h.host.createSession({ cwd: h.cwd }),
  ])

  expect(results.filter(result => result.ok)).toHaveLength(1)
  expect(results.filter(result => !result.ok)).toHaveLength(1)
  expect(
    h.supervisor
      .listSessions()
      .filter(record => record.status !== 'exited' && record.status !== 'failed'),
  ).toHaveLength(MAX_LIVE_SESSIONS)
})

test('HC4: terminal tombstones do not consume the live-session cap', async () => {
  const { MAX_LIVE_SESSIONS } = await import('../shared/hostApi.js')

  const createHarness = makeHost()
  for (let i = 0; i < MAX_LIVE_SESSIONS - 1; i++) {
    createHarness.supervisor.records.set(`live-${i}`, {
      sessionId: `live-${i}`,
      generation: randomUUID(),
      status: 'ready',
      pid: 1000 + i,
      socketPath: `/tmp/s${i}`,
      cwd: createHarness.cwd,
    })
  }
  createHarness.supervisor.records.set('dead-tombstone', {
    sessionId: 'dead-tombstone',
    generation: randomUUID(),
    status: 'failed',
    pid: 2000,
    socketPath: '/tmp/dead.sock',
    cwd: createHarness.cwd,
  })

  const created = await createHarness.host.createSession({ cwd: createHarness.cwd })
  expect(created.ok).toBe(true)

  const restoreHarness = makeHost()
  for (let i = 0; i < MAX_LIVE_SESSIONS - 1; i++) {
    restoreHarness.supervisor.records.set(`live-${i}`, {
      sessionId: `live-${i}`,
      generation: randomUUID(),
      status: 'ready',
      pid: 3000 + i,
      socketPath: `/tmp/restore-${i}`,
      cwd: restoreHarness.cwd,
    })
  }
  const appSessionId = randomUUID()
  writeTranscript(restoreHarness.storageDir, 'engine-parked')
  await restoreHarness.registry.upsertOnSpawn({
    appSessionId,
    cwd: restoreHarness.cwd,
  })
  await restoreHarness.registry.fillEngineSessionId(appSessionId, 'engine-parked')
  await restoreHarness.registry.markParked(appSessionId)
  restoreHarness.supervisor.records.set(appSessionId, {
    sessionId: appSessionId,
    generation: randomUUID(),
    status: 'exited',
    pid: 4000,
    socketPath: '/tmp/parked.sock',
    cwd: restoreHarness.cwd,
  })

  const restored = await restoreHarness.host.restoreSession(appSessionId)
  expect(restored.ok).toBe(true)
  if (restored.ok) expect(restored.value.appSessionId).toBe(appSessionId)
})

test('HC4: the live-process cap is independent of the registry row bound', async () => {
  // These were ONE constant until 2026-07-26, so raising the registry's
  // file-growth bound silently raised the fork-bomb cap. The row bound must be
  // free to grow while the process cap stays put; a future edit that re-fuses
  // them (or lets the process cap drift up with the rows) fails here.
  const { MAX_LIVE_SESSIONS } = await import('../shared/hostApi.js')
  const { MAX_REGISTRY_SESSIONS } = await import('./registry.js')
  expect(MAX_LIVE_SESSIONS).toBe(32)
  expect(MAX_REGISTRY_SESSIONS).toBeGreaterThan(MAX_LIVE_SESSIONS)

  // And the cap that actually gates spawning is the process one: a supervisor
  // holding MAX_LIVE_SESSIONS live records refuses, well below the row bound.
  const h = makeHost()
  for (let i = 0; i < MAX_LIVE_SESSIONS; i++) {
    h.supervisor.records.set(`live-${i}`, {
      sessionId: `live-${i}`,
      generation: randomUUID(),
      status: 'ready',
      pid: 1000 + i,
      socketPath: `/tmp/s${i}`,
      cwd: h.cwd,
    })
  }
  const refused = await h.host.createSession({ cwd: h.cwd })
  expect(refused.ok).toBe(false)
  if (!refused.ok) expect(refused.error.message).toContain(`${MAX_LIVE_SESSIONS}`)
})

/* ------------------------------------------------------------------------- *
 * HC2 — id fuzz (malformed → typed error, no crash/throw)
 * ------------------------------------------------------------------------- */

test('HC2 fuzz: malformed ids → session_not_found, never a throw', async () => {
  const h = makeHost()
  const fuzz: unknown[] = [
    '',
    'not-a-uuid',
    '../../etc/passwd',
    '"; DROP TABLE sessions;--',
    '💥',
    'x'.repeat(10_000),
    '00000000-0000-0000-0000-000000000000', // nil UUID (version nibble 0 — rejected)
    'g0000000-0000-1000-8000-000000000000', // non-hex
  ]
  for (const id of fuzz) {
    const restore = await h.host.restoreSession(id as string)
    expect(restore.ok).toBe(false)
    if (!restore.ok) expect(restore.error.code).toBe('session_not_found')

    const close = await h.host.closeSession(id as string)
    expect(close.ok).toBe(false)
    if (!close.ok) expect(close.error.code).toBe('session_not_found')
  }
})

/* ------------------------------------------------------------------------- *
 * restoreSession — session_not_found (row/transcript gone) + happy path
 * ------------------------------------------------------------------------- */

test('restoreSession fails session_not_found for a well-formed but unknown id', async () => {
  const h = makeHost()
  const result = await h.host.restoreSession(randomUUID())
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_not_found')
})

test('restoreSession re-spawns a clean row with its cwd + engineSessionId (resume)', async () => {
  const h = makeHost()
  const appSessionId = randomUUID()
  writeTranscript(h.storageDir, 'engine-xyz')
  // Seed a restorable clean row.
  await h.registry.upsertOnSpawn({ appSessionId, cwd: h.cwd })
  await h.registry.fillEngineSessionId(appSessionId, 'engine-xyz')
  await h.registry.markClean(appSessionId)

  const result = await h.host.restoreSession(appSessionId)
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.appSessionId).toBe(appSessionId)
  // Spawn carried the resume id + the row's cwd (REGISTRY R3).
  const spawned = h.supervisor.records.get(appSessionId)
  expect(spawned?.resumeEngineSessionId).toBe('engine-xyz')
  expect(spawned?.cwd).toBe(h.cwd)
  // Row flipped back to live.
  expect(h.registry.findSession(appSessionId)?.shutdown).toBeNull()
})

test('a session stranded on a lost connection is refused with a code that does not mean "wait"', async () => {
  // `reportSocketLoss` settles a lost socket to `disconnected` and schedules no
  // reconnection, so the only exits are a kill or an explicit restart in place.
  // Restore cannot take either: it refuses the row, and it used to refuse it as
  // `session_not_found`, the same code it returns while a spawn is genuinely in
  // flight. The peer plane reads that code as "already restoring, wait for
  // ready", so every message to a stranded session sat through the whole wake
  // timeout holding one of the recipient's delivery slots, then failed anyway.
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(`create failed: ${created.error.code}`)
  const { appSessionId } = created.value
  writeTranscript(h.storageDir, 'engine-stranded')
  h.supervisor.emitReady(appSessionId, 'engine-stranded')
  await settle(
    () => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-stranded',
  )
  // Everything else about the row is healthy: it has content and could be
  // resumed. Only the transport is gone.
  expect(h.host.canResume(appSessionId)).toBe(true)

  h.supervisor.setStatus(appSessionId, 'disconnected')
  const stranded = await h.host.restoreSession(appSessionId)

  expect(stranded.ok).toBe(false)
  if (stranded.ok) return
  expect(stranded.error.code).toBe('session_unreachable')
  expect(stranded.error.code).not.toBe('session_not_found')
  // Refused, not recovered: the child is left alone. A restore that killed a
  // stranded engine to respawn it would be doing the user's restart for them,
  // without being asked, to a process that may still be mid-turn.
  expect(h.supervisor.records.has(appSessionId)).toBe(true)
  expect(h.supervisor.records.get(appSessionId)?.status).toBe('disconnected')

  // A spawn genuinely in flight keeps the old answer, because there waiting for
  // the row's next ready IS the right advice.
  const spawning = await h.host.createSession({ cwd: h.cwd })
  if (!spawning.ok) throw new Error(`create failed: ${spawning.error.code}`)
  const inFlight = await h.host.restoreSession(spawning.value.appSessionId)
  expect(inFlight.ok).toBe(false)
  if (inFlight.ok) return
  expect(inFlight.error.code).toBe('session_not_found')
})

test('a failed RESTORE spawn keeps the row as a restore-offer (SF-2), a failed CREATE spawn removes it', async () => {
  const h = makeHost()
  // Seed a restorable clean row with a transcript (a real offer).
  const appSessionId = randomUUID()
  writeTranscript(h.storageDir, 'engine-sf2')
  await h.registry.upsertOnSpawn({ appSessionId, cwd: h.cwd })
  await h.registry.fillEngineSessionId(appSessionId, 'engine-sf2')
  await h.registry.markClean(appSessionId)

  // Restore whose spawn throws synchronously: the row still holds its
  // engineSessionId — it must STAY in the live∪restorable union as an offer
  // (session-status, NOT session-removed: the renderer pins removed ids until
  // relaunch, which would hide a perfectly restorable session).
  h.events.length = 0
  h.supervisor.throwOnNextSpawn = new Error('boom')
  const restore = await h.host.restoreSession(appSessionId)
  expect(restore.ok).toBe(false)
  if (!restore.ok) expect(restore.error.code).toBe('spawn_failed')

  expect(h.events.some(e => e.type === 'session-removed')).toBe(false)
  const statusEvent = h.events.find(e => e.type === 'session-status')
  expect(statusEvent).toBeDefined()
  if (statusEvent?.type === 'session-status') {
    expect(statusEvent.session.restorable).toBe(true)
    expect(statusEvent.session.status).toBe('exited')
  }
  const listed = h.host.listSessions().find(s => s.appSessionId === appSessionId)
  expect(listed?.restorable).toBe(true)

  // Contrast: a fresh CREATE whose spawn throws has no engineSessionId — its
  // row is neither a tab nor an offer, so it is removed (unchanged behavior).
  h.events.length = 0
  h.supervisor.throwOnNextSpawn = new Error('boom')
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(false)
  expect(h.events.some(e => e.type === 'session-removed')).toBe(true)
})

test('restoreSession refuses an already-live session', async () => {
  const h = makeHost()
  writeTranscript(h.storageDir, 'engine-live')
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  h.supervisor.emitReady(created.value.appSessionId, 'engine-live')
  await settle(
    () => h.registry.findSession(created.value.appSessionId)?.engineSessionId === 'engine-live',
  )

  // Transcript exists (so it's not the SF6 recheck failing) — the live check is
  // what refuses this.
  const result = await h.host.restoreSession(created.value.appSessionId)
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_not_found')
})

test.each([null, 'clean', 'crashed', 'parked'] as const)('restoreSession respects foreign owner lifecycle %s and recovers after owner death', async shutdown => {
  const h = makeHost()
  const appSessionId = randomUUID()
  writeTranscript(h.storageDir, 'foreign-engine')
  await h.registry.upsertOnSpawn({ appSessionId, cwd: h.cwd })
  await h.registry.fillEngineSessionId(appSessionId, 'foreign-engine')
  const doc = JSON.parse(readFileSync(h.registry.filePath, 'utf8'))
  doc.sessions[0].ownerHostPid = 424242
  doc.sessions[0].shutdown = shutdown
  writeFileSync(h.registry.filePath, JSON.stringify(doc))
  let ownerAlive = true
  const registry = new SessionRegistry({
    storageDir: h.storageDir,
    transcriptPathFor: (_cwd, id) => join(h.storageDir, 'transcripts', `${id}.jsonl`),
    isProcessAlive: pid => pid === 424242 && ownerAlive,
  })
  await registry.launch()
  const host = new Host({
    registry,
    supervisor: h.supervisor as never,
    validateCwd: candidate => candidate === h.cwd ? { ok: true, realpath: candidate } : { ok: false },
  })
  const refused = await host.restoreSession(appSessionId)
  if (shutdown === 'clean' || shutdown === 'crashed') {
    expect(refused.ok).toBe(true)
    expect(h.supervisor.records.get(appSessionId)?.resumeEngineSessionId).toBe('foreign-engine')
    return
  }
  expect(refused.ok).toBe(false)
  if (!refused.ok) {
    expect(refused.error.code).toBe('session_unreachable')
    expect(refused.error.message).toContain('another running app instance')
  }
  expect(h.supervisor.records.has(appSessionId)).toBe(false)
  ownerAlive = false
  const recovered = await host.restoreSession(appSessionId)
  expect(recovered.ok).toBe(true)
  expect(h.supervisor.records.get(appSessionId)?.resumeEngineSessionId).toBe('foreign-engine')
})

test.each([
  { cached: 'clean', latest: null, blocked: true },
  { cached: 'clean', latest: 'parked', blocked: true },
  { cached: 'parked', latest: 'clean', blocked: false },
] as const)('restoreSession refreshes foreign ownership from $cached to $latest', async ({ cached, latest, blocked }) => {
  const h = makeHost()
  const appSessionId = randomUUID()
  writeTranscript(h.storageDir, 'foreign-engine')
  await h.registry.upsertOnSpawn({ appSessionId, cwd: h.cwd, engineSessionId: 'foreign-engine', name: 'Fixture' })
  const doc = JSON.parse(readFileSync(h.registry.filePath, 'utf8'))
  doc.sessions[0].ownerHostPid = 424242
  doc.sessions[0].shutdown = cached
  writeFileSync(h.registry.filePath, JSON.stringify(doc))
  const registry = new SessionRegistry({
    storageDir: h.storageDir,
    transcriptPathFor: (_cwd, id) => join(h.storageDir, 'transcripts', `${id}.jsonl`),
    isProcessAlive: pid => pid === 424242 || pid === process.pid,
  })
  await registry.launch()
  const host = new Host({
    registry, supervisor: h.supervisor as never,
    validateCwd: cwd => ({ ok: true, realpath: cwd }),
  })
  await host.restoreSession('malformed-fixture')
  doc.sessions[0].shutdown = latest
  writeFileSync(h.registry.filePath, JSON.stringify(doc))
  const result = await host.restoreSession(appSessionId)
  expect(result.ok).toBe(!blocked)
  expect(h.supervisor.records.has(appSessionId)).toBe(!blocked)
  if (!result.ok) expect(result.error.code).toBe('session_unreachable')
  if (blocked) expect(JSON.parse(readFileSync(h.registry.filePath, 'utf8')).sessions[0].ownerHostPid).toBe(424242)
})

test.each(['restore', 'restart'] as const)('%s claims ownership after validation and refuses a competing park without recovery', async operation => {
  const h = makeHost()
  const appSessionId = randomUUID()
  writeTranscript(h.storageDir, 'foreign-engine')
  await h.registry.upsertOnSpawn({ appSessionId, cwd: h.cwd, engineSessionId: 'foreign-engine', name: 'Fixture' })
  await h.registry.markClean(appSessionId)
  const registry = new SessionRegistry({
    storageDir: h.storageDir,
    transcriptPathFor: (_cwd, id) => join(h.storageDir, 'transcripts', `${id}.jsonl`),
    isProcessAlive: pid => pid === 424242 || pid === process.pid,
  })
  await registry.launch()
  let competingPark = false
  const recoveries: SessionId[] = []
  const host = new Host({
    registry, supervisor: h.supervisor as never,
    prepareSessionRecovery: id => recoveries.push(id),
    validateCwd: cwd => {
      if (competingPark) {
        competingPark = false
        const doc = JSON.parse(readFileSync(registry.filePath, 'utf8'))
        doc.sessions[0].ownerHostPid = 424242
        doc.sessions[0].shutdown = 'parked'
        writeFileSync(registry.filePath, JSON.stringify(doc))
      }
      return { ok: true, realpath: cwd }
    },
  })
  await host.restoreSession('malformed-fixture')
  if (operation === 'restart') h.supervisor.spawnSession(appSessionId, { cwd: h.cwd })
  const originalPid = h.supervisor.records.get(appSessionId)?.pid
  competingPark = true
  const result = operation === 'restore'
    ? await host.restoreSession(appSessionId)
    : await host.restartSession(appSessionId)
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_unreachable')
  expect(h.supervisor.records.get(appSessionId)?.pid).toBe(originalPid)
  expect(recoveries).toEqual([])
  expect(JSON.parse(readFileSync(registry.filePath, 'utf8')).sessions[0].ownerHostPid).toBe(424242)
})

test.each(['restore', 'restart'] as const)('%s prepares recovery after persisted ownership claim and before spawning', async operation => {
  const calls: SessionId[] = []
  let originalPid: number | undefined
  const h = makeHost({
    prepareSessionRecovery: id => {
      const row = JSON.parse(readFileSync(h.registry.filePath, 'utf8')).sessions.find((row: { appSessionId: string }) => row.appSessionId === id)
      expect(row.ownerHostPid).toBe(process.pid)
      expect(row.shutdown).toBeNull()
      expect(h.supervisor.records.get(id)?.pid).toBe(originalPid)
      calls.push(id)
    },
  })
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  expect(calls).toEqual([])
  writeTranscript(h.storageDir, 'recovery-engine')
  await h.registry.fillEngineSessionId(id, 'recovery-engine')
  if (operation === 'restore') {
    await h.host.closeSession(id)
    // A prior dead owner makes the persisted claim observable inside recovery.
    const doc = JSON.parse(readFileSync(h.registry.filePath, 'utf8'))
    doc.sessions[0].ownerHostPid = 424242
    writeFileSync(h.registry.filePath, JSON.stringify(doc))
  }
  originalPid = h.supervisor.records.get(id)?.pid
  const result = operation === 'restore' ? await h.host.restoreSession(id) : await h.host.restartSession(id)
  expect(result.ok).toBe(true)
  expect(calls).toEqual([id])
  expect(h.supervisor.records.get(id)?.pid).not.toBe(originalPid)
})

test('empty managed restore prepares recovery after claiming without affecting fresh creates', async () => {
  const root = tempDir()
  const managedStorage = new ManagedStorage({
    appDataBase: join(root, 'user-data'),
    ownershipDir: join(root, 'config', 'chat-workspaces'),
  })
  const recoveries: SessionId[] = []
  const h = makeHost({
    managedStorage,
    hasPendingSubmit: () => true,
    validateCwd: cwd => ({ ok: true, realpath: cwd }),
    prepareSessionRecovery: id => {
      expect(h.registry.findSession(id)?.ownerHostPid).toBe(process.pid)
      expect(h.supervisor.records.has(id)).toBe(false)
      recoveries.push(id)
    },
  })
  const created = await h.host.createManagedChat()
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  expect(recoveries).toEqual([])
  h.supervisor.killSession(id)
  await h.registry.markClean(id)
  expect(h.registry.findSession(id)?.engineSessionId).toBeNull()
  expect((await h.host.restoreSession(id)).ok).toBe(true)
  expect(recoveries).toEqual([id])
})

test('a foreign continuation ledger stays unchanged until its dead owner is claimed for restore', async () => {
  const root = tempDir(), previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = root
  let ownerAlive = true
  let coordinator: WorkspaceJumpCoordinator | undefined
  const recoveries: SessionId[] = []
  try {
    const registry = new SessionRegistry({
      storageDir: root,
      isProcessAlive: pid => pid === 424242 && ownerAlive,
      processCommand: () => null,
      transcriptPathFor: (_cwd, engineId) => join(root, 'transcripts', `${engineId}.jsonl`),
    })
    const h = makeHost({ registry, prepareSessionRecovery: id => {
      expect(registry.findSession(id)?.ownerHostPid).toBe(process.pid)
      expect(h.supervisor.records.has(id)).toBe(false)
      recoveries.push(id)
      coordinator!.recover(id)
    } })
    const created = await h.host.createSession({ cwd: h.cwd })
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.appSessionId, engineSessionId = randomUUID(), generation = randomUUID()
    writeTranscript(root, engineSessionId)
    await registry.fillEngineSessionId(id, engineSessionId)
    await h.host.closeSession(id)
    const state: WorkspaceJumpStateV2 = {
      version: 2, revision: 8, origin: 'fresh', appSessionId: id, engineSessionId,
      operationId: randomUUID(), sourceGeneration: randomUUID(),
      source: { cwd: '/managed', binding: { kind: 'managed', storageId: randomUUID(), storageRootId: randomUUID() } },
      target: { cwd: h.cwd, binding: { kind: 'project' } },
      acceptedAt: 1, phase: 'settled', location: 'destination', consumed: true, cancellation: null,
      continuation: { id: randomUUID(), admissionGeneration: generation, dispatch: 'consumed',
        outcome: 'pending', receiptRevision: 2, checkpointSha256: null },
      review: { required: false, noticeUuid: null, reconciledInputUuid: null },
      release: { target: 'held', authorizedRevision: null, confirmed: null },
    }
    writeWorkspaceJump(state)
    const doc = JSON.parse(readFileSync(registry.filePath, 'utf8'))
    doc.sessions[0].ownerHostPid = 424242
    doc.sessions[0].shutdown = null
    writeFileSync(registry.filePath, JSON.stringify(doc))
    coordinator = new WorkspaceJumpCoordinator({
      host: h.host, row: sessionId => registry.findSession(sessionId),
      knownProjects: () => [], validateCwd: cwd => ({ ok: true, realpath: cwd }),
      trustedProjectRoots: async paths => paths, verifyReady: () => false,
      control: async () => ({ kind: 'unavailable' }),
    })
    const ledgerPath = join(root, 'workspace-jumps', `${id}.json`)
    const before = readFileSync(ledgerPath, 'utf8')
    expect(coordinator.loadRetention().appSessionIds.has(id)).toBe(true)
    expect(coordinator.snapshot(id)?.continuation.outcome).toBe('pending')
    expect((await h.host.restoreSession(id)).ok).toBe(false)
    expect(readFileSync(ledgerPath, 'utf8')).toBe(before)
    expect(recoveries).toEqual([])
    ownerAlive = false
    expect((await h.host.restoreSession(id)).ok).toBe(true)
    expect(recoveries).toEqual([id])
    expect(readWorkspaceJump(id)).toMatchObject({
      revision: 9, continuation: { outcome: 'unknown' },
    })
  } finally {
    coordinator?.dispose()
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  }
})

test('intentional move replacement does not prepare retained-session recovery', async () => {
  const root = tempDir()
  const managedStorage = new ManagedStorage({
    appDataBase: join(root, 'user-data'),
    ownershipDir: join(root, 'config', 'chat-workspaces'),
  })
  const recoveries: SessionId[] = []
  const h = makeHost({
    managedStorage,
    validateCwd: cwd => ({ ok: true, realpath: cwd }),
    relocate: async () => {},
    prepareSessionRecovery: id => recoveries.push(id),
  })
  const created = await h.host.createManagedChat()
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  const selection = { anthropic: 'claude-move', openai: 'codex-move' }
  await h.registry.setAccountSelection(id, selection)
  const engineId = randomUUID()
  writeTranscript(h.storageDir, engineId)
  h.supervisor.emitReady(id, engineId)
  emitMoveReadyContext(h.supervisor, id)
  await settle(() => h.registry.findSession(id)?.engineSessionId === engineId)
  h.supervisor.onSend = (sessionId, message) => {
    if ((message as { type?: string }).type === 'app.park') h.supervisor.emitPark(sessionId)
  }
  const moving = h.host.moveSession(id, h.cwd)
  await settle(() => h.supervisor.spawnedIds.length === 2)
  h.supervisor.emitReady(id, engineId)
  emitMoveReadyContext(h.supervisor, id)
  expect((await moving).ok).toBe(true)
  expect(h.supervisor.records.get(id)?.cwd).toBe(h.cwd)
  expect(recoveries).toEqual([])
  expect(h.supervisor.records.get(id)?.accountSelection).toEqual(selection)
})

test.each(['restore', 'restart'] as const)('%s refuses recovery errors without spawning or consuming capacity', async operation => {
  let failRecovery = true
  let calls = 0
  const h = makeHost({
    prepareSessionRecovery: () => {
      calls++
      if (failRecovery) throw new Error('recovery fixture failure')
    },
  })
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  writeTranscript(h.storageDir, 'recovery-engine')
  await h.registry.fillEngineSessionId(id, 'recovery-engine')
  if (operation === 'restore') await h.host.closeSession(id)
  const originalPid = h.supervisor.records.get(id)?.pid
  const evictions = h.evicted.length
  for (let i = 0; i <= MAX_SPAWNS_PER_WINDOW; i++) {
    const result = operation === 'restore' ? await h.host.restoreSession(id) : await h.host.restartSession(id)
    expect(result).toMatchObject({ ok: false, error: { code: 'spawn_failed' } })
    if (!result.ok) expect(result.error.message).toContain('recovery fixture failure')
    expect(h.supervisor.records.get(id)?.pid).toBe(originalPid)
  }
  expect(h.evicted.length).toBe(evictions)
  expect(calls).toBe(MAX_SPAWNS_PER_WINDOW + 1)
  failRecovery = false
  const recovered = operation === 'restore' ? await h.host.restoreSession(id) : await h.host.restartSession(id)
  expect(recovered.ok).toBe(true)
})

test('restoreSession refuses when advisory pid/socket still identify a live prior sidecar', async () => {
  const storageDir = tempDir()
  const cwd = join(storageDir, 'project')
  mkdirSync(cwd, { recursive: true })
  const socketPath = join(storageDir, 'prior.sock')
  writeFileSync(socketPath, '')
  const marker = 'catcode-prior-sidecar'
  const priorPid = 4242
  const registry = new SessionRegistry({
    storageDir,
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
    isProcessAlive: pid => pid === priorPid,
    processCommand: pid => (pid === priorPid ? `/bin/bun ${marker}` : null),
    sidecarCommandMarker: marker,
  })
  const supervisor = new FakeSupervisor()
  const host = new Host({
    supervisor: supervisor as never,
    registry,
    validateCwd: (candidate: string): CwdValidation =>
      candidate === cwd ? { ok: true, realpath: candidate } : { ok: false },
  })
  const appSessionId = randomUUID()
  writeTranscript(storageDir, 'engine-prior')
  await registry.upsertOnSpawn({
    appSessionId,
    cwd,
    enginePid: priorPid,
    socketPath,
  })
  await registry.fillEngineSessionId(appSessionId, 'engine-prior')
  await registry.markClean(appSessionId)

  const result = await host.restoreSession(appSessionId)

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.error.code).toBe('session_not_found')
    expect(result.error.message).toContain('prior sidecar')
  }
  expect(supervisor.records.has(appSessionId)).toBe(false)
})

/* ------------------------------------------------------------------------- *
 * closeSession — evicts replay + marks the row clean + restorable
 * ------------------------------------------------------------------------- */

test.each([null, 'parked'] as const)('closeSession refuses a living foreign owner with shutdown %s without changing its row', async shutdown => {
  const h = makeHost()
  await h.host.listSessions()
  const id = randomUUID()
  writeTranscript(h.storageDir, id)
  await h.registry.upsertOnSpawn({ appSessionId: id, cwd: h.cwd, engineSessionId: id })
  const doc = JSON.parse(readFileSync(h.registry.filePath, 'utf8'))
  doc.sessions[0].ownerHostPid = 424242
  doc.sessions[0].shutdown = 'clean'
  writeFileSync(h.registry.filePath, JSON.stringify(doc))
  const registry = new SessionRegistry({
    storageDir: h.storageDir,
    transcriptPathFor: (_cwd, engineId) => join(h.storageDir, 'transcripts', `${engineId}.jsonl`),
    isProcessAlive: pid => pid === 424242 || pid === process.pid,
  })
  await registry.launch()
  const host = new Host({
    registry, supervisor: h.supervisor as never,
    validateCwd: cwd => ({ ok: true, realpath: cwd }),
  })
  await host.listSessions()
  // The receiving host cached a terminal row before its owner reopened it.
  const latest = JSON.parse(readFileSync(registry.filePath, 'utf8'))
  latest.sessions[0].shutdown = shutdown
  writeFileSync(registry.filePath, JSON.stringify(latest))
  const before = readFileSync(registry.filePath, 'utf8')
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await host.authorizeCloseCancellation(id)).ok).toBe(false)
    const result = await host.closeSession(id)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('session_unreachable')
    expect(readFileSync(registry.filePath, 'utf8')).toBe(before)
    expect((await host.restoreSession(id)).ok).toBe(false)
  }
})

test('closeSession refuses unreadable ownership state without killing its own child', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const id = created.value.appSessionId
  writeFileSync(h.registry.filePath, '{invalid')
  expect((await h.host.authorizeCloseCancellation(id)).ok).toBe(false)
  const result = await h.host.closeSession(id)
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('registry_unavailable')
  expect(h.supervisor.records.has(id)).toBe(true)
  expect(h.evicted).not.toContain(id)
  expect(readFileSync(h.registry.filePath, 'utf8')).toBe('{invalid')
})

test.each([false, true])('closeSession refuses a pending restore and permits retry after settlement (spawn fails: %s)', async failSpawn => {
  const h = makeHost()
  await h.host.listSessions()
  const id = randomUUID()
  writeTranscript(h.storageDir, id)
  await h.registry.upsertOnSpawn({ appSessionId: id, cwd: h.cwd, engineSessionId: id })
  await h.registry.markClean(id)
  let entered!: () => void
  let release!: () => void
  const paused = new Promise<void>(resolve => { entered = resolve })
  const barrier = new Promise<void>(resolve => { release = resolve })
  const upsert = h.registry.upsertOnSpawn.bind(h.registry)
  h.registry.upsertOnSpawn = async input => {
    const result = await upsert(input)
    entered()
    await barrier
    return result
  }
  if (failSpawn) h.supervisor.throwOnNextSpawn = new Error('controlled spawn failure')
  const restoring = h.host.restoreSession(id)
  await paused
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const close = await h.host.closeSession(id)
      expect(close.ok).toBe(false)
      if (!close.ok) expect(close.error.code).toBe('session_unreachable')
      expect(h.registry.findSession(id)?.shutdown).toBe(null)
      expect(h.supervisor.spawnedIds).toEqual([])
    }
  } finally {
    release()
  }
  expect((await restoring).ok).toBe(!failSpawn)
  expect((await h.host.closeSession(id)).ok).toBe(true)
  expect(h.supervisor.records.has(id)).toBe(false)
  expect(h.registry.findSession(id)?.shutdown).toBe('clean')
  expect(h.host.canResume(id)).toBe(true)
  expect((await h.host.restoreSession(id)).ok).toBe(true)
  expect((await h.host.closeSession(id)).ok).toBe(true)
  expect(h.supervisor.records.has(id)).toBe(false)
})

test.each([false, true])('restore and duplicate close refuse pending close cleanup, including failure: %s', async failCleanup => {
  const h = makeHost()
  await h.host.listSessions()
  const id = randomUUID()
  writeTranscript(h.storageDir, id)
  await h.registry.upsertOnSpawn({ appSessionId: id, cwd: h.cwd, engineSessionId: id })
  let entered!: () => void
  let release!: () => void
  const paused = new Promise<void>(resolve => { entered = resolve })
  const barrier = new Promise<void>(resolve => { release = resolve })
  const closeOwnedSession = h.registry.closeOwnedSession.bind(h.registry)
  h.registry.closeOwnedSession = async sessionId => {
    entered()
    await barrier
    if (failCleanup) throw new Error('controlled cleanup failure')
    return closeOwnedSession(sessionId)
  }
  const closing = h.host.closeSession(id)
  await paused
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const restore = await h.host.restoreSession(id)
      expect(restore.ok).toBe(false)
      if (!restore.ok) expect(restore.error.code).toBe('session_unreachable')
      const duplicateClose = await h.host.closeSession(id)
      expect(duplicateClose.ok).toBe(false)
      if (!duplicateClose.ok) expect(duplicateClose.error.code).toBe('session_unreachable')
      expect(h.supervisor.spawnedIds).toEqual([])
    }
  } finally {
    release()
  }
  if (failCleanup) {
    await expect(closing).rejects.toThrow('controlled cleanup failure')
  } else {
    expect((await closing).ok).toBe(true)
  }
  h.registry.closeOwnedSession = closeOwnedSession
  expect((await h.host.restoreSession(id)).ok).toBe(true)
  expect((await h.host.closeSession(id)).ok).toBe(true)
  expect(h.supervisor.records.has(id)).toBe(false)
  expect(h.registry.findSession(id)?.shutdown).toBe('clean')
})

test.each([null, 'parked'] as const)('closeSession refuses a foreign claim made after admission but before its registry write lock (%s)', async shutdown => {
  const h = makeHost()
  // Launch name repair writes the registry in the background. Settle it on both
  // hosts so the child's claim is the only thing racing closeSession's lock,
  // which does not retry here.
  await h.host.whenReady()
  const id = randomUUID()
  writeTranscript(h.storageDir, id)
  await h.registry.upsertOnSpawn({ appSessionId: id, cwd: h.cwd, engineSessionId: id })
  await h.registry.markClean(id)
  let pauseLock = false
  let entered!: () => void
  let release!: () => void
  const paused = new Promise<void>(resolve => { entered = resolve })
  const barrier = new Promise<void>(resolve => { release = resolve })
  const registry = new SessionRegistry({
    storageDir: h.storageDir,
    transcriptPathFor: (_cwd, engineId) => join(h.storageDir, 'transcripts', `${engineId}.jsonl`),
    acquireLock: async file => {
      if (pauseLock) {
        pauseLock = false
        entered()
        await barrier
      }
      return require('proper-lockfile').lock(file, { realpath: false })
    },
  })
  const host = new Host({
    registry, supervisor: h.supervisor as never,
    validateCwd: cwd => ({ ok: true, realpath: cwd }),
  })
  await host.whenReady()
  pauseLock = true
  const closing = host.closeSession(id)
  await paused
  const child = spawn(process.execPath, ['-e', `
    const { SessionRegistry } = await import(${JSON.stringify(new URL('./registry.ts', import.meta.url).href)});
    const registry = new SessionRegistry({
      storageDir: ${JSON.stringify(h.storageDir)},
      transcriptPathFor: () => ${JSON.stringify(join(h.storageDir, 'transcripts', `${id}.jsonl`))},
      log() {},
    });
    await registry.launch();
    const stop = new Promise(resolve => process.stdin.once('end', resolve));
    process.stdin.resume();
    const claim = await registry.claimForRestore(${JSON.stringify(id)}, registry.findSession(${JSON.stringify(id)}));
    ${shutdown === 'parked' ? `if (claim === 'claimed') await registry.markParked(${JSON.stringify(id)});` : ''}
    console.log(claim);
    await stop;
  `], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, HOME: h.storageDir, CLAUDE_CONFIG_DIR: join(h.storageDir, 'config') },
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  const reader = createInterface({ input: child.stdout! })
  try {
    expect((await reader[Symbol.asyncIterator]().next()).value).toBe('claimed')
    const claimed = JSON.parse(readFileSync(registry.filePath, 'utf8')).sessions[0]
    expect(claimed.ownerHostPid).toBe(child.pid)
    expect(claimed.shutdown).toBe(shutdown)
    release()
    const result = await closing
    const after = JSON.parse(readFileSync(registry.filePath, 'utf8')).sessions[0]
    expect(after).toEqual(claimed)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('session_unreachable')
  } finally {
    release()
    await closing
    child.stdin!.end()
    await closed
    reader.close()
  }
}, 30000)

test('closeSession releases its fence if supervisor shutdown throws', async () => {
  const h = makeHost()
  await h.host.listSessions()
  const id = randomUUID()
  writeTranscript(h.storageDir, id)
  await h.registry.upsertOnSpawn({ appSessionId: id, cwd: h.cwd, engineSessionId: id })
  const kill = h.supervisor.killSession.bind(h.supervisor)
  h.supervisor.killSession = () => { throw new Error('controlled kill failure') }
  await expect(h.host.closeSession(id)).rejects.toThrow('controlled kill failure')
  expect(h.registry.findSession(id)?.shutdown).toBe(null)
  h.supervisor.killSession = kill
  expect((await h.host.closeSession(id)).ok).toBe(true)
  expect((await h.host.restoreSession(id)).ok).toBe(true)
})

test('closeSession awaits stop confirmation, preserves an unconfirmed row, and permits explicit retry', async () => {
  let prepares = 0
  const h = makeHost({
    prepareWorkspaceRecovery: async () => { prepares++; return { ok: false, reason: 'invalid_state' } },
  })
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const id = created.value.appSessionId
  h.supervisor.emitReady(id, 'engine-stop-confirm')
  await settle(() => h.registry.findSession(id)?.engineSessionId === 'engine-stop-confirm')
  writeTranscript(h.storageDir, 'engine-stop-confirm')
  const before = { ...h.registry.findSession(id)! }
  let entered!: () => void
  let release!: (confirmed: boolean) => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const stopped = new Promise<boolean>(resolve => { release = resolve })
  const originalStop = h.supervisor.stopSession.bind(h.supervisor)
  h.supervisor.stopSession = async () => { entered(); return stopped }
  const closing = h.host.closeSession(id)
  await started
  expect(h.evicted).not.toContain(id)
  expect(h.registry.findSession(id)).toEqual(before)
  expect(h.host.listSessions().find(s => s.appSessionId === id)?.status).not.toBe('exited')
  expect((await h.host.restoreSession(id)).ok).toBe(false)
  expect((await h.host.closeSession(id)).ok).toBe(false)
  const recovery = await h.host.recoverWorkspaceHandoff(id, randomUUID(), h.host.getSessionGeneration(id)!)
  release(false)
  const unconfirmed = await closing
  expect(recovery.ok).toBe(false)
  expect(prepares).toBe(0)
  expect(unconfirmed.ok).toBe(false)
  if (!unconfirmed.ok) expect(unconfirmed.error).toMatchObject({ code: 'stop_unconfirmed', message: expect.stringContaining('not confirmed') })
  expect(h.evicted).not.toContain(id)
  expect(h.registry.findSession(id)).toEqual(before)
  expect(h.host.listSessions().find(s => s.appSessionId === id)?.status).not.toBe('exited')
  h.supervisor.stopSession = originalStop
  expect((await h.host.closeSession(id)).ok).toBe(true)
  expect(h.evicted).toContain(id)
  expect(h.registry.findSession(id)?.shutdown).toBe('clean')
})

test('closeSession evicts replay, marks the row clean, keeps it restorable', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-close')
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-close')
  writeTranscript(h.storageDir, 'engine-close')

  const result = await h.host.closeSession(appSessionId)
  expect(result.ok).toBe(true)

  // The P3-0 carry — replay evicted for exactly this session.
  expect(h.evicted).toContain(appSessionId)
  // Sidecar killed.
  expect(h.supervisor.records.has(appSessionId)).toBe(false)
  // Row KEPT + marked clean + advisory fields retained for restore-time
  // prior-writer checks.
  const row = h.registry.findSession(appSessionId)
  expect(row).toBeDefined()
  expect(row?.shutdown).toBe('clean')
  expect(row?.enginePid).toBe(10001)
  expect(row?.socketPath).toBe('/tmp/fake/s0.sock')
  // Still restorable (transcript present, engineSessionId set).
  expect(row?.engineSessionId).toBe('engine-close')
  const listed = h.host.listSessions().find(s => s.appSessionId === appSessionId)
  expect(listed?.restorable).toBe(true)
  expect(listed?.status).toBe('exited')
})

test('closeSession removes a pre-ready row instead of emitting an uncloseable exited tab', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value

  h.events.length = 0
  const result = await h.host.closeSession(appSessionId)
  expect(result.ok).toBe(true)

  expect(h.supervisor.records.has(appSessionId)).toBe(false)
  expect(h.registry.findSession(appSessionId)).toBeUndefined()
  expect(h.host.listSessions().some(s => s.appSessionId === appSessionId)).toBe(false)
  expect(
    h.events.some(e => e.type === 'session-removed' && e.appSessionId === appSessionId),
  ).toBe(true)
  expect(
    h.events.some(e => e.type === 'session-status' && e.session.appSessionId === appSessionId),
  ).toBe(false)
})

test('closing unused managed Chats removes their sidebar rows and stays removed after relaunch', async () => {
  const root = tempDir()
  const managedStorage = new ManagedStorage({
    appDataBase: join(root, 'user-data'),
    ownershipDir: join(root, 'ownership'),
  })
  const h = makeHost({
    managedStorage,
    validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
  })
  let shell = createShellState()
  h.host.subscribe(event => { shell = reduceShellState(shell, event) })
  for (const metadataOnly of [false, true]) {
    const created = await h.host.createManagedChat()
    if (!created.ok) throw new Error('create failed')
    const { appSessionId, cwd } = created.value
    const engineId = randomUUID()
    h.supervisor.emitReady(appSessionId, engineId)
    await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === engineId)
    const userFile = join(cwd, 'keep.txt')
    writeFileSync(userFile, 'Do not remove user files')
    if (metadataOnly) {
      const dir = join(h.storageDir, 'transcripts')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${engineId}.jsonl`), '{"type":"custom-title","customTitle":"New chat"}\n')
    }
    expect(shell.byId[appSessionId]).toBeDefined()
    h.events.length = 0
    expect((await h.host.closeSession(appSessionId)).ok).toBe(true)
    expect(h.registry.findSession(appSessionId)).toBeUndefined()
    expect(h.host.listSessions().some(row => row.appSessionId === appSessionId)).toBe(false)
    expect(shell.byId[appSessionId]).toBeUndefined()
    expect(shell.tabs[appSessionId]).toBeUndefined()
    expect(h.events.filter(event => event.type === 'session-removed' && event.appSessionId === appSessionId)).toHaveLength(1)
    expect(readFileSync(userFile, 'utf8')).toBe('Do not remove user files')
  }
  const relaunched = new SessionRegistry({
    storageDir: h.storageDir,
    transcriptPathFor: (_cwd, id) => join(h.storageDir, 'transcripts', `${id}.jsonl`),
  })
  expect(await relaunched.launch()).toEqual([])
  expect(relaunched.sessions).toEqual([])
})

test('closing after an accepted first prompt preserves an interrupted conversation without a result', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const { appSessionId } = created.value
  const engineId = randomUUID()
  h.supervisor.emitReady(appSessionId, engineId)
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === engineId)
  writeTranscript(h.storageDir, engineId)
  h.supervisor.emitEventFrame(appSessionId, {
    type: 'message', message: { type: 'user', message: { role: 'user', content: 'Interrupted first turn' } },
  })
  await settle(() => h.registry.findSession(appSessionId)?.hasAcceptedInput === true)
  expect(h.registry.findSession(appSessionId)?.lastMessageSentAt).toBeNull()
  expect((await h.host.closeSession(appSessionId)).ok).toBe(true)
  expect(h.registry.findSession(appSessionId)?.hasAcceptedInput).toBe(true)
  expect(h.host.listSessions().find(row => row.appSessionId === appSessionId)?.restorable).toBe(true)
})

/* ------------------------------------------------------------------------- *
 * Kill/close parity (P3-5b GUI-acceptance fix) — a crash must surface as a
 * restorable, crash-flagged descriptor, distinguishable from a clean close.
 * ------------------------------------------------------------------------- */

test('a sidecar crash (kill, no closeSession) yields a restorable + crashed descriptor; a clean close stays exited', async () => {
  const h = makeHost()

  // Session A: crashes (the record stays as the restart tombstone).
  const crashed = await h.host.createSession({ cwd: h.cwd })
  expect(crashed.ok).toBe(true)
  if (!crashed.ok) return
  const crashedId = crashed.value.appSessionId
  h.supervisor.emitReady(crashedId, 'engine-killed')
  await settle(() => h.registry.findSession(crashedId)?.engineSessionId === 'engine-killed')
  writeTranscript(h.storageDir, 'engine-killed')

  h.events.length = 0
  h.supervisor.emitCrash(crashedId)
  await settle(() => h.registry.findSession(crashedId)?.shutdown === 'crashed')

  // The descriptor reads dead + crash-flagged + restorable — NOT the clean
  // -close shape — even though the tombstone record is still registered.
  const crashedDescriptor = h.host
    .listSessions()
    .find(s => s.appSessionId === crashedId)
  expect(crashedDescriptor?.status).toBe('disconnected')
  expect(crashedDescriptor?.restorable).toBe(true)
  // The session-status the crash emitted carried the same shape (what the
  // renderer's Sidebar actually receives).
  const statusEvent = h.events.find(e => e.type === 'session-status')
  expect(statusEvent).toBeDefined()
  if (statusEvent?.type === 'session-status') {
    expect(statusEvent.session.status).toBe('disconnected')
    expect(statusEvent.session.restorable).toBe(true)
  }
  // Tombstone kept: restart-in-place stays host-accepted.
  expect(h.supervisor.records.has(crashedId)).toBe(true)

  // Session B: clean close — restorable but NOT crash-flagged (the two paths
  // must stay distinguishable).
  const closed = await h.host.createSession({ cwd: h.cwd })
  expect(closed.ok).toBe(true)
  if (!closed.ok) return
  const closedId = closed.value.appSessionId
  h.supervisor.emitReady(closedId, 'engine-closed')
  await settle(() => h.registry.findSession(closedId)?.engineSessionId === 'engine-closed')
  writeTranscript(h.storageDir, 'engine-closed')
  await h.host.closeSession(closedId)

  const closedDescriptor = h.host
    .listSessions()
    .find(s => s.appSessionId === closedId)
  expect(closedDescriptor?.status).toBe('exited')
  expect(closedDescriptor?.restorable).toBe(true)
})

test('IDLE-PARK — a PARKED_EXIT_CODE exit marks parked → disconnected+restorable (crash-shaped, tab kept); a non-park exit stays crashed', async () => {
  const h = makeHost()

  // Session P: parks (self-exit with PARKED_EXIT_CODE; the tombstone stays).
  const parked = await h.host.createSession({ cwd: h.cwd })
  expect(parked.ok).toBe(true)
  if (!parked.ok) return
  const parkedId = parked.value.appSessionId
  h.supervisor.emitReady(parkedId, 'engine-parked')
  await settle(() => h.registry.findSession(parkedId)?.engineSessionId === 'engine-parked')
  writeTranscript(h.storageDir, 'engine-parked')

  // Capture the LIVE descriptor before parking (status ready, not restorable) —
  // it grants a tab in the renderer's shell reducer.
  const liveDescriptor = h.host.listSessions().find(s => s.appSessionId === parkedId)
  expect(liveDescriptor?.status).toBe('ready')
  expect(liveDescriptor?.restorable).toBe(false)
  expect(liveDescriptor?.parked).toBe(false)

  h.events.length = 0
  h.supervisor.emitPark(parkedId)
  await settle(() => h.registry.findSession(parkedId)?.shutdown === 'parked')

  // Classified as PARKED, not crashed — but byte-identical descriptor to a crash.
  expect(h.registry.findSession(parkedId)?.shutdown).toBe('parked')
  const parkedDescriptor = h.host.listSessions().find(s => s.appSessionId === parkedId)
  expect(parkedDescriptor?.status).toBe('disconnected')
  expect(parkedDescriptor?.restorable).toBe(true)
  // §1b — the ONE bit that separates this from a crash, and the reason four
  // descriptor-derived surfaces stopped calling an intentional reclaim
  // `crashed`. Everything else about the descriptor stays byte-identical.
  expect(parkedDescriptor?.parked).toBe(true)

  // The live gate: an unpark spawns BEFORE `upsertOnSpawn` clears the row's
  // `shutdown` mark (`registry.ts` sets it to null only inside that upsert), so
  // for that window a live child coexists with a `'parked'` row. Reading the
  // mark alone would paint a booting engine as resting and swallow `starting`.
  h.supervisor.emitReady(parkedId, 'engine-parked')
  const respawning = h.host.listSessions().find(s => s.appSessionId === parkedId)
  expect(h.registry.findSession(parkedId)?.shutdown).toBe('parked')
  expect(respawning?.status).toBe('ready')
  expect(respawning?.parked).toBe(false)
  h.supervisor.emitPark(parkedId)
  await settle(() => h.registry.findSession(parkedId)?.shutdown === 'parked')
  const statusEvent = h.events.find(e => e.type === 'session-status')
  expect(statusEvent).toBeDefined()
  if (statusEvent?.type === 'session-status') {
    expect(statusEvent.session.status).toBe('disconnected')
    expect(statusEvent.session.restorable).toBe(true)
  }
  // Tombstone kept: restart/restore-in-place stays host-accepted.
  expect(h.supervisor.records.has(parkedId)).toBe(true)

  // Tab-kept (the CRASH branch of foldTabMembership): fold the real live-then-
  // parked descriptors through the renderer's public shell reducer and assert
  // the tab survives the park — the zero-visual-change guarantee (§1).
  let shell = createShellState()
  shell = reduceShellState(shell, { type: 'session-added', session: liveDescriptor! })
  expect(shell.tabs[parkedId]).toBe(true)
  shell = reduceShellState(shell, { type: 'session-status', session: parkedDescriptor! })
  expect(shell.tabs[parkedId]).toBe(true)

  // Contrast — a non-park exit (any other code) is still a CRASH, unchanged.
  const crashed = await h.host.createSession({ cwd: h.cwd })
  expect(crashed.ok).toBe(true)
  if (!crashed.ok) return
  const crashedId = crashed.value.appSessionId
  h.supervisor.emitReady(crashedId, 'engine-nonpark')
  await settle(() => h.registry.findSession(crashedId)?.engineSessionId === 'engine-nonpark')
  writeTranscript(h.storageDir, 'engine-nonpark')
  h.supervisor.emitCrash(crashedId)
  await settle(() => h.registry.findSession(crashedId)?.shutdown === 'crashed')
  expect(h.registry.findSession(crashedId)?.shutdown).toBe('crashed')
})

test('restoreSession restores a crashed session whose tombstone record is still registered', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-resume-crash')
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-resume-crash')
  writeTranscript(h.storageDir, 'engine-resume-crash')

  h.supervisor.emitCrash(appSessionId)
  await settle(() => h.registry.findSession(appSessionId)?.shutdown === 'crashed')

  // Restore must deregister the tombstone and re-spawn with the resume id —
  // pre-fix this failed as "already live" off the dead record.
  const result = await h.host.restoreSession(appSessionId)
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.value.appSessionId).toBe(appSessionId)
  const spawned = h.supervisor.records.get(appSessionId)
  expect(spawned?.status).toBe('spawning')
  expect(spawned?.resumeEngineSessionId).toBe('engine-resume-crash')
  // Row flipped back to live — the deregistering kill was NOT re-reported as a
  // fresh crash over the new spawn.
  expect(h.registry.findSession(appSessionId)?.shutdown).toBeNull()
})

/* ------------------------------------------------------------------------- *
 * listSessions — live ∪ restorable
 * ------------------------------------------------------------------------- */

test('listSessions returns live ∪ restorable with live status winning', async () => {
  const h = makeHost()
  // A restorable-only row.
  const restorableId = randomUUID()
  writeTranscript(h.storageDir, 'engine-rest')
  await h.registry.upsertOnSpawn({ appSessionId: restorableId, cwd: h.cwd })
  await h.registry.fillEngineSessionId(restorableId, 'engine-rest')
  await h.registry.markClean(restorableId)

  // A live one.
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  h.supervisor.emitReady(created.value.appSessionId, 'engine-live2')
  await settle(
    () => h.registry.findSession(created.value.appSessionId)?.engineSessionId === 'engine-live2',
  )

  const list = h.host.listSessions()
  const ids = list.map(s => s.appSessionId).sort()
  expect(ids).toContain(restorableId)
  expect(ids).toContain(created.value.appSessionId)

  const liveDescriptor = list.find(s => s.appSessionId === created.value.appSessionId)
  expect(liveDescriptor?.status).toBe('ready')
  const restDescriptor = list.find(s => s.appSessionId === restorableId)
  expect(restDescriptor?.status).toBe('exited')
  expect(restDescriptor?.restorable).toBe(true)
})

test('single session lookup matches list membership without visiting other chats', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const stopped = await h.host.createSession({ cwd: h.cwd })
  if (!stopped.ok) throw new Error('create failed')
  const liveId = created.value.appSessionId
  const stoppedId = stopped.value.appSessionId
  h.supervisor.records.get(stoppedId)!.status = 'exited'

  const savedId = randomUUID()
  const missingId = randomUUID()
  const removedId = randomUUID()
  const unregisteredId = randomUUID()
  for (const [id, engineId] of [[savedId, 'saved'], [missingId, 'missing']] as const) {
    await h.registry.upsertOnSpawn({ appSessionId: id, cwd: h.cwd })
    await h.registry.fillEngineSessionId(id, engineId)
    await h.registry.markClean(id)
  }
  writeTranscript(h.storageDir, 'saved')
  h.supervisor.records.set(removedId, { ...h.supervisor.records.get(stoppedId)!, sessionId: removedId })
  h.supervisor.records.set(unregisteredId, { ...h.supervisor.records.get(liveId)!, sessionId: unregisteredId })

  const listed = new Map(h.host.listSessions().map(session => [session.appSessionId, session]))
  expect(listed.get(liveId)?.status).toBe('spawning')
  expect(listed.get(stoppedId)).toMatchObject({ status: 'exited', restorable: false })
  expect(listed.get(savedId)?.restorable).toBe(true)
  expect(listed.has(missingId)).toBe(false)
  expect(listed.has(removedId)).toBe(false)
  expect(listed.has(unregisteredId)).toBe(false)

  h.registry.restorable = () => { throw new Error('registry list built') }
  h.supervisor.listSessions = () => { throw new Error('supervisor list built') }
  const original = h.registry.hasTranscript.bind(h.registry)
  const probes: string[] = []
  h.registry.hasTranscript = id => { probes.push(id); return original(id) }
  for (const id of [liveId, stoppedId, savedId, missingId, removedId, unregisteredId, 'invalid']) {
    probes.length = 0
    expect(h.host.getListedSession(id)).toEqual(listed.get(id))
    expect(probes.every(probed => probed === id)).toBe(true)
  }
})

test('a terminal tombstone whose registry row was reaped is not listed (no empty-id ghost)', () => {
  // Reachable shape: a crashed session's terminal row is bound-reaped
  // (enforceBound) while its supervisor tombstone lingers. descriptorFor must
  // return undefined for it — pre-fix it minted a ghost descriptor with
  // appSessionId '' via descriptorFromRow(undefined, live.status) (SF7).
  const h = makeHost()
  h.supervisor.records.set('tombstone-no-row', {
    sessionId: 'tombstone-no-row',
    generation: randomUUID(),
    status: 'exited',
    pid: 999,
    socketPath: '/tmp/fake/tomb.sock',
    cwd: h.cwd,
  })
  const list = h.host.listSessions()
  expect(list.some(s => s.appSessionId === '')).toBe(false)
  expect(list.some(s => s.appSessionId === 'tombstone-no-row')).toBe(false)
})

/* ------------------------------------------------------------------------- *
 * HostEvent stream — status / exit / add / remove
 * ------------------------------------------------------------------------- */

test('HostEvent stream fires on add, status, exit', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value

  const types = () => h.events.map(e => e.type)
  expect(types()).toContain('session-added')

  h.events.length = 0
  h.supervisor.setStatus(appSessionId, 'disconnected')
  await settle(() => types().includes('session-status'))
  expect(types()).toContain('session-status')

  h.events.length = 0
  // A sidecar death the host did not ask for (crash) still emits a status
  // event. Driven via emitCrash so the fake's record state matches the real
  // supervisor (record kept, terminal status) — a raw exit with the record
  // left 'ready' is a state the real supervisor cannot produce (HA-6).
  h.supervisor.emitCrash(appSessionId)
  await settle(() => types().includes('session-status'))
  expect(types()).toContain('session-status')
})

/* ------------------------------------------------------------------------- *
 * registry_unavailable — write failure degrades persistence, never kills the
 * session.
 * ------------------------------------------------------------------------- */

test('registry_unavailable: a failing registry write does not kill the session', async () => {
  const storageDir = tempDir()
  const cwd = join(storageDir, 'proj')
  mkdirSync(cwd, { recursive: true })
  const logs: string[] = []
  // A registry whose lock acquire always rejects → every persist fails (swallowed).
  const registry = new SessionRegistry({
    storageDir,
    log: line => logs.push(line),
    acquireLock: async () => {
      throw new Error('lock held')
    },
  })
  const supervisor = new FakeSupervisor()
  const events: HostEvent[] = []
  const host = new Host({
    supervisor: supervisor as never,
    registry,
    validateCwd: (c: string) => (c === cwd ? { ok: true, realpath: c } : { ok: false }),
    log: line => logs.push(line),
  })
  host.subscribe(e => events.push(e))

  const result = await host.createSession({ cwd })
  // Session still spawned (persistence degraded, not fatal).
  expect(result.ok).toBe(true)
  expect(supervisor.records.size).toBe(1)
  expect(registry.lastWriteFailed).toBe(true)
  // The degradation is observable (the host surfaced registry_unavailable).
  expect(logs.some(l => l.includes('registry_unavailable'))).toBe(true)
})

test('registry_unavailable: an unwritable config directory leaves the session live', async () => {
  const storageDir = tempDir()
  const cwd = join(storageDir, 'proj')
  mkdirSync(cwd, { recursive: true })
  const logs: string[] = []
  const registry = new SessionRegistry({
    storageDir,
    log: line => logs.push(line),
    // Lock acquisition has its own bounded retry policy. This case is about
    // the write after ownership, so model an already-acquired lock and let the
    // real atomic write hit the directory permissions below.
    acquireLock: async () => async () => {},
  })
  const supervisor = new FakeSupervisor()
  const host = new Host({
    supervisor: supervisor as never,
    registry,
    validateCwd: (candidate: string) =>
      candidate === cwd ? { ok: true, realpath: candidate } : { ok: false },
    log: line => logs.push(line),
  })

  // Exercise the operating-system failure rather than an injected writer. The
  // project already exists, so removing write permission from the config home
  // blocks only registry persistence; it must not take down the live engine.
  chmodSync(storageDir, 0o500)
  try {
    const result = await host.createSession({ cwd })

    expect(result.ok).toBe(true)
    expect(supervisor.records.size).toBe(1)
    expect(registry.lastWriteFailed).toBe(true)
    expect(logs.some(line => line.includes('registry_unavailable'))).toBe(true)
    expect(logs.some(line => line.includes('EACCES'))).toBe(true)
    expect(existsSync(registry.filePath)).toBe(false)
  } finally {
    chmodSync(storageDir, 0o700)
  }
})

test('setPeerWakeBlocked reports a failed write instead of claiming the block was saved', async () => {
  // The counterpart to the test above, and the reason both exist. There the
  // degrade-not-die posture is right: the session spawned, it works, and the
  // caller has a live tab whatever the file did. Here there is no liveness to
  // protect and durability is the whole promise ("survives close, park, restore
  // and relaunch"), so an ok result meant the user set the block, saw the menu
  // agree, and found it gone at the next launch.
  //
  // The write fails for real: no stubbed writer, no injected lock. The document
  // on disk is replaced by a directory at the same path, so the merge read
  // inside `persist()` throws EISDIR — one of the five failures `persist()`
  // swallows, and the one a stub would be least likely to imitate.
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(`create failed: ${created.error.code}`)
  const { appSessionId } = created.value
  await settle(() => existsSync(h.registry.filePath))

  const lastPersisted = JSON.parse(readFileSync(h.registry.filePath, 'utf8')) as {
    sessions: { appSessionId: string; peerWakeBlocked?: boolean }[]
  }
  expect(lastPersisted.sessions.some(r => r.peerWakeBlocked === true)).toBe(false)

  rmSync(h.registry.filePath)
  mkdirSync(h.registry.filePath)

  h.events.length = 0
  const blocked = await h.host.setPeerWakeBlocked(appSessionId, true)

  expect(blocked.ok).toBe(false)
  if (blocked.ok) return
  expect(blocked.error.code).toBe('registry_unavailable')
  expect(h.registry.lastWriteFailed).toBe(true)

  // Narrowed, not inverted: the block IS in force for this run, and the menu is
  // told so. Rolling the row back on a write failure would leave the control
  // doing nothing at all, which is worse than losing it at the next launch.
  expect(h.registry.findSession(appSessionId)?.peerWakeBlocked).toBe(true)
  const published = h.events
    .filter(e => e.type === 'session-status')
    .map(e => (e as { session: { appSessionId: string; peerWakeBlocked?: boolean } }).session)
    .filter(session => session.appSessionId === appSessionId)
  expect(published.at(-1)?.peerWakeBlocked).toBe(true)
})

/* ------------------------------------------------------------------------- *
 * closeSession on a restorable-only (not live) row still succeeds
 * ------------------------------------------------------------------------- */

test('closeSession on a known restorable-only row succeeds without a live process', async () => {
  const h = makeHost()
  const appSessionId = randomUUID()
  writeTranscript(h.storageDir, 'engine-idle')
  await h.registry.upsertOnSpawn({ appSessionId, cwd: h.cwd })
  await h.registry.fillEngineSessionId(appSessionId, 'engine-idle')
  await h.registry.markClean(appSessionId)

  const result = await h.host.closeSession(appSessionId)
  expect(result.ok).toBe(true)
  expect(h.registry.findSession(appSessionId)?.shutdown).toBe('clean')
})

/* ------------------------------------------------------------------------- *
 * SF6 — restoreSession re-checks transcript existence AT restore time
 * ------------------------------------------------------------------------- */

test('restoreSession fails session_not_found when the transcript vanished after launch', async () => {
  const h = makeHost()
  const appSessionId = randomUUID()
  // A clean, restorable row — but NO transcript on disk (pruned since launch).
  await h.registry.upsertOnSpawn({ appSessionId, cwd: h.cwd })
  await h.registry.fillEngineSessionId(appSessionId, 'engine-pruned')
  await h.registry.markClean(appSessionId)
  // Deliberately do NOT writeTranscript('engine-pruned').

  const result = await h.host.restoreSession(appSessionId)
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_not_found')
  // Nothing spawned — we never offer a restore we cannot perform.
  expect(h.supervisor.records.has(appSessionId)).toBe(false)
})

/* ------------------------------------------------------------------------- *
 * §9-A4 at READ time — a row that acquired its `engineSessionId` DURING THIS RUN
 * but never materialized a transcript.
 *
 * The two-id bridge stamps `engineSessionId` from the ready frame, i.e. at
 * SPAWN, while the engine writes the `.jsonl` only on the first user/assistant
 * message (`src/utils/sessionStorage.ts` materializeSessionFile). Every session
 * opened and never typed in is therefore a row with a non-null `engineSessionId`
 * pointing at a file that does not exist. The launch reap drops those, but it
 * only runs BETWEEN launches — so for the rest of the run the row was advertised
 * as restorable and the sidecar died `resume-failed` on click.
 * ------------------------------------------------------------------------- */

test('a session opened and never typed in is never offered as restorable: no union entry, no preview, no tab, no restore', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  // Ready stamps the transcript key at spawn…
  h.supervisor.emitReady(appSessionId, 'engine-never-typed')
  await settle(
    () =>
      h.registry.findSession(appSessionId)?.engineSessionId === 'engine-never-typed' &&
      h.events.some(e => e.type === 'session-status'),
  )
  // …and deliberately NO writeTranscript: no turn ever ran.
  expect(h.registry.findSession(appSessionId)?.engineSessionId).toBe('engine-never-typed')

  const liveDescriptor = h.host.listSessions().find(s => s.appSessionId === appSessionId)
  expect(liveDescriptor?.status).toBe('ready')

  h.events.length = 0
  const closed = await h.host.closeSession(appSessionId)
  expect(closed.ok).toBe(true)

  // Gone from the live ∪ restorable union — it is neither.
  expect(h.host.listSessions().some(s => s.appSessionId === appSessionId)).toBe(false)
  // Not previewable: main must not read an at-rest transcript cache for an id
  // the host cannot vouch for (the IS-A boundary).
  expect(h.host.canPreview(appSessionId)).toBe(false)
  // The stream reports it REMOVED. A `session-status` would be actively wrong
  // here: `restorable === false` is how the renderer recognises a tab.
  expect(h.events.map(e => e.type)).toContain('session-removed')
  expect(h.events.some(e => e.type === 'session-status')).toBe(false)

  // Renderer projection through the real shell reducer: the tab it had while
  // live is released and no roster row survives to be clicked.
  let shell = createShellState()
  shell = reduceShellState(shell, { type: 'session-added', session: liveDescriptor! })
  expect(shell.tabs[appSessionId]).toBe(true)
  for (const event of h.events) shell = reduceShellState(shell, event)
  expect(shell.tabs[appSessionId]).toBeUndefined()
  expect(shell.byId[appSessionId]).toBeUndefined()

  // And the restore it would have offered is refused — it was never performable.
  const restored = await h.host.restoreSession(appSessionId)
  expect(restored.ok).toBe(false)
  if (!restored.ok) expect(restored.error.code).toBe('session_not_found')

  // A late file cannot resurrect a discarded desktop address. Real history
  // remains discoverable independently through the engine catalog.
  writeTranscript(h.storageDir, 'engine-never-typed')
  const offered = h.host.listSessions().find(s => s.appSessionId === appSessionId)
  expect(offered).toBeUndefined()
  expect(h.host.canPreview(appSessionId)).toBe(false)
})

test('restartSession refuses to resume an engineSessionId with no transcript (the asymmetry with restoreSession is closed)', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-no-file')
  await settle(
    () => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-no-file',
  )
  // No transcript — a session opened and never typed in.
  const pidBefore = h.supervisor.getSessionProcessId(appSessionId)
  const restartsBefore = h.registry.findSession(appSessionId)?.restartCount
  h.evicted.length = 0

  const refused = await h.host.restartSession(appSessionId)
  expect(refused.ok).toBe(false)
  if (!refused.ok) expect(refused.error.code).toBe('session_not_found')
  // Nothing was restarted: no fresh child, no replay eviction, and crucially no
  // `restartCount` bump — the live registry showed restartCount 2 from exactly
  // this retry loop, one bump per failed resume.
  expect(h.supervisor.getSessionProcessId(appSessionId)).toBe(pidBefore)
  expect(h.registry.findSession(appSessionId)?.restartCount).toBe(restartsBefore)
  expect(h.evicted).not.toContain(appSessionId)

  // With a transcript the same restart succeeds and carries the resume id.
  writeTranscript(h.storageDir, 'engine-no-file')
  const accepted = await h.host.restartSession(appSessionId)
  expect(accepted.ok).toBe(true)
  expect(h.supervisor.records.get(appSessionId)?.resumeEngineSessionId).toBe(
    'engine-no-file',
  )
})

test('a RESUME_FAILED_EXIT_CODE exit retires an id whose transcript FILE exists but carries no loadable conversation; an ordinary crash does not', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-unloadable')
  await settle(
    () => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-unloadable',
  )
  // The file EXISTS — this is the engine's "no conversation found" case, which
  // `existsSync` structurally cannot see. Only the exit code reports it.
  writeTranscript(h.storageDir, 'engine-unloadable')

  h.supervisor.emitResumeFailed(appSessionId)
  await settle(() => h.registry.findSession(appSessionId)?.shutdown === 'crashed')

  // The row is still crash-marked on disk (the process did die unasked) …
  expect(h.registry.findSession(appSessionId)?.shutdown).toBe('crashed')
  // … but it is no longer advertised, and neither spawn path will retry it.
  expect(
    h.host.listSessions().find(s => s.appSessionId === appSessionId)?.restorable,
  ).toBe(false)
  expect(h.host.canPreview(appSessionId)).toBe(false)
  const rejectedRestart = await h.host.restartSession(appSessionId)
  expect(rejectedRestart.ok).toBe(false)

  // CONTRAST — an ordinary crash with the same transcript on disk stays a real
  // restore offer. The verdict is the exit CODE, not the death.
  const other = await h.host.createSession({ cwd: h.cwd })
  expect(other.ok).toBe(true)
  if (!other.ok) return
  const otherId = other.value.appSessionId
  h.supervisor.emitReady(otherId, 'engine-plain-crash')
  await settle(() => h.registry.findSession(otherId)?.engineSessionId === 'engine-plain-crash')
  writeTranscript(h.storageDir, 'engine-plain-crash')
  h.supervisor.emitCrash(otherId)
  await settle(() => h.registry.findSession(otherId)?.shutdown === 'crashed')
  expect(h.host.listSessions().find(s => s.appSessionId === otherId)?.restorable).toBe(true)

  // The verdict holds for the rest of the run: an explicit restore of the retired
  // id is refused too, so nothing can re-arm the retry loop, and no sidecar is
  // spawned to fail again.
  const restored = await h.host.restoreSession(appSessionId)
  expect(restored.ok).toBe(false)
  if (!restored.ok) expect(restored.error.code).toBe('session_not_found')
  expect(h.supervisor.records.get(appSessionId)?.status).toBe('exited')
})

test('a busy resume exit is clean and remains a retryable restore offer', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-busy')
  await settle(
    () => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-busy',
  )
  writeTranscript(h.storageDir, 'engine-busy')

  h.supervisor.emitResumeBusy(appSessionId)
  await settle(
    () =>
      h.registry.findSession(appSessionId)?.shutdown === 'clean' &&
      h.logs.some(line => line.includes('resume_busy')),
  )

  expect(h.registry.findSession(appSessionId)?.shutdown).toBe('clean')
  expect(
    h.host.listSessions().find(s => s.appSessionId === appSessionId)?.restorable,
  ).toBe(true)
  expect(h.logs.some(line => line.includes('resume_busy'))).toBe(true)
  // `canResume` consults the private resume-failed verdict set. Remaining true
  // proves a busy refusal did not permanently retire the transcript.
  expect(h.host.canResume(appSessionId)).toBe(true)
  expect(h.host.canPreview(appSessionId)).toBe(true)
  expect((await h.host.restoreSession(appSessionId)).ok).toBe(true)
})

/* ------------------------------------------------------------------------- *
 * SF7 — listSessions excludes rows that are neither live nor restorable
 * ------------------------------------------------------------------------- */

test('listSessions omits a clean row that never acquired an engineSessionId', async () => {
  const h = makeHost()
  // A spawn that failed before any ready frame: the pre-written row is marked
  // clean with engineSessionId still null.
  h.supervisor.throwOnNextSpawn = new Error('boom')
  const failed = await h.host.createSession({ cwd: h.cwd })
  expect(failed.ok).toBe(false)

  // The failed row is clean + null-engineSessionId → NOT a tab, NOT restorable.
  const list = h.host.listSessions()
  expect(list.length).toBe(0)
})

/* ------------------------------------------------------------------------- *
 * SF5 — restartSession refreshes the registry advisory fields (pid/socketPath)
 * ------------------------------------------------------------------------- */

test('restartSession refreshes the row pid + socketPath from the fresh child', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  const oldPid = h.registry.findSession(appSessionId)?.enginePid
  const oldSock = h.registry.findSession(appSessionId)?.socketPath
  h.evicted.length = 0

  const result = await h.host.restartSession(appSessionId)
  expect(result.ok).toBe(true)

  const row = h.registry.findSession(appSessionId)
  // Advisory fields now match the FRESH child, not the dead one.
  expect(row?.enginePid).toBe(h.supervisor.getSessionProcessId(appSessionId))
  expect(row?.socketPath).toBe(h.supervisor.getSessionSocketPath(appSessionId))
  expect(row?.enginePid).not.toBe(oldPid)
  expect(row?.socketPath).not.toBe(oldSock)
  // Replay evicted around the restart (P3-0 carry preserved).
  expect(h.evicted).toContain(appSessionId)
})

test('restartSession resumes the current engineSessionId instead of minting blank context', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-restart-context')
  await settle(
    () =>
      h.registry.findSession(appSessionId)?.engineSessionId ===
      'engine-restart-context',
  )
  writeTranscript(h.storageDir, 'engine-restart-context')

  const result = await h.host.restartSession(appSessionId)
  expect(result.ok).toBe(true)

  expect(h.supervisor.records.get(appSessionId)?.resumeEngineSessionId).toBe(
    'engine-restart-context',
  )
  expect(h.registry.findSession(appSessionId)?.engineSessionId).toBe(
    'engine-restart-context',
  )
})

test('restartSession rejects an unknown/non-live id (session_not_found)', async () => {
  const h = makeHost()
  const result = await h.host.restartSession(randomUUID())
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_not_found')
})

test('restartSession refuses a row whose cwd no longer exists, leaving the live sidecar untouched (invalid_cwd)', async () => {
  // The supervisor KILLS the child before it respawns (`supervisor.ts` restartSession),
  // and a dead cwd only surfaces on the fresh child's async error handler as
  // `failed`. So without the same HC1 re-check `restoreSession` performs, moving
  // a live session's directory turns a Restart click into a destroyed sidecar.
  let workspaceExists = true
  const h = makeHost({
    validateCwd: (c: string): CwdValidation =>
      workspaceExists ? { ok: true, realpath: c } : { ok: false },
  })
  const created = await h.host.createSession({ cwd: h.cwd })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const { appSessionId } = created.value
  const pidBefore = h.supervisor.getSessionProcessId(appSessionId)
  const sockBefore = h.supervisor.getSessionSocketPath(appSessionId)
  const restartsBefore = h.registry.findSession(appSessionId)?.restartCount
  h.evicted.length = 0

  // The directory is moved/deleted while the session is live.
  workspaceExists = false
  const refused = await h.host.restartSession(appSessionId)
  expect(refused.ok).toBe(false)
  if (!refused.ok) expect(refused.error.code).toBe('invalid_cwd')

  // The live child is untouched: no restart (same pid + socketPath), no replay
  // eviction, no restartCount bump.
  expect(h.supervisor.getSessionProcessId(appSessionId)).toBe(pidBefore)
  expect(h.supervisor.getSessionSocketPath(appSessionId)).toBe(sockBefore)
  expect(h.evicted).not.toContain(appSessionId)
  expect(h.registry.findSession(appSessionId)?.restartCount).toBe(restartsBefore)

  // With the directory back, the same restart succeeds.
  workspaceExists = true
  const accepted = await h.host.restartSession(appSessionId)
  expect(accepted.ok).toBe(true)
  expect(h.supervisor.getSessionProcessId(appSessionId)).not.toBe(pidBefore)
})

/* ------------------------------------------------------------------------- *
 * #15 — createSessionInWorkspace: the per-workspace "+" spawns a FRESH session
 * in an existing workspace named by a REGISTRY id. HC1 BOUNDARY: the renderer
 * names an id, never a path; the host re-derives + re-validates the cwd from its
 * OWN registry row and spawns with NO resume.
 * ------------------------------------------------------------------------- */

test('createSessionInWorkspace ACCEPTS a known registry id: fresh session in the row cwd, no resume', async () => {
  const h = makeHost()
  // Seed a workspace: a registry row rooted at h.cwd (the "representative" the
  // renderer would name from the group's active/first row).
  const repId = randomUUID()
  await h.registry.upsertOnSpawn({
    appSessionId: repId,
    cwd: h.cwd,
    forked: true,
  })

  const result = await h.host.createSessionInWorkspace(repId)
  expect(result.ok).toBe(true)
  if (!result.ok) return

  // A FRESH session: a NEW appSessionId (not the named one), rooted at the row's
  // host-validated cwd, spawned with NO resume (blank engine context).
  expect(result.value.appSessionId).not.toBe(repId)
  expect(result.value.cwd).toBe(h.cwd)
  expect(result.value.engineSessionId).toBeNull()
  expect(result.value.forked).toBe(false)
  const spawned = h.supervisor.records.get(result.value.appSessionId)
  expect(spawned?.cwd).toBe(h.cwd)
  expect(spawned?.resumeEngineSessionId).toBeUndefined()
  expect(
    h.events.some(
      e =>
        e.type === 'session-added' &&
        e.session.appSessionId === result.value.appSessionId,
    ),
  ).toBe(true)
})

test('createSessionInWorkspace RE-DERIVES the cwd from validateCwd, not the stored row string (HC1)', async () => {
  // A host whose validateCwd canonicalizes the row cwd to a DIFFERENT realpath
  // (symlink skew): the spawn must use the re-derived realpath, proving the host
  // never trusts the raw stored value.
  const storageDir = tempDir()
  const rowCwd = join(storageDir, 'link')
  const realCwd = join(storageDir, 'real')
  mkdirSync(realCwd, { recursive: true })
  const logs: string[] = []
  const registry = new SessionRegistry({
    storageDir,
    log: line => logs.push(line),
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
  })
  const supervisor = new FakeSupervisor()
  const host = new Host({
    supervisor: supervisor as never,
    registry,
    validateCwd: (c: string): CwdValidation =>
      c === rowCwd ? { ok: true, realpath: realCwd } : { ok: false },
    log: line => logs.push(line),
  })
  const repId = randomUUID()
  await registry.upsertOnSpawn({ appSessionId: repId, cwd: rowCwd })

  const result = await host.createSessionInWorkspace(repId)
  expect(result.ok).toBe(true)
  if (!result.ok) return
  // The re-derived realpath — never the raw row string — is what got spawned.
  expect(result.value.cwd).toBe(realCwd)
  expect(supervisor.records.get(result.value.appSessionId)?.cwd).toBe(realCwd)
})

test('createSessionInWorkspace REJECTS a renderer-supplied raw path (session_not_found, nothing spawned)', async () => {
  const h = makeHost()
  // The argument is typed `SessionId` (a string id) — the renderer is
  // structurally unable to pass a cwd object. Even a raw filesystem-path string
  // smuggled across the boundary is not a UUID, so it is rejected before any
  // lookup: the renderer can NEVER author a cwd through this method.
  const before = h.supervisor.records.size
  const rawPath = '/etc' as SessionId
  const result = await h.host.createSessionInWorkspace(rawPath)
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_not_found')
  // No session spawned, and the path never became a cwd anywhere.
  expect(h.supervisor.records.size).toBe(before)
  expect(
    [...h.supervisor.records.values()].some(r => r.cwd === '/etc'),
  ).toBe(false)
})

test('createSessionInWorkspace REJECTS a well-formed id absent from the registry (session_not_found)', async () => {
  const h = makeHost()
  // A syntactically valid UUID that names no registry row — the renderer cannot
  // conjure a workspace the host does not already own.
  const result = await h.host.createSessionInWorkspace(randomUUID())
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session_not_found')
  expect(h.supervisor.records.size).toBe(0)
})

test('createSessionInWorkspace RE-VALIDATES a stale row cwd and refuses (invalid_cwd, nothing spawned)', async () => {
  // A row whose directory was moved/deleted since it was written: validateCwd now
  // rejects it. The host must not spawn into a stale cwd (HC1 defense in depth).
  const h = makeHost({ validateCwd: () => ({ ok: false }) })
  const repId = randomUUID()
  await h.registry.upsertOnSpawn({ appSessionId: repId, cwd: h.cwd })

  const result = await h.host.createSessionInWorkspace(repId)
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('invalid_cwd')
  expect(h.supervisor.records.size).toBe(0)
})

test('createSessionInWorkspace REJECTS a non-string payload coerced by main to a non-UUID (session_not_found, nothing spawned)', async () => {
  const h = makeHost()
  // main's IPC handler coerces the renderer arg with `String(appSessionId)`
  // (main.ts:1057) before it reaches the host. A non-string / object / array /
  // null payload stringifies to a non-UUID, so the host rejects it at the
  // id-shape gate (HC2) before any registry lookup — nothing is ever spawned.
  const payloads: unknown[] = [null, undefined, 123, true, {}, ['a', 'b'], []]
  for (const payload of payloads) {
    const coerced = String(payload) as SessionId
    const result = await h.host.createSessionInWorkspace(coerced)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('session_not_found')
  }
  expect(h.supervisor.records.size).toBe(0)
})

test('createSessionInWorkspace is subject to the HC4 spawn cap (refuses past the rate limit → session_limit)', async () => {
  const h = makeHost()
  // A representative workspace row the per-workspace "+" names.
  const repId = randomUUID()
  await h.registry.upsertOnSpawn({ appSessionId: repId, cwd: h.cwd })

  // Fill the spawn-rate window: each "+" mints a FRESH session in that workspace.
  for (let i = 0; i < MAX_SPAWNS_PER_WINDOW; i++) {
    const r = await h.host.createSessionInWorkspace(repId)
    expect(r.ok).toBe(true)
  }
  // The next "+" is refused by checkSpawnLimits, exactly like createSession.
  const overflow = await h.host.createSessionInWorkspace(repId)
  expect(overflow.ok).toBe(false)
  if (!overflow.ok) expect(overflow.error.code).toBe('session_limit')

  // Advancing past the window frees the cap again (same checkSpawnLimits path).
  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const next = await h.host.createSessionInWorkspace(repId)
  expect(next.ok).toBe(true)
})

/* ------------------------------------------------------------------------- *
 * B3 — shutdownAll marks every live row CLEAN (die-with-window ≠ crash)
 * ------------------------------------------------------------------------- */

test('shutdownAll marks live rows clean and kills the sidecars', async () => {
  const h = makeHost()
  const a = await h.host.createSession({ cwd: h.cwd })
  const b = await h.host.createSession({ cwd: h.cwd })
  expect(a.ok && b.ok).toBe(true)
  if (!a.ok || !b.ok) return
  h.supervisor.emitReady(a.value.appSessionId, 'engine-quit-a')
  h.supervisor.emitReady(b.value.appSessionId, 'engine-quit-b')
  await settle(() => h.registry.findSession(b.value.appSessionId)?.engineSessionId === 'engine-quit-b')
  writeTranscript(h.storageDir, 'engine-quit-a')
  writeTranscript(h.storageDir, 'engine-quit-b')

  // Both rows are live (shutdown: null) before the quit.
  expect(h.registry.findSession(a.value.appSessionId)?.shutdown).toBeNull()
  expect(h.registry.findSession(b.value.appSessionId)?.shutdown).toBeNull()

  await h.host.shutdownAll()

  // A clean quit leaves BOTH rows marked clean — not left null (which the next
  // launch's orphan sweep would report as crashed).
  expect(h.registry.findSession(a.value.appSessionId)?.shutdown).toBe('clean')
  expect(h.registry.findSession(b.value.appSessionId)?.shutdown).toBe('clean')
  // Sidecars gone; replay evicted.
  expect(h.supervisor.records.size).toBe(0)
  expect(h.evicted).toContain(a.value.appSessionId)
  expect(h.evicted).toContain(b.value.appSessionId)
})

for (const confirmed of [true, false]) {
  test(`shutdownAll defers clean state until captured exit confirmation: ${confirmed}`, async () => {
    const h = makeHost()
    const created = await h.host.createSession({ cwd: h.cwd })
    if (!created.ok) throw new Error('create failed')
    const id = created.value.appSessionId
    h.supervisor.emitReady(id, 'engine-barrier')
    await settle(() => h.registry.findSession(id)?.engineSessionId === 'engine-barrier')
    writeTranscript(h.storageDir, 'engine-barrier')
    const before = h.registry.findSession(id)!
    const pid = before.enginePid
    const socketPath = before.socketPath
    let finish!: (value: { confirmed: boolean; unresolvedSessionIds: string[] }) => void
    h.supervisor.shutdown = () => new Promise(resolve => { finish = resolve })
    const barrier = h.host.shutdownAll()
    expect(h.host.shutdownAll()).toBe(barrier)
    expect(h.registry.findSession(id)?.shutdown).toBeNull()
    finish({ confirmed, unresolvedSessionIds: confirmed ? [] : [id] })
    expect((await barrier).confirmed).toBe(confirmed)
    expect(h.registry.findSession(id)?.shutdown).toBe(confirmed ? 'clean' : null)
    expect(h.registry.findSession(id)?.enginePid).toBe(pid)
    expect(h.registry.findSession(id)?.socketPath).toBe(socketPath)
    expect(h.evicted.includes(id)).toBe(confirmed)
  })
}

test('shutdownAll discards unused ready and parked Chats but preserves their files', async () => {
  const root = tempDir()
  const h = makeHost({
    managedStorage: new ManagedStorage({
      appDataBase: join(root, 'user-data'),
      ownershipDir: join(root, 'ownership'),
    }),
    validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
  })
  const ids: string[] = []
  const files: string[] = []
  for (const parked of [false, true]) {
    const created = await h.host.createManagedChat()
    if (!created.ok) throw new Error('create failed')
    const { appSessionId, cwd } = created.value
    const engineId = randomUUID()
    ids.push(appSessionId)
    files.push(join(cwd, 'keep.txt'))
    writeFileSync(files.at(-1)!, 'preserved')
    h.supervisor.emitReady(appSessionId, engineId)
    // The row and even its file can change before the registry releases its
    // lock. Wait for each callback's post-persistence status before shutdown.
    await settle(() => h.events.some(event => event.type === 'session-status' &&
      event.session.appSessionId === appSessionId && event.session.engineSessionId === engineId))
    if (parked) {
      h.supervisor.emitPark(appSessionId)
      // Ignore the synchronous status from emitPark itself.
      const afterExit = h.events.length
      await settle(() => h.events.slice(afterExit).some(event => event.type === 'session-status' &&
        event.session.appSessionId === appSessionId && event.session.parked))
    }
  }
  const doc = JSON.parse(readFileSync(h.registry.filePath, 'utf8')) as { sessions: { shutdown: string | null }[] }
  expect(doc.sessions.some(row => row.shutdown === 'parked')).toBe(true)
  expect((await h.host.shutdownAll()).persistenceConfirmed).toBe(true)
  expect(h.supervisor.records.size).toBe(0)
  expect(h.registry.sessions).toEqual([])
  for (const id of ids) {
    expect(h.evicted).toContain(id)
    expect(h.events.some(event => event.type === 'session-removed' && event.appSessionId === id)).toBe(true)
  }
  for (const file of files) expect(readFileSync(file, 'utf8')).toBe('preserved')
  const relaunched = new SessionRegistry({
    storageDir: h.storageDir,
    transcriptPathFor: (_cwd, id) => join(h.storageDir, 'transcripts', `${id}.jsonl`),
  })
  expect(await relaunched.launch()).toEqual([])
})

/* ------------------------------------------------------------------------- *
 * B4 — host ops await the registry launch sweep before touching the registry
 * ------------------------------------------------------------------------- */

test('createSession awaits the launch gate before spawning (no interleave)', async () => {
  const storageDir = tempDir()
  const cwd = join(storageDir, 'proj')
  mkdirSync(cwd, { recursive: true })
  const registry = new SessionRegistry({
    storageDir,
    transcriptPathFor: (_c, e) => join(storageDir, 'transcripts', `${e}.jsonl`),
  })
  const supervisor = new FakeSupervisor()

  // A launch gate that resolves only when we release it.
  let releaseLaunch = () => {}
  const launched = new Promise<void>(resolve => {
    releaseLaunch = resolve
  })
  let launchDone = false
  const gated = launched.then(() => {
    launchDone = true
  })

  const host = new Host({
    supervisor: supervisor as never,
    registry,
    validateCwd: (c: string) => (c === cwd ? { ok: true, realpath: c } : { ok: false }),
    launched: gated,
  })

  // Fire a create BEFORE the gate resolves.
  const pending = host.createSession({ cwd })
  // Give the microtask queue a few turns — the spawn must NOT have happened yet.
  await new Promise(r => setTimeout(r, 10))
  expect(launchDone).toBe(false)
  expect(supervisor.records.size).toBe(0)

  // Release the gate; now the create proceeds.
  releaseLaunch()
  const result = await pending
  expect(launchDone).toBe(true)
  expect(result.ok).toBe(true)
  expect(supervisor.records.size).toBe(1)

  rmSync(storageDir, { recursive: true, force: true })
})

/* ------------------------------------------------------------------------- *
 * Host-plane review LOW fixes (2026-07-05): F3 crash labeling · F4 single
 * restartCount bump · F5 session-removed on runtime reaps
 * ------------------------------------------------------------------------- */

test('F3: a mid-run sidecar crash marks the row crashed, and a later quit does NOT relabel it clean', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const id = created.value.appSessionId
  h.supervisor.emitReady(id, 'engine-crash-test')
  await settle(() => h.registry.findSession(id)?.engineSessionId === 'engine-crash-test')

  // Crash: the child exits without the host asking. emitCrash keeps the
  // record with a terminal status, matching the real supervisor's un-killed
  // death path (HA-6 — a raw exit left the record 'ready', an unreal state).
  h.supervisor.emitCrash(id)
  await settle(() => h.registry.findSession(id)?.shutdown === 'crashed')
  expect(h.registry.findSession(id)?.shutdown).toBe('crashed')
  expect(h.registry.findSession(id)?.enginePid).toBe(10001)

  // Quit after the crash: markLiveCleanSync must not relabel the crash.
  await h.host.shutdownAll()
  expect(h.registry.findSession(id)?.shutdown).toBe('crashed')
  // The row kept its engineSessionId — still restorable, honestly flagged.
  expect(h.registry.findSession(id)?.engineSessionId).toBe('engine-crash-test')
})

test('IDLE-PARK — an ordinary quit marks PARKED rows clean, so the next launch does not read them as crashed', async () => {
  const h = makeHost()

  // Session P parks (the host reclaimed its engine); session C genuinely crashes.
  const parked = await h.host.createSession({ cwd: h.cwd })
  const crashed = await h.host.createSession({ cwd: h.cwd })
  if (!parked.ok || !crashed.ok) throw new Error('create failed')
  const parkedId = parked.value.appSessionId
  const crashedId = crashed.value.appSessionId
  h.supervisor.emitReady(parkedId, 'engine-parked-quit')
  h.supervisor.emitReady(crashedId, 'engine-crashed-quit')
  await settle(() => h.registry.findSession(crashedId)?.engineSessionId === 'engine-crashed-quit')
  writeTranscript(h.storageDir, 'engine-parked-quit')
  writeTranscript(h.storageDir, 'engine-crashed-quit')

  h.supervisor.emitPark(parkedId)
  h.supervisor.emitCrash(crashedId)
  await settle(() => h.registry.findSession(parkedId)?.shutdown === 'parked')
  await settle(() => h.registry.findSession(crashedId)?.shutdown === 'crashed')

  // Wait for the FILE, not just the in-memory doc. Every write point mutates
  // the row and then persists, so `findSession` reports the new value while the
  // write behind it is still in flight — and the relaunch below reads the file.
  // Without this the two rows reached it in whatever order the pending persists
  // happened to settle, and one that arrived still holding `engineSessionId:
  // null` is a row the launch reap is entitled to drop.
  await settle(() =>
    (
      JSON.parse(readFileSync(h.registry.filePath, 'utf8')) as {
        sessions: { engineSessionId: string | null }[]
      }
    ).sessions.every(row => row.engineSessionId !== null),
  )

  // The quit. A park is a reclaim the host chose, so an ordinary quit that finds
  // one is an ordinary quit — the parked row ends clean. A real crash is still
  // never relabelled.
  await h.host.shutdownAll()
  expect(h.registry.findSession(parkedId)?.shutdown).toBe('clean')
  expect(h.registry.findSession(crashedId)?.shutdown).toBe('crashed')

  // The half the user sees: a fresh launch reading that file. Before this fix
  // the parked row was still `'parked'` on disk and `normalizeShutdown` turned
  // it into `'crashed'`, so a session nothing had happened to came back
  // dead-toned in the sidebar, the Sessions page and the palette.
  const next = new SessionRegistry({
    storageDir: h.storageDir,
    log: () => {},
    // The same hermetic resolution the harness uses. With the real one both
    // rows point at transcripts that do not exist under this temp dir, and the
    // launch reap drops them before the assertions below can look.
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(h.storageDir, 'transcripts', `${engineSessionId}.jsonl`),
  })
  await next.launch()
  expect(next.findSession(parkedId)?.shutdown).toBe('clean')
  expect(next.findSession(crashedId)?.shutdown).toBe('crashed')
})

test('F3: a failed spawn (no exit event behind it) also marks the row crashed', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const id = created.value.appSessionId

  h.supervisor.setStatus(id, 'failed')
  await settle(() => h.registry.findSession(id)?.shutdown === 'crashed')
  expect(h.registry.findSession(id)?.shutdown).toBe('crashed')
})

test('F3: closeSession still records a CLEAN shutdown (the closing guard holds)', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const id = created.value.appSessionId
  h.supervisor.emitReady(id, 'engine-clean-test')
  await settle(() => h.registry.findSession(id)?.engineSessionId === 'engine-clean-test')
  writeTranscript(h.storageDir, 'engine-clean-test')

  const closed = await h.host.closeSession(id)
  expect(closed.ok).toBe(true)
  await settle(() => h.registry.findSession(id)?.shutdown === 'clean')
  expect(h.registry.findSession(id)?.shutdown).toBe('clean')
})

test('F4: a fresh createSession lands with restartCount 0; one restart bumps it exactly once', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const id = created.value.appSessionId
  h.supervisor.emitReady(id, 'engine-f4')
  await settle(() => h.registry.findSession(id)?.engineSessionId === 'engine-f4')
  // A session that actually ran a turn has a materialized transcript — required
  // for the restart below, which now refuses to resume an id with no transcript
  // (§9-A4, the guard `restoreSession` always had). This test is about
  // restartCount, so it uses the real shape rather than exercising that refusal.
  writeTranscript(h.storageDir, 'engine-f4')

  // Pre-fix, the create path's second (advisory) upsert had already bumped
  // this to 1.
  expect(h.registry.findSession(id)?.restartCount).toBe(0)
  // The advisory fields still landed (the split must not lose them).
  expect(h.registry.findSession(id)?.enginePid).toBeGreaterThan(0)
  expect(h.registry.findSession(id)?.socketPath).toContain('/tmp/fake/')

  const restarted = await h.host.restartSession(id)
  expect(restarted.ok).toBe(true)
  expect(h.registry.findSession(id)?.restartCount).toBe(1)
})

test('F5: a runtime bound-reap emits session-removed for the reaped terminal row', async () => {
  const storageDir = tempDir()
  // Fast no-op advisory lock: this test writes ~70 registry persists; the
  // locking discipline itself is covered by the concurrent-writer test.
  const registry = new SessionRegistry({
    storageDir,
    log: () => {},
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
    acquireLock: async () => async () => {},
  })
  const h = makeHost({ registry })
  const { MAX_REGISTRY_SESSIONS } = await import('./registry.js')

  // Fill the registry to the bound with terminal rows. Seeded off the CONSTANT,
  // not a literal 32 — this test proves the reap still emits `session-removed`
  // at whatever the bound is, and hardcoding the old value would have quietly
  // stopped exercising the reap at all when the bound was raised (it did).
  const seeded: string[] = []
  for (let i = 0; i < MAX_REGISTRY_SESSIONS; i++) {
    const id = randomUUID()
    seeded.push(id)
    await registry.upsertOnSpawn({ appSessionId: id, cwd: '/seeded' })
    await registry.markClean(id)
  }
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)

  // One row past the bound (a live create) must reap one terminal row — and the
  // reap must surface on the HostEvent stream, not silently vanish from the file.
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(`create failed: ${created.error.code}`)

  const removed = h.events.filter(e => e.type === 'session-removed')
  expect(removed.length).toBe(1)
  expect(seeded).toContain(
    (removed[0] as { type: 'session-removed'; appSessionId: string }).appSessionId,
  )
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)
  // The new live row survived; the reaped one is gone from the doc.
  expect(registry.findSession(created.value.appSessionId)).toBeDefined()
})

/* ------------------------------------------------------------------------- *
 * canPreview — the IS-A transcript-cache gate (not-live + restorable row)
 * ------------------------------------------------------------------------- */

test('canPreview is true only for a not-live restorable row; false for live/unknown/non-restorable', async () => {
  const h = makeHost()

  // Unknown / malformed id → false (no row).
  expect(h.host.canPreview(randomUUID())).toBe(false)
  expect(h.host.canPreview('not-a-uuid')).toBe(false)

  // A LIVE session (ready) is never previewable — restoreSession would reject an
  // already-live id, so canPreview must force false while a process is live.
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-live')
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-live')
  expect(h.host.canPreview(appSessionId)).toBe(false)

  // Close it → not-live + restorable row (transcript + engineSessionId) → true.
  writeTranscript(h.storageDir, 'engine-live')
  const closed = await h.host.closeSession(appSessionId)
  expect(closed.ok).toBe(true)
  expect(h.host.canPreview(appSessionId)).toBe(true)

  // A clean row that never acquired an engineSessionId is NOT restorable → false.
  const orphan = randomUUID()
  await h.registry.upsertOnSpawn({ appSessionId: orphan, cwd: h.cwd })
  await h.registry.markClean(orphan)
  expect(h.host.canPreview(orphan)).toBe(false)
})

test('canResume reads transcript truth for a live idle-park candidate', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const { appSessionId } = created.value
  h.supervisor.emitReady(appSessionId, 'engine-park-candidate')
  await settle(
    () =>
      h.registry.findSession(appSessionId)?.engineSessionId ===
      'engine-park-candidate',
  )

  // Ready stamps an id before any message has materialized its transcript.
  expect(h.host.canResume(appSessionId)).toBe(false)

  writeTranscript(h.storageDir, 'engine-park-candidate')
  expect(h.host.canResume(appSessionId)).toBe(true)

  // The predicate is read-time, so it also catches a transcript pruned after a
  // completed turn instead of inferring resumability from message recency.
  rmSync(join(h.storageDir, 'transcripts', 'engine-park-candidate.jsonl'))
  expect(h.host.canResume(appSessionId)).toBe(false)
})

/**
 * Create-after-shutdown. `ensureHost` fires the primary `createSession` as
 * fire-and-forget, and it awaits the registry launch gate before spawning — so a
 * window closed during launch lets that continuation resume AFTER
 * `shutdownAll()` has already killed everything. Without a terminal state on the
 * supervisor it spawns a sidecar nothing owns, which then outlives the window it
 * was supposed to die with (D6).
 */
test('createSession that resumes after shutdownAll fails closed instead of spawning', async () => {
  const h = makeHost()

  // Start the create, then tear down before awaiting it — the launch-gate race.
  const pending = h.host.createSession({ cwd: h.cwd })
  await h.host.shutdownAll()
  const result = await pending

  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.error.code).toBe('session_unreachable')

  // Nothing was spawned, and the row written before the spawn attempt is not
  // left masquerading as live for the next launch's orphan sweep.
  expect(h.supervisor.records.size).toBe(0)
  for (const row of h.registry.sessions) {
    expect(row.shutdown).not.toBeNull()
  }
})

test('shutdownAll marks every live row clean so the next launch sweep sees no crash', async () => {
  const h = makeHost()
  const first = await h.host.createSession({ cwd: h.cwd })
  const second = await h.host.createSession({ cwd: h.cwd })
  expect(first.ok && second.ok).toBe(true)
  if (!first.ok || !second.ok) throw new Error('create failed')
  h.supervisor.emitReady(first.value.appSessionId, 'engine-clean-first')
  h.supervisor.emitReady(second.value.appSessionId, 'engine-clean-second')
  await settle(() => h.registry.findSession(second.value.appSessionId)?.engineSessionId === 'engine-clean-second')
  writeTranscript(h.storageDir, 'engine-clean-first')
  writeTranscript(h.storageDir, 'engine-clean-second')
  expect(h.registry.sessions.every(row => row.shutdown === null)).toBe(true)

  await h.host.shutdownAll()

  expect(h.registry.sessions.length).toBe(2)
  expect(h.registry.sessions.every(row => row.shutdown === 'clean')).toBe(true)
})

test('shutdown reports confirmed process exit separately from a failed durable clean mark', async () => {
  const h = makeHost()
  expect((await h.host.createSession({ cwd: h.cwd })).ok).toBe(true)
  const original = h.registry.markLiveCleanSync.bind(h.registry)
  h.registry.markLiveCleanSync = excluded => {
    const marked = original(excluded)
    Object.defineProperty(h.registry, 'lastWriteFailed', { get: () => true })
    return marked
  }
  expect(await h.host.shutdownAll()).toEqual({ confirmed: true, unresolvedSessionIds: [], persistenceConfirmed: false })
})

test('shutdown fences and drains a late relocation without starting its replacement', async () => {
  const storageRoot = tempDir()
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = storageRoot
  let finish!: () => void
  let entered = false
  const gate = new Promise<void>(resolve => { finish = resolve })
  try {
    const managedStorage = new ManagedStorage({
      appDataBase: join(storageRoot, 'user-data'), ownershipDir: join(storageRoot, 'ownership'),
    })
    const h = makeHost({
      managedStorage,
      validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
      relocate: async () => { entered = true; await gate },
    })
    const created = await h.host.createManagedChat()
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.appSessionId
    const source = h.registry.findSession(id)!.cwd
    const engineSessionId = randomUUID()
    writeTranscript(h.storageDir, engineSessionId)
    h.supervisor.emitReady(id, engineSessionId)
    emitMoveReadyContext(h.supervisor, id)
    await settle(() => h.registry.findSession(id)?.engineSessionId === engineSessionId)
    h.supervisor.onSend = (sessionId, message) => {
      if ((message as { type?: string }).type === 'app.park') h.supervisor.emitPark(sessionId)
    }
    const moving = h.host.moveSession(id, h.cwd)
    await settle(() => entered)
    let ended = false
    const shutdown = h.host.shutdownAll()
    void shutdown.then(() => { ended = true })
    await Promise.resolve()
    expect(ended).toBe(false)
    expect((await h.host.moveSession(id, h.cwd)).ok).toBe(false)
    finish()
    expect((await moving).ok).toBe(false)
    expect((await shutdown).confirmed).toBe(true)
    expect(h.supervisor.spawnedIds).toHaveLength(1)
    expect(h.registry.findSession(id)?.cwd).toBe(source)
  } finally {
    finish()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

/* ------------------------------------------------------------------------- *
 * Peer sessions — naming, the wake-block toggle, and the HR4 churn rule
 * (PEER-SESSIONS §2/§6 · HOST-REQUEST-PLANE HR4)
 * ------------------------------------------------------------------------- */

test('every created session is named, the name reaches the spawn config, and a restore never renames it', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(`create failed: ${created.error.code}`)
  const { appSessionId } = created.value

  const name = h.registry.findSession(appSessionId)?.name
  expect(typeof name).toBe('string')
  expect(name!.length).toBeGreaterThan(0)
  // The name is handed to the child at spawn, not after: the sidecar's system
  // prompt is fixed when its controller is built, before any socket exists.
  expect(h.supervisor.records.get(appSessionId)?.name).toBe(name!)
  // …and the descriptor carries it, so the sidebar renders from state.
  expect(created.value.name).toBe(name!)
  expect(created.value.peerWakeBlocked).toBe(false)

  // Give the row a transcript, close it, and restore: the name must survive.
  h.supervisor.emitReady(appSessionId, 'engine-named')
  await settle(() => h.registry.findSession(appSessionId)?.engineSessionId === 'engine-named')
  writeTranscript(h.storageDir, 'engine-named')
  await h.host.closeSession(appSessionId)
  const restored = await h.host.restoreSession(appSessionId)
  if (!restored.ok) throw new Error(`restore failed: ${restored.error.code}`)
  expect(restored.value.name).toBe(name!)
  expect(h.supervisor.records.get(appSessionId)?.name).toBe(name!)
})

test('a launch renames the recently-active rows a build without the field stripped, and leaves the rest', async () => {
  // The registry exactly as a build that predates `name` leaves it. `validateRow`
  // is a closed whitelist, so such a build drops the field from every row it
  // loads and writes the stripped document back at its own launch — one run of a
  // stale packaged app un-names a fully named registry. These are `clean` rows
  // with transcripts: the closed history rows `peersOf`
  // (`app/main/peerRequestPlane.ts`) drops for having no name, which is what
  // makes the loss permanent — a row nobody can list is a row nobody can wake,
  // and only a spawn would have given it a name back.
  //
  // The repair is bounded by `NAME_REPAIR_WINDOW_MS` on `lastAttachedAt`, so this
  // pins THREE outcomes, one per row shape below. The stale row is the one a
  // future reader will read as a bug: it is not one. A registry stripped at 224
  // rows would otherwise hand a model a 223-name roster, and the window trades
  // the archive's addressability for one a model can actually read.
  const storageDir = tempDir()
  const cwd = join(storageDir, 'project')
  mkdirSync(cwd, { recursive: true })
  const registryPath = join(storageDir, 'registry.json')

  const day = 24 * 60 * 60 * 1000
  const now = Date.now()
  // Ages straddle the window rather than sitting on it: a row one hour inside is
  // as much a pass as one a minute inside, and a test that hugs the boundary
  // fails on clock skew instead of on behaviour.
  const rows = [
    { id: randomUUID(), age: 1 * day, name: undefined },
    { id: randomUUID(), age: NAME_REPAIR_WINDOW_MS - 6 * 60 * 60 * 1000, name: undefined },
    { id: randomUUID(), age: NAME_REPAIR_WINDOW_MS + 3 * day, name: undefined },
    // Named, and far outside the window: proves the write-once rule is about the
    // field being present, not about the row being recent enough to touch.
    { id: randomUUID(), age: 90 * day, name: 'Kept' },
  ]
  const [freshest, insideEdge, stale, alreadyNamed] = rows
  const repaired = [freshest!.id, insideEdge!.id]
  rows.forEach((_row, index) => writeTranscript(storageDir, `engine-strip-${index}`))
  writeFileSync(
    registryPath,
    `${JSON.stringify(
      {
        registryVersion: 1,
        hostPid: process.pid,
        updatedAt: now,
        sessions: rows.map((row, index) => ({
          appSessionId: row.id,
          engineSessionId: `engine-strip-${index}`,
          cwd,
          forked: false,
          createdAt: now - row.age,
          lastAttachedAt: now - row.age,
          lastMessageSentAt: null,
          shutdown: 'clean',
          ...(row.name === undefined ? {} : { name: row.name }),
        })),
      },
      null,
      2,
    )}\n`,
  )

  const registry = new SessionRegistry({
    storageDir,
    log: () => {},
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
  })
  const supervisor = new FakeSupervisor()
  const host = new Host({
    supervisor: supervisor as never,
    registry,
    validateCwd: (candidate: string): CwdValidation =>
      candidate === cwd ? { ok: true, realpath: candidate } : { ok: false },
    launched: registry.launch(),
  })

  await settle(() =>
    repaired.every(
      id =>
        host.listSessions().find(session => session.appSessionId === id)?.name != null,
    ),
  )
  // The stale row is asserted as a NEGATIVE, so give the fill every chance to
  // reach it first — otherwise this passes because the repair had not run yet.
  await drain()

  const named = new Map(
    host.listSessions().map(session => [session.appSessionId, session.name]),
  )
  expect(named.size).toBe(rows.length)

  // (1) Inside the window: repaired.
  for (const id of repaired) {
    expect(typeof named.get(id as SessionId)).toBe('string')
    expect(named.get(id as SessionId)!.length).toBeGreaterThan(0)
  }
  // Uniqueness is the point of a name: the allocator must widen its reserved set
  // as it goes, not hand the same pool entry to every row it repairs.
  expect(new Set(repaired.map(id => named.get(id as SessionId))).size).toBe(
    repaired.length,
  )

  // (2) Outside the window: left nameless, ON PURPOSE. This row is now outside
  // the peer world for good — it cannot be listed, so it cannot be woken, so it
  // never spawns and never earns a name later. It stays openable from history.
  expect(named.get(stale!.id as SessionId)).toBeNull()

  // (3) Already named: untouched regardless of age.
  expect(named.get(alreadyNamed!.id as SessionId)).toBe('Kept')

  // …and it reached DISK. The in-memory row is what the previous test asserted,
  // and the in-memory row is exactly what survives a quit only if it is written.
  const persisted = JSON.parse(readFileSync(registryPath, 'utf8')) as {
    sessions: Array<{ appSessionId: string; name?: string }>
  }
  const onDisk = new Map(persisted.sessions.map(row => [row.appSessionId, row.name]))
  for (const id of repaired) {
    expect(onDisk.get(id)).toBe(named.get(id as SessionId)!)
  }
  expect(onDisk.get(stale!.id)).toBeUndefined()
  expect(onDisk.get(alreadyNamed!.id)).toBe('Kept')

  // Idempotent: a second launch over the repaired file renames nothing, and does
  // not reconsider the stale row either — the window is not a retry schedule.
  const relaunched = new SessionRegistry({
    storageDir,
    log: () => {},
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
  })
  const second = new Host({
    supervisor: new FakeSupervisor() as never,
    registry: relaunched,
    validateCwd: (candidate: string): CwdValidation =>
      candidate === cwd ? { ok: true, realpath: candidate } : { ok: false },
    launched: relaunched.launch(),
  })
  await settle(() => second.listSessions().length === rows.length)
  await drain()
  for (const session of second.listSessions()) {
    expect(session.name).toBe(named.get(session.appSessionId)!)
  }
})

test('allocation consults the names on registry rows, not just the cursor', async () => {
  // R3. Six sequential creates draw six consecutive pool entries whether or not
  // the reserved set is consulted, because the host carries the picker's cursor
  // across spawns — so "they were all different" proves nothing.
  //
  // The case that matters in life is a RELAUNCH: `peerNameCursor` is in-memory
  // and reseeded by `randomPeerNameCursor()` every launch, so it comes back at
  // an arbitrary offset and the registry rows are the only thing standing
  // between it and a duplicate. Drive exactly that: learn where the cursor is,
  // plant a row holding the very name the next allocation would hand out, and
  // require the host to step over it.
  const h = makeHost()
  const first = await h.host.createSession({ cwd: h.cwd })
  if (!first.ok) throw new Error('first create failed')
  const firstName = String(first.value.name)

  // After allocating `firstName` the cursor sits one past it, so this is the
  // name an unreserved allocation would return next.
  const firstIndex = PEER_NAME_POOL.findIndex(entry => entry === firstName)
  expect(firstIndex).toBeGreaterThanOrEqual(0)
  const nextUp = PEER_NAME_POOL[(firstIndex + 1) % PEER_NAME_POOL.length]!

  // Plant it on an unrelated row, the way a relaunch finds names it did not
  // allocate this run.
  await h.registry.upsertOnSpawn({
    appSessionId: randomUUID(),
    cwd: h.cwd,
    name: nextUp,
  })

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const second = await h.host.createSession({ cwd: h.cwd })
  if (!second.ok) throw new Error('second create failed')
  expect(second.value.name).not.toBe(nextUp)
  expect(second.value.name).toBe(
    PEER_NAME_POOL[(firstIndex + 2) % PEER_NAME_POOL.length]!,
  )
})

test('setPeerWakeBlocked persists, publishes the new state, and refuses an unknown id', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(`create failed: ${created.error.code}`)
  const { appSessionId } = created.value

  const blocked = await h.host.setPeerWakeBlocked(appSessionId, true)
  expect(blocked.ok).toBe(true)
  expect(h.registry.findSession(appSessionId)?.peerWakeBlocked).toBe(true)
  // A write-only toggle cannot show its own state: the change must reach the
  // subscriber as a descriptor, not just the file.
  const published = h.events
    .filter(e => e.type === 'session-status')
    .map(e => (e as { session: { appSessionId: string; peerWakeBlocked?: boolean } }).session)
    .filter(session => session.appSessionId === appSessionId)
  expect(published.at(-1)?.peerWakeBlocked).toBe(true)

  const cleared = await h.host.setPeerWakeBlocked(appSessionId, false)
  expect(cleared.ok).toBe(true)
  expect(h.registry.findSession(appSessionId)?.peerWakeBlocked).toBeUndefined()

  const unknown = await h.host.setPeerWakeBlocked(randomUUID(), true)
  expect(unknown.ok).toBe(false)
  if (unknown.ok) return
  expect(unknown.error.code).toBe('session_not_found')
  const malformed = await h.host.setPeerWakeBlocked('not-a-uuid', true)
  expect(malformed.ok).toBe(false)
})

test('HR4: a peer create is refused at the registry bound when nothing is reapable, and the file stops growing', async () => {
  // The create-park-create churn HC4 does not bound: parked rows leave the live
  // count and are exempt from the reap, so without this rule the registry, the
  // tab bar and main's peer state grow without limit at 8 spawns per 10 s.
  const storageDir = tempDir()
  const registry = new SessionRegistry({
    storageDir,
    log: () => {},
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
    acquireLock: async () => async () => {},
  })
  const h = makeHost({ registry })
  const { MAX_REGISTRY_SESSIONS } = await import('./registry.js')

  // One real workspace row to name the workspace, then fill to the bound with
  // PARKED rows — the state the reap refuses to touch.
  const seedSession = await h.host.createSession({ cwd: h.cwd })
  if (!seedSession.ok) throw new Error('seed create failed')
  const workspaceId = seedSession.value.appSessionId
  for (let i = registry.sessions.length; i < MAX_REGISTRY_SESSIONS; i++) {
    const id = randomUUID()
    await registry.upsertOnSpawn({ appSessionId: id, cwd: h.cwd })
    await registry.markParked(id)
  }
  await registry.markParked(workspaceId)
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const refused = await h.host.createSessionInWorkspace(workspaceId, {
    enforceRegistryChurnLimit: true,
  })
  expect(refused.ok).toBe(false)
  if (refused.ok) return
  expect(refused.error.code).toBe('session_limit')
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)

  // The rule is opt-in: the operator's own "+" is not refused because 256 rows
  // happen to be parked. It reaches the ordinary caps instead, which is the
  // behavior every other create has.
  const rendererCreate = await h.host.createSessionInWorkspace(workspaceId)
  expect(rendererCreate.ok).toBe(true)

  // One reapable row is enough for the peer create to proceed again.
  const reapable = randomUUID()
  await registry.upsertOnSpawn({ appSessionId: reapable, cwd: h.cwd })
  await registry.markClean(reapable)
  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const allowed = await h.host.createSessionInWorkspace(workspaceId, {
    enforceRegistryChurnLimit: true,
  })
  expect(allowed.ok).toBe(true)
})

test('a peer create carries its creator id and the creator name into the spawn config', async () => {
  const h = makeHost()
  const creator = await h.host.createSession({ cwd: h.cwd })
  if (!creator.ok) throw new Error('creator create failed')
  const creatorId = creator.value.appSessionId
  const creatorName = String(creator.value.name)

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const peer = await h.host.createSessionInWorkspace(creatorId, {
    createdBy: creatorId,
    model: 'gpt-5.6-luna',
    effort: 'low',
  })
  if (!peer.ok) throw new Error(`peer create failed: ${peer.error.code}`)
  const peerId = peer.value.appSessionId

  // The name is the picker's, never the caller's: PEER-SESSIONS §2 rules out
  // user-chosen call signs in v1, so there is no name argument to pass.
  expect(typeof peer.value.name).toBe('string')
  expect(h.registry.findSession(peerId)?.createdBy).toBe(creatorId)
  // The creator is on the DESCRIPTOR too, as an id: the renderer derives the
  // "Bear, created by Alex" seam row from `name` + `createdBy` (§6) and cannot
  // read the registry itself. Deliberately no resolved creator NAME here, which
  // would bake a reusable name into a snapshot outliving the row (§2).
  expect(peer.value.createdBy).toBe(creatorId)

  const spawned = h.supervisor.records.get(peerId)
  expect(spawned?.name).toBe(String(peer.value.name))
  expect(spawned?.createdBy).toBe(creatorId)
  // The creator's NAME is resolved by the host, the only process that can read
  // the registry, and travels as a label beside the id.
  expect(spawned?.createdByName).toBe(creatorName)
  expect(spawned?.model).toBe('gpt-5.6-luna')
  expect(spawned?.effort).toBe('low')

  // An ordinary user-created session has no creator at all.
  expect(creator.value.createdBy).toBeNull()
  expect(h.registry.findSession(creatorId)?.createdBy).toBeUndefined()
})

test('a restore of a created peer rebuilds the creator id AND the creator name in its spawn config', async () => {
  // PEER-SESSIONS §5 + R1. The doctrine block is built from the spawn env when
  // the controller is constructed, so anything missing here is lost for the life
  // of the process: a restored Bear boots reading as user-created. Every wake
  // takes this path, including the peer-message restore (HRP §4 step 5).
  // The config asserted here is what the supervisor turns into env, which
  // `supervisor.test.ts` proves separately.
  const h = makeHost()
  const alex = await h.host.createSession({ cwd: h.cwd })
  if (!alex.ok) throw new Error('creator create failed')
  const alexId = alex.value.appSessionId
  const alexName = String(alex.value.name)

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const bear = await h.host.createSessionInWorkspace(alexId, { createdBy: alexId })
  if (!bear.ok) throw new Error(`peer create failed: ${bear.error.code}`)
  const bearId = bear.value.appSessionId
  const bearName = String(bear.value.name)
  expect(h.supervisor.records.get(bearId)?.createdByName).toBe(alexName)

  // Park/close Bear, then bring it back the way a peer message would.
  h.supervisor.emitReady(bearId, 'engine-bear')
  await settle(() => h.registry.findSession(bearId)?.engineSessionId === 'engine-bear')
  writeTranscript(h.storageDir, 'engine-bear')
  await h.host.closeSession(bearId)

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const restored = await h.host.restoreSession(bearId)
  if (!restored.ok) throw new Error(`restore failed: ${restored.error.code}`)
  const afterRestore = h.supervisor.records.get(bearId)
  expect(afterRestore?.name).toBe(bearName)
  expect(afterRestore?.createdBy).toBe(alexId)
  expect(afterRestore?.createdByName).toBe(alexName)
})

test('a restart of a created peer re-applies the creator name, not just the opaque id', async () => {
  // The sidecar cannot resolve an id at boot: its system prompt is fixed before
  // the socket to main exists and it may not read the registry. So a restart
  // that carried only `createdBy` would leave Bear holding a value it can never
  // render.
  const h = makeHost()
  const alex = await h.host.createSession({ cwd: h.cwd })
  if (!alex.ok) throw new Error('creator create failed')
  const alexId = alex.value.appSessionId
  const alexName = String(alex.value.name)

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const bear = await h.host.createSessionInWorkspace(alexId, { createdBy: alexId })
  if (!bear.ok) throw new Error(`peer create failed: ${bear.error.code}`)
  const bearId = bear.value.appSessionId
  const bearName = String(bear.value.name)

  h.supervisor.emitReady(bearId, 'engine-bear-restart')
  await settle(
    () => h.registry.findSession(bearId)?.engineSessionId === 'engine-bear-restart',
  )
  writeTranscript(h.storageDir, 'engine-bear-restart')

  // Clear what the create recorded, so the assertion can only pass if the
  // RESTART re-supplied all three values.
  const record = h.supervisor.records.get(bearId)!
  delete record.name
  delete record.createdBy
  delete record.createdByName

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const restarted = await h.host.restartSession(bearId)
  if (!restarted.ok) throw new Error(`restart failed: ${restarted.error.code}`)
  // Re-read rather than reuse the alias above: the `delete`s narrowed its
  // fields to `undefined`, which would make these assertions uncheckable.
  const afterRestart = h.supervisor.records.get(bearId)
  expect(afterRestart?.name).toBe(bearName)
  expect(afterRestart?.createdBy).toBe(alexId)
  expect(afterRestart?.createdByName).toBe(alexName)
})

/**
 * F17, ruling 11 — the case the id check exists for, and the one that used to
 * disarm it.
 *
 * `expectCreatorId` rides a send only when the sidecar can match `to` against a
 * creator NAME it holds. That name was re-resolved from the registry at every
 * spawn, so a reap of the creator's row returned nothing and the child booted
 * with an id and no name: no expectation went on the wire, and the reissued
 * name it was still addressing resolved to a stranger. Exactly the sequence the
 * ruling names, defeated by the reap that creates it.
 *
 * The name is stored on the row now, so the reap cannot take it. Bear is left
 * LIVE while Alex is closed, because the bound reap takes terminal rows and the
 * point here is that only the creator goes.
 */
test('a peer whose creator was reaped is still restarted with the creator name, so the id check stays armed', async () => {
  const storageDir = tempDir()
  const registry = new SessionRegistry({
    storageDir,
    log: () => {},
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
    acquireLock: async () => async () => {},
  })
  const h = makeHost({ registry })
  const { MAX_REGISTRY_SESSIONS } = await import('./registry.js')

  const alex = await h.host.createSession({ cwd: h.cwd })
  if (!alex.ok) throw new Error('creator create failed')
  const alexId = alex.value.appSessionId
  const alexName = String(alex.value.name)

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const bear = await h.host.createSessionInWorkspace(alexId, { createdBy: alexId })
  if (!bear.ok) throw new Error(`peer create failed: ${bear.error.code}`)
  const bearId = bear.value.appSessionId

  // Written at create, while the creator is still there to be named. This is
  // the assertion the whole fix rests on: re-resolving later is what failed.
  expect(registry.findSession(bearId)?.createdByName).toBe(alexName)

  h.supervisor.emitReady(bearId, 'engine-bear-reaped-creator')
  await settle(
    () =>
      registry.findSession(bearId)?.engineSessionId === 'engine-bear-reaped-creator',
  )
  // The local `storageDir` above, not `h.storageDir`: this test builds its own
  // registry to drive the bound reap, and that registry resolves transcripts
  // under its own directory. Restart re-checks the transcript (§9-A4).
  writeTranscript(storageDir, 'engine-bear-reaped-creator')

  // Alex closes and becomes reapable; Bear stays live and does not.
  await h.host.closeSession(alexId)
  await registry.markClean(alexId)

  // Alex is the OLDEST terminal row, so the bound reap takes it first. Seed off
  // the constant for the same reason the F5 test does: a literal would stop
  // exercising the reap the next time the bound moves.
  while (registry.sessions.length < MAX_REGISTRY_SESSIONS) {
    const id = randomUUID()
    await registry.upsertOnSpawn({ appSessionId: id, cwd: '/seeded' })
    await registry.markClean(id)
  }
  const filler = randomUUID()
  await registry.upsertOnSpawn({ appSessionId: filler, cwd: '/seeded' })
  expect(registry.findSession(alexId)).toBeUndefined()
  expect(registry.findSession(bearId)).toBeDefined()

  // Clear what the create recorded, so this can only pass if the RESTART
  // re-supplied the name from the row rather than from a live lookup that now
  // has nothing to find.
  const record = h.supervisor.records.get(bearId)!
  delete record.createdByName

  h.setNow(h.now() + SPAWN_RATE_WINDOW_MS + 1)
  const restarted = await h.host.restartSession(bearId)
  if (!restarted.ok) throw new Error(`restart failed: ${restarted.error.code}`)
  expect(h.supervisor.records.get(bearId)?.createdByName).toBe(alexName)
  expect(h.supervisor.records.get(bearId)?.createdBy).toBe(alexId)
})

test('restoring a row written before peer names existed allocates one and hands it to the spawn', async () => {
  // HOST-REQUEST-PLANE §6 names this test: "restoring a pre-field row allocates
  // a name". It is the load-bearing half of PEER-SESSIONS §2's invariant that
  // every LIVE session has a name — an unnamed live row could never be listed,
  // addressed or reported back to. The other naming tests all restore a row that
  // already has one, so they prove survival, not minting.
  const storageDir = tempDir()
  const cwd = join(storageDir, 'project')
  mkdirSync(cwd, { recursive: true })
  const registryPath = join(storageDir, 'registry.json')
  const appSessionId = randomUUID()

  // The exact on-disk shape of a row written before the field existed: no
  // `name`, no `createdBy`, no `peerWakeBlocked`.
  writeFileSync(
    registryPath,
    `${JSON.stringify({
      registryVersion: 1,
      hostPid: 999999,
      updatedAt: Date.now(),
      sessions: [
        {
          appSessionId,
          engineSessionId: 'engine-prefield',
          cwd,
          forked: false,
          createdAt: 1_700_000_000_000,
          lastAttachedAt: 1_700_000_000_000,
          lastMessageSentAt: null,
          shutdown: 'clean',
        },
      ],
    }, null, 2)}\n`,
  )
  writeTranscript(storageDir, 'engine-prefield')

  const registry = new SessionRegistry({
    storageDir,
    log: () => {},
    transcriptPathFor: (_c, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
  })
  await registry.launch()
  expect(registry.findSession(appSessionId)?.name).toBeUndefined()

  const supervisor = new FakeSupervisor()
  const host = new Host({
    supervisor: supervisor as never,
    registry,
    validateCwd: (c: string): CwdValidation =>
      c === cwd ? { ok: true, realpath: c } : { ok: false },
  })

  const restored = await host.restoreSession(appSessionId)
  if (!restored.ok) throw new Error(`restore failed: ${restored.error.code}`)

  // Minted, persisted, published, and — the half that actually reaches the
  // engine process — handed to the spawn, since the doctrine block is built
  // from the spawn env at controller construction.
  const allocated = registry.findSession(appSessionId)?.name
  expect(typeof allocated).toBe('string')
  expect(PEER_NAME_POOL).toContain(allocated!)
  expect(restored.value.name).toBe(allocated!)
  expect(supervisor.records.get(appSessionId)?.name).toBe(allocated!)
})

test('receiving close waits for settlement before the real host kills and preserves saved history', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error('create failed')
  const id = created.value.appSessionId
  h.supervisor.emitReady(id, id)
  await settle(() => h.registry.findSession(id)?.engineSessionId === id)
  writeTranscript(h.storageDir, id)
  let reserved = true
  let cancelled = false
  const coordinator = new SessionCloseCoordinator({
    authorize: sessionId => h.host.authorizeCloseCancellation(sessionId),
    cancel: async () => { cancelled = true },
    blocked: () => reserved,
    observe: () => {
      expect(cancelled).toBe(true)
      expect(h.supervisor.records.has(id)).toBe(true)
      reserved = false
    },
    close: sessionId => h.host.closeSession(sessionId),
    timeoutMs: 1000,
    retryMs: 1,
  })
  expect((await coordinator.close(id)).ok).toBe(true)
  expect(h.registry.findSession(id)?.engineSessionId).toBe(id)
  expect(h.host.listSessions().find(session => session.appSessionId === id)?.restorable).toBe(true)
  expect(existsSync(join(h.storageDir, 'transcripts', `${id}.jsonl`))).toBe(true)
})

test('close during a branch checkout does not spawn replacement work after the safe Git boundary', async () => {
  const h = makeHost()
  initializeBranchRepo(h.cwd)
  const source = await readyBranchChat(h, h.cwd)
  const transfers: Array<[SessionId, SessionId]> = []
  const before = h.supervisor.spawnedIds.length
  const result = await branchCoordinator(h, transfers, undefined, () => true)(source, 'target')
  expect(!result.ok && 'branchChanged' in result && result.branchChanged).toBe(true)
  expect(branchGit(h.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe('target')
  expect(h.supervisor.spawnedIds.length).toBe(before)
  expect(transfers).toEqual([])
  // The outer close coordinator, not Git cleanup, owns the final stop.
  expect((await h.host.closeSession(source)).ok).toBe(true)
})

test('only fresh peer creation marks the live session-added event', async () => {
  const h = makeHost()
  const creator = await h.host.createSession({ cwd: h.cwd })
  if (!creator.ok) throw new Error(creator.error.message)
  const peer = await h.host.createSessionInWorkspace(creator.value.appSessionId, { createdBy: creator.value.appSessionId })
  if (!peer.ok) throw new Error(peer.error.message)
  const peerId = peer.value.appSessionId
  const latestAdd = (id: SessionId) => h.events.filter(event =>
    event.type === 'session-added' && event.session.appSessionId === id,
  ).at(-1)
  expect(latestAdd(creator.value.appSessionId)).not.toHaveProperty('newPeer')
  expect(latestAdd(peerId)).toMatchObject({ newPeer: true, session: { createdBy: creator.value.appSessionId } })

  const engineId = 'engine-new-peer-event'
  h.supervisor.emitReady(peerId, engineId)
  await settle(() => h.registry.findSession(peerId)?.engineSessionId === engineId)
  writeTranscript(h.storageDir, engineId)
  expect((await h.host.closeSession(peerId)).ok).toBe(true)
  const reopened = await h.host.restoreSession(peerId, { openedByPeer: true })
  expect(reopened).toMatchObject({ ok: true, value: { appSessionId: peerId, createdBy: creator.value.appSessionId } })
  expect(latestAdd(peerId)).toMatchObject({ type: 'session-added', session: { appSessionId: peerId } })
  expect(latestAdd(peerId)).not.toHaveProperty('newPeer')
})

test('peerOpenedAt: stamped by a peer create and each peer wake, untouched by a hand restore', async () => {
  const h = makeHost()
  const repId = randomUUID()
  await h.registry.upsertOnSpawn({ appSessionId: repId, cwd: h.cwd, forked: false })

  const byUser = await h.host.createSessionInWorkspace(repId)
  expect(byUser.ok && byUser.value.peerOpenedAt).toBeNull()

  const byPeer = await h.host.createSessionInWorkspace(repId, { createdBy: repId })
  if (!byPeer.ok) throw new Error(byPeer.error.message)
  const stamp = byPeer.value.peerOpenedAt
  expect(typeof stamp).toBe('number')

  writeTranscript(h.storageDir, 'engine-peer-open')
  const created = await h.host.createSession({ cwd: h.cwd, resumeEngineSessionId: 'engine-peer-open', forked: false })
  if (!created.ok) throw new Error(created.error.message)
  const { appSessionId } = created.value
  const reopen = async (options?: { openedByPeer?: boolean }) => {
    expect((await h.host.closeSession(appSessionId)).ok).toBe(true)
    const result = await h.host.restoreSession(appSessionId, options)
    if (!result.ok) throw new Error(result.error.message)
    return result.value.peerOpenedAt
  }
  expect(await reopen()).toBeNull()
  const woken = await reopen({ openedByPeer: true })
  expect(typeof woken).toBe('number')
  expect(await reopen()).toBe(woken)
})

test('each chat retains both account identities across restart, close/restore and parked wake', async () => {
  const h = makeHost()
  for (const chat of ['a', 'b']) {
    const engineId = `engine-accounts-${chat}`
    writeTranscript(h.storageDir, engineId)
    const created = await h.host.createSession({ cwd: h.cwd, resumeEngineSessionId: engineId })
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.appSessionId
    const selection = { anthropic: `claude-${chat}`, anthropicLoginGeneration: 2, openai: `codex-${chat}` }
    expect(h.supervisor.records.get(id)?.accountSelection).toBeUndefined()
    h.supervisor.emit({
      type: 'frame', sessionId: id,
      frame: { kind: 'accounts.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: id,
        accounts: { initialized: true, activeAccountId: selection.openai,
          anthropicInitialized: true, anthropicActiveAccountId: selection.anthropic,
          anthropicAccounts: [{ id: selection.anthropic, loginGeneration: 9, boundLoginGeneration: 2 }],
        } as never },
    })
    await settle(() => h.registry.findSession(id)?.accountSelection?.anthropic === selection.anthropic)
    expect((await h.host.restartSession(id)).ok).toBe(true)
    expect(h.supervisor.records.get(id)?.accountSelection).toEqual(selection)
    h.supervisor.emit({
      type: 'frame', sessionId: id,
      frame: { kind: 'accounts.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: id,
        accounts: { initialized: true, activeAccountId: null,
          anthropicInitialized: true, anthropicActiveAccountId: null } as never },
    })
    expect((await h.host.closeSession(id)).ok).toBe(true)
    expect((await h.host.restoreSession(id)).ok).toBe(true)
    expect(h.supervisor.records.get(id)?.accountSelection).toEqual(selection)
    h.supervisor.emitReady(id, engineId)
    h.supervisor.emitPark(id)
    await settle(() => h.registry.findSession(id)?.shutdown === 'parked')
    expect((await h.host.restoreSession(id)).ok).toBe(true)
    expect(h.supervisor.records.get(id)?.accountSelection).toEqual(selection)
    expect(h.registry.findSession(id)?.engineSessionId).toBe(engineId)
  }
})

test('main holding lease records actual Codex account without adopting subagent accounts', async () => {
  const h = makeHost()
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  h.supervisor.emit({
    type: 'frame', sessionId: id,
    frame: { kind: 'lease.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: id,
      leases: { strategy: 'sticky', accounts: [], owners: [
        { ownerType: 'subagent', state: 'active', accountId: 'worker-account' },
        { ownerType: 'main', state: 'active', accountId: 'main-account' },
      ] } as never },
  })
  await settle(() => h.registry.findSession(id)?.accountSelection?.openai === 'main-account')
  expect(h.registry.findSession(id)?.accountSelection).toEqual({ openai: 'main-account' })
  const snapshot = (activeAccountId: string | null) => h.supervisor.emit({
    type: 'frame', sessionId: id,
    frame: { kind: 'accounts.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: id,
      accounts: { initialized: true, activeAccountId } as never },
  })
  snapshot('pool-pointer')
  await drain()
  expect(h.registry.findSession(id)?.accountSelection?.openai).toBe('main-account')
  snapshot(null)
  h.supervisor.emit({
    type: 'frame', sessionId: id,
    frame: { kind: 'lease.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: id,
      leases: { strategy: 'sticky', accounts: [], owners: [
        { ownerType: 'main', state: 'active', accountId: 'fallback-while-blocked' },
      ] } as never },
  })
  await drain()
  expect(h.registry.findSession(id)?.accountSelection?.openai).toBe('main-account')
  snapshot('explicit-recovery-account')
  await settle(() => h.registry.findSession(id)?.accountSelection?.openai === 'explicit-recovery-account')
})

test('restart reads routing authority after an ownership claim replaces the captured row', async () => {
  const h = makeHost()
  const engineId = randomUUID()
  writeTranscript(h.storageDir, engineId)
  const created = await h.host.createSession({ cwd: h.cwd, resumeEngineSessionId: engineId })
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  await h.registry.setAccountSelection(id, { openai: 'codex-a' })
  const claim = h.registry.claimForRestore.bind(h.registry)
  let entered!: () => void
  let release!: () => void
  const paused = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  h.registry.claimForRestore = async (...args) => {
    const result = await claim(...args)
    entered()
    await gate
    return result
  }
  const restarting = h.host.restartSession(id)
  await paused
  h.supervisor.emit({
    type: 'frame', sessionId: id,
    frame: { kind: 'accounts.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: id,
      accounts: { initialized: true, activeAccountId: 'codex-b' } as never },
  })
  await settle(() => h.registry.getAccountSelection(id)?.openai === 'codex-b' &&
    !h.registry.hasUnsavedAccountSelection(id))
  release()
  expect((await restarting).ok).toBe(true)
  expect(h.supervisor.records.get(id)?.accountSelection?.openai).toBe('codex-b')
})

test('failed account authority persistence is visible and identical snapshots can recover it', async () => {
  const storageDir = tempDir()
  let fail = false
  const registry = new SessionRegistry({
    storageDir, log: () => {},
    acquireLock: async () => {
      if (fail) throw new Error('synthetic account storage failure')
      return async () => {}
    },
  })
  const h = makeHost({ registry })
  const created = await h.host.createSession({ cwd: h.cwd })
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId
  const snapshot = () => h.supervisor.emit({
    type: 'frame', sessionId: id,
    frame: { kind: 'accounts.snapshot', protocolVersion: PROTOCOL_VERSION, sessionId: id,
      accounts: { initialized: true, activeAccountId: 'codex-b' } as never },
  })
  fail = true
  snapshot()
  await settle(() => h.host.listSessions().find(row => row.appSessionId === id)?.accountSelectionUnsaved === true)
  fail = false
  snapshot()
  await settle(() => h.host.listSessions().find(row => row.appSessionId === id)?.accountSelectionUnsaved === false)
  expect(registry.hasUnsavedAccountSelection(id)).toBe(false)
  expect(registry.getAccountSelection(id)?.openai).toBe('codex-b')
})

test.each(['prepared', 'after abandoned close', 'refused', 'stale', 'restart failure'] as const)('held recovery %s retains ownership and ordinary restart refusal', async outcome => {
  const root = tempDir()
  const managedStorage = new ManagedStorage({ appDataBase: join(root, 'data'), ownershipDir: join(root, 'ownership') })
  const gate = Promise.withResolvers<import('../shared/workspaceHandoff.js').WorkspaceRecoveryPreparation>()
  let prepares = 0, cleanups = 0, recovered = 0
  const h = makeHost({ managedStorage, validateCwd: cwd => existsSync(cwd) ? { ok: true, realpath: realpathSync(cwd) } : { ok: false },
    prepareWorkspaceRecovery: async () => { prepares++; return gate.promise },
    cancelWorkspaceRecovery: async () => { cleanups++ },
    prepareSessionRecovery: () => { recovered++ },
  })
  const created = await h.host.createManagedChat()
  if (!created.ok) throw new Error(created.error.message)
  const id = created.value.appSessionId, engine = randomUUID(), operation = randomUUID()
  h.supervisor.emitReady(id, engine)
  await settle(() => h.registry.findSession(id)?.engineSessionId === engine)
  writeTranscript(h.storageDir, engine)
  await h.registry.markInputAccepted(id)
  const generation = h.host.getSessionGeneration(id)!
  expect((await h.host.reserveWorkspaceJump(id, operation, generation)).ok).toBe(true)
  expect((await h.host.restartSession(id)).ok).toBe(false)
  if (outcome === 'after abandoned close') h.host.releaseWorkspaceJump(id, operation)
  const pid = h.supervisor.getSessionProcessId(id)
  const first = h.host.recoverWorkspaceHandoff(id, operation, generation)
  const second = h.host.recoverWorkspaceHandoff(id, operation, generation)
  expect(second).toBe(first)
  await settle(() => prepares === 1)
  expect(h.supervisor.getSessionProcessId(id)).toBe(pid)
  const cancelClose = outcome === 'after abandoned close' ? await h.host.authorizeCloseCancellation(id) : undefined
  const close = outcome === 'after abandoned close' ? await h.host.closeSession(id) : undefined
  if (outcome === 'stale') h.supervisor.records.get(id)!.generation = randomUUID()
  if (outcome === 'restart failure') h.supervisor.restartSession = async () => { throw new Error('synthetic restart failure') }
  gate.resolve(outcome !== 'refused' ? { ok: true } : { ok: false, reason: 'live_tasks' })
  const result = await first
  const restarted = outcome === 'prepared' || outcome === 'after abandoned close'
  if (cancelClose) expect(cancelClose.ok).toBe(false)
  if (close) expect(close.ok).toBe(false)
  expect(result.ok).toBe(restarted)
  if (outcome === 'refused' && result.ok === false) expect(result.error.message).toContain('Background work is still active')
  expect(prepares).toBe(1)
  expect(cleanups).toBe(1)
  expect(recovered).toBe(restarted || outcome === 'restart failure' ? 1 : 0)
  expect(h.host.isWorkspaceJumpReserved(id)).toBe(true)
  if (restarted) expect(h.supervisor.records.get(id)?.resumeEngineSessionId).toBe(engine)
  else if (outcome !== 'restart failure') expect(h.supervisor.getSessionProcessId(id)).toBe(pid)
})
