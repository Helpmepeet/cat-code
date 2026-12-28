/**
 * The shared body of main's three NDJSON child-worker runners (sessions
 * catalog, accounts pool, transcript backfill). Each of them had independently
 * transcribed the same mechanism: spawn with the hook-suppressing env, a
 * bounded stderr collector, newline framing with a record-size cap, the
 * terminate/timeout/abort trio, the stdin write, and the wait-for-`close`
 * teardown. This module contains no Electron imports and is unit-testable.
 *
 * It owns the MECHANISM and none of the policy. What a record means, what an
 * oversize or unparseable one means, and which terminal condition wins are all
 * decided by the caller: the three runners order their error ladders
 * differently and their messages are asserted verbatim by their own tests, so
 * the ladder stays where it can be read next to the rules it enforces.
 */

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { sidecarEnvironment } from '../shared/sidecarEnvironment.js'

/** Every runner capped its worker's stderr at the same 64 KiB. */
const MAX_WORKER_STDERR_BYTES = 64 * 1024

export type WorkerProcessLifecycle = Readonly<{
  phase: 'started' | 'exited' | 'termination-unconfirmed'
  pid: number
  code?: number | null
  signal?: NodeJS.Signals | null
}>

/**
 * What the caller wants done after a framed record. `'stop'` terminates the
 * worker and stops framing: every stop path in every runner is paired with a
 * kill, and draining more output from a child you have just killed is nobody's
 * intent.
 */
export type NdjsonRecordDisposition = 'continue' | 'stop'

export type WorkerRssMonitor = {
  start: () => void
  /** Stop polling and require a fresh sample before retaining an idle worker. */
  finish: () => Promise<boolean>
}

export type NdjsonWorkerOptions = {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  /** Parsers receive only explicitly allowed environment variables. */
  inheritEnv?: boolean
  maxRssBytes?: number
  /** With a cap, opt out of lifetime polling. The caller brackets each request. */
  connectRssMonitor?: (monitor: WorkerRssMonitor) => void
  /** Inventory reads need the full user/project command and agent catalogs. */
  simpleMode?: boolean
  signal?: AbortSignal
  timeoutMs: number
  spawnWorker?: typeof spawn
  /** A framed line longer than this is never parsed; `onOversizeRecord` fires. */
  maxRecordBytes: number
  /** Written once to stdin before it is closed. Absent closes stdin empty. */
  input?: string
  /** Interactive workers receive stdin send/close functions and return sender cleanup. */
  connectInput?: (send: (input: string) => void, close: () => void) => () => void
  /**
   * Destructive one-shot writes cannot outlive Electron teardown. Abort sends
   * SIGKILL immediately because app.exit can destroy escalation timers.
   */
  forceKillOnAbort?: boolean
  /**
   * Escalate an unanswered SIGTERM to SIGKILL after this long (default 2s).
   */
  escalateKillAfterMs?: number
  finalCloseWaitMs?: number
  /** Stable resource identity for workers that may mutate persistent state. */
  mutationKey?: string
  /** One complete, non-empty NDJSON line. Treat this view into stdout as read-only. */
  onRecord: (line: Buffer) => NdjsonRecordDisposition
  /**
   * A framed line, or the unterminated tail, exceeded `maxRecordBytes`. The
   * worker is terminated and framing stops either way.
   */
  onOversizeRecord: () => void
  /** Metadata-only process lifecycle hook; it never receives worker output. */
  onWorkerLifecycle?: (event: WorkerProcessLifecycle) => void
  /** Receives the worker's trimmed stderr once, if it wrote any. */
  log?: (line: string) => void
}

export type NdjsonWorkerOutcome = {
  code: number | null
  signal: NodeJS.Signals | null
  aborted: boolean
  timedOut: boolean
  memoryExceeded: boolean
  memoryCheckFailed: boolean
  termination: 'confirmed' | 'unconfirmed'
  pid: number | undefined
  killError: unknown
  /** What `stdin` emitted, if anything. The caller decides what it means. */
  stdinError: unknown
  /** Bytes left in the frame buffer with no terminating newline. */
  trailingBytes: number
}

/**
 * Spawn one worker, frame its stdout, reap it, and report how it ended. Rejects
 * only on a spawn error (which `waitForClose` surfaces); every other terminal
 * condition is reported in the outcome for the caller's own ladder to judge.
 */
const pendingWriters = new Set<string>()

