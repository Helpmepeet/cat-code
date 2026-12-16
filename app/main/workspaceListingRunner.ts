import { randomUUID } from 'node:crypto'
import { runNdjsonWorker, type NdjsonWorkerOptions } from './ndjsonWorker.js'
import type { WorkerTiming } from '../shared/workerTiming.js'
import { MAX_WORKSPACE_LISTING_BYTES, parseWorkspaceListingRequest, parseWorkspaceListingReply, type WorkspaceListingRequest, type WorkspaceListingResult } from '../shared/workspaceListingWorker.js'

type Launch = Pick<NdjsonWorkerOptions, 'command' | 'args' | 'cwd' | 'env' | 'onWorkerLifecycle'>
type Reply = NonNullable<ReturnType<typeof parseWorkspaceListingReply>>
type Pending = {
  request: WorkspaceListingRequest
  timer: ReturnType<typeof setTimeout>
  resolve: (reply: Reply) => void
  reject: (error: Error) => void
  received?: boolean
}
const trustReadError = () => new Error('Saved project trust could not be read')

function matchesRequest(result: WorkspaceListingResult, request: WorkspaceListingRequest): boolean {
  if (result.trustedRoots.some(path => !request.roots.includes(path))) return false
  if (request.metadataOffset === undefined) return result.metadata === undefined
  const expected = request.roots.slice(request.metadataOffset).filter(path => result.trustedRoots.includes(path)).slice(0, 8)
  return !!result.metadata && result.metadata.length === expected.length && result.metadata.every((row, index) => row.path === expected[index])
}

/** Reuse the engine process, never a trust or metadata result. */
export function createWorkspaceListingRunner(launch: Launch, limits: { idleMs?: number; requestMs?: number } = {}) {
  let task: Promise<void> | undefined
  let send: ((input: string) => void) | undefined
  let closeInput: (() => void) | undefined
  let control: AbortController | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let exitUnconfirmed = false
  let admitted = 0
  const pending = new Map<string, Pending>()

  const clearIdle = () => { if (idle) clearTimeout(idle); idle = undefined }
  const failPending = () => {
    for (const job of pending.values()) {
      clearTimeout(job.timer)
      job.reject(trustReadError())
    }
    pending.clear()
  }
  const stop = () => {
    clearIdle()
    send = undefined
    control?.abort()
    failPending()
  }
  const retireIdle = () => {
    if (!closeInput) return
    send = undefined
    closeInput()
    // EOF normally exits immediately; do not wait indefinitely on a hung worker.
    idle = setTimeout(stop, 1_000)
    idle.unref?.()
  }
  const start = () => {
    control = new AbortController()
    task = runNdjsonWorker({
      ...launch, env: { ...launch.env, CAT_CODE_WORKER_TIMING: '0' },
      signal: control.signal, forceKillOnAbort: true,
      timeoutMs: 30 * 60_000, escalateKillAfterMs: 1_000, maxRecordBytes: MAX_WORKSPACE_LISTING_BYTES,
      onOversizeRecord: stop,
      connectInput: (writer, close) => {
        send = writer
        closeInput = close
        return () => { send = undefined; closeInput = undefined }
      },
      onRecord: line => {
        let reply: Reply | null = null
        try { reply = parseWorkspaceListingReply(JSON.parse(line.toString('utf8'))) } catch { /* Invalid record. */ }
        const job = reply && pending.get(reply.id)
        if (!reply || !job || job.received || !matchesRequest(reply.result, job.request)) {
          stop()
          return 'stop'
        }
        const value = reply
        job.received = true
        // Let the framer reject malformed/duplicate records in this batch first.
        queueMicrotask(() => {
          if (!pending.delete(value.id)) return
          clearTimeout(job.timer)
          job.resolve(value)
          if (!pending.size) {
            idle = setTimeout(retireIdle, limits.idleMs ?? 60_000)
            idle.unref?.()
          }
        })
        return 'continue'
      },
    }).then(outcome => { exitUnconfirmed = outcome.termination === 'unconfirmed' }, () => {}).finally(() => {
      clearIdle()
      send = undefined
      task = undefined
      control = undefined
      failPending()
    })
  }

  return {
    async inspect(raw: WorkspaceListingRequest, onTiming?: (timing: WorkerTiming) => void): Promise<WorkspaceListingResult> {
      const request = parseWorkspaceListingRequest(raw)
      if (!request || disposed || admitted >= 16) throw trustReadError()
      const snapshot = { ...request, roots: [...request.roots] }
      const id = randomUUID()
      const line = JSON.stringify({ id, request: snapshot })
      if (Buffer.byteLength(line) > MAX_WORKSPACE_LISTING_BYTES) throw trustReadError()
      admitted++
      try {
        if (!send && task) await task
        if (disposed || exitUnconfirmed) throw trustReadError()
        clearIdle()
        if (!task) start()
        const writer = send
        if (!writer) throw trustReadError()
        const reply = await new Promise<Reply>((resolve, reject) => {
          const timer = setTimeout(stop, limits.requestMs ?? 15_000)
          pending.set(id, { request: snapshot, timer, resolve, reject })
          writer(line + '\n')
        })
        if (disposed) throw trustReadError()
        for (const timing of reply.timings) { try { onTiming?.(timing) } catch { /* Observation only. */ } }
        return reply.result
      } finally { admitted-- }
    },
    dispose(): Promise<void> {
      if (disposed) return task ?? Promise.resolve()
      disposed = true
      if (pending.size) stop()
      else if (send) { clearIdle(); retireIdle() }
      return task ?? Promise.resolve()
    },
  }
}