export async function runNdjsonWorker(
  options: NdjsonWorkerOptions,
): Promise<NdjsonWorkerOutcome> {
  const spawnWorker = options.spawnWorker ?? spawn
  if (options.mutationKey && pendingWriters.has(options.mutationKey)) {
    throw new Error('Previous worker termination is unconfirmed; replacement is blocked')
  }
  const child = spawnWorker(options.command, options.args, {
    cwd: options.cwd,
    env: {
      ...(options.inheritEnv === false ? options.env : sidecarEnvironment(options.env)),
      // Existing disposable workers stay in SIMPLE mode. The Settings
      // inventory opts out to read user/project skills and agents; its worker
      // never calls full init or starts a session.
      CLAUDE_CODE_SIMPLE: options.simpleMode === false ? '' : '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams
  options.onWorkerLifecycle?.({ phase: 'started', pid: child.pid ?? 0 })

  let pending: Buffer | undefined
  let pendingBytes = 0
  let stderr = Buffer.alloc(0)
  let timedOut = false
  let aborted = false
  let memoryExceeded = false
  let memoryCheckFailed = false
  let stdinError: unknown = null
  let stopped = false
  let childClosed = false
  let forceKillTimer: ReturnType<typeof setTimeout> | null = null
  let finalTimer: ReturnType<typeof setTimeout> | null = null
  let killError: unknown = null
  let finishUnconfirmed: () => void = () => {}
  let terminationRequested = false
  let killRequested = false
  let processExited = false
  let reportedUnconfirmed = false
  const rssLimit = options.maxRssBytes
  let memoryTimer: ReturnType<typeof setInterval> | undefined
  const memoryControl = rssLimit && child.pid ? new AbortController() : undefined
  const pauseMemoryPolling = () => {
    if (memoryTimer !== undefined) clearInterval(memoryTimer)
    memoryTimer = undefined
  }
  const stopMemoryMonitoring = () => { pauseMemoryPolling(); memoryControl?.abort() }
  if (options.mutationKey) pendingWriters.add(options.mutationKey)
  const confirmedExit = (code = child.exitCode, signal = child.signalCode) => {
    // Exit may precede close and a replacement claim. Release only once.
    if (processExited) return
    processExited = true
    stopMemoryMonitoring()
    if (options.mutationKey) pendingWriters.delete(options.mutationKey)
    child.removeListener('exit', confirmedExit)
    child.removeListener('close', confirmedExit)
    if (reportedUnconfirmed) {
      reportedUnconfirmed = false
      options.onWorkerLifecycle?.({ phase: 'exited', pid: child.pid ?? 0, code, signal })
    }
  }
  child.once('exit', confirmedExit)
  child.once('close', confirmedExit)
  const sendSignal = (signal: NodeJS.Signals) => {
    try { child.kill(signal) } catch (error) { killError = error }
  }
  const forceKill = () => {
    if (!killRequested && !processExited) { killRequested = true; sendSignal('SIGKILL') }
    if (finalTimer === null) finalTimer = setTimeout(() => finishUnconfirmed(), options.finalCloseWaitMs ?? 2_000)
  }

  const terminate = (force = false) => {
    if (terminationRequested && !force) return
    terminationRequested = true
    stopMemoryMonitoring()
    if (!processExited && child.exitCode === null && child.signalCode === null) {
      if (force) forceKill()
      else sendSignal('SIGTERM')
    }
    if (force) { if (finalTimer === null) forceKill(); return }
    if (forceKillTimer === null) {
      forceKillTimer = setTimeout(() => {
        if (!childClosed) forceKill()
      }, options.escalateKillAfterMs ?? 2_000)
    }
  }
  let sampling: Promise<boolean> | undefined
  const startMemoryPolling = () => {
    if (!rssLimit || !memoryControl || memoryControl.signal.aborted || memoryTimer !== undefined) return
    memoryTimer = setInterval(() => { void sampleRss(rssLimit) }, 100)
    memoryTimer.unref()
  }
  function sampleRss(limit: number): Promise<boolean> {
    if (!memoryControl || memoryControl.signal.aborted) return Promise.resolve(false)
    sampling ??= new Promise<boolean>(resolve => {
      const measured = (rss: number) => {
        if (memoryControl.signal.aborted) { resolve(false); return }
        memoryCheckFailed = !Number.isFinite(rss) || rss <= 0
        memoryExceeded = rss > limit && !memoryCheckFailed
        if (memoryCheckFailed || memoryExceeded) { terminate(true); resolve(false) }
        else resolve(true)
      }
      try {
        execFile('/bin/ps', ['-o', 'rss=', '-p', String(child.pid)], { timeout: 1_000, signal: memoryControl.signal },
          (error, stdout) => measured(error ? NaN : Number(stdout.trim()) * 1024))
      } catch { measured(NaN) }
    }).finally(() => { sampling = undefined })
    return sampling
  }
  const timeout = setTimeout(() => {
    timedOut = true
    terminate()
  }, options.timeoutMs)
  const onAbort = () => {
    aborted = true
    terminate(options.forceKillOnAbort === true)
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const onStderr = (chunk: Buffer | string) => {
    if (stderr.byteLength >= MAX_WORKER_STDERR_BYTES) return
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    stderr = Buffer.concat([
      stderr,
      next.subarray(0, MAX_WORKER_STDERR_BYTES - stderr.byteLength),
    ])
  }
  child.stderr.on('data', onStderr)

  const onStdout = (chunk: Buffer | string) => {
    if (stopped) return
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let start = 0
    while (start < next.byteLength) {
      const newline = next.indexOf(0x0a, start)
      const end = newline < 0 ? next.byteLength : newline
      const recordBytes = pendingBytes + end - start
      if (recordBytes > options.maxRecordBytes) {
        pending = undefined
        pendingBytes = newline < 0 ? recordBytes : next.byteLength - newline - 1
        stopped = true
        options.onOversizeRecord()
        terminate()
        return
      }

      // Multi-MiB records span many pipe reads. Scan only the new bytes and
      // grow a bounded buffer geometrically instead of recopying each prefix.
      let line: Buffer
      if (!pending && newline >= 0) {
        line = next.subarray(start, end)
      } else {
        if (!pending || pending.byteLength < recordBytes) {
          const capacity = Math.min(options.maxRecordBytes, Math.max(recordBytes, (pending?.byteLength ?? 0) * 2))
          const grown = Buffer.allocUnsafe(capacity)
          pending?.copy(grown, 0, 0, pendingBytes)
          pending = grown
        }
        next.copy(pending, pendingBytes, start, end)
        pendingBytes = recordBytes
        if (newline < 0) return
        line = pending.subarray(0, pendingBytes)
        pending = undefined
        pendingBytes = 0
      }
      start = newline + 1
      if (line.byteLength > 0 && options.onRecord(line) === 'stop') {
        pendingBytes = next.byteLength - start
        stopped = true
        terminate()
        return
      }
    }
  }
  child.stdout.on('data', onStdout)

  const onStdinError = (error: unknown) => {
    stdinError = error
    terminate()
  }
  child.stdin.on('error', onStdinError)
  const closeWait = waitForClose(child, error => { killError = error })
  const closed = closeWait.promise
  const unconfirmed = new Promise<{ code: null; signal: null }>(resolve => {
    finishUnconfirmed = () => resolve({ code: null, signal: null })
  })
  let code: number | null
  let signal: NodeJS.Signals | null
  let disconnectInput: (() => void) | undefined
  try {
    if (rssLimit && memoryControl) {
      if (options.connectRssMonitor) {
        options.connectRssMonitor({
          start: startMemoryPolling,
          async finish() {
            pauseMemoryPolling()
            if (sampling && !await sampling) return false
            return sampleRss(rssLimit)
          },
        })
      } else startMemoryPolling()
    }
    if (options.connectInput) {
      disconnectInput = options.connectInput(input => { child.stdin.write(input) }, () => { child.stdin.end() })
    } else {
      child.stdin.end(options.input)
    }
    if (options.signal?.aborted) onAbort()
    ;({ code, signal } = await Promise.race([closed.then(value => { childClosed = true; confirmedExit(); return value }), unconfirmed]))
    reportedUnconfirmed = !childClosed && !processExited
    options.onWorkerLifecycle?.({ phase: reportedUnconfirmed ? 'termination-unconfirmed' : 'exited', pid: child.pid ?? 0, code, signal })
  } finally {
    clearTimeout(timeout)
    stopMemoryMonitoring()
    if (forceKillTimer !== null) clearTimeout(forceKillTimer)
    if (finalTimer !== null) clearTimeout(finalTimer)
    options.signal?.removeEventListener('abort', onAbort)
    child.stdin.removeListener('error', onStdinError)
    closeWait.cleanup()
    child.stdout.removeListener('data', onStdout)
    child.stderr.removeListener('data', onStderr)
    if (!child.pid) confirmedExit()
    if (childClosed || !child.pid) {
      child.removeListener('exit', confirmedExit)
      child.removeListener('close', confirmedExit)
    }
    stopped = true
    if (!childClosed) {
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    disconnectInput?.()
  }

  const diagnostics = stderr.toString('utf8').trim()
  if (diagnostics) options.log?.(diagnostics)
  return {
    code,
    signal,
    aborted,
    timedOut,
    memoryExceeded,
    memoryCheckFailed,
    termination: childClosed || processExited ? 'confirmed' : 'unconfirmed',
    pid: child.pid,
    killError,
    stdinError,
    trailingBytes: pendingBytes,
  }
}

function waitForClose(
  child: ChildProcessWithoutNullStreams,
  onRunningError: (error: Error) => void,
): { promise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>; cleanup: () => void } {
  let onError: (error: Error) => void
  let onClose: (code: number | null, signal: NodeJS.Signals | null) => void
  const promise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    onError = error => { if (child.pid) onRunningError(error); else reject(error) }
    child.once('error', onError)
    // `exit` can precede delivery of the final stdout chunk. `close` is the
    // child-process guarantee that stdio has drained, so a caller's completion
    // validation cannot race the final record.
    onClose = (code, signal) => resolve({ code, signal })
    child.once('close', onClose)
  })
  return { promise, cleanup: () => {
    child.removeListener('error', onError!)
    child.removeListener('close', onClose!)
  } }
}
