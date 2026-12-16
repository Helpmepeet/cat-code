import { access, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { runNdjsonWorker, type WorkerRssMonitor } from './ndjsonWorker.js'
import { MAX_DOCUMENT_INPUT_BYTES, MAX_DOCUMENT_OUTPUT_BYTES, parsePreviewDocumentTableResult, type PreviewDocumentTableResult } from '../shared/previewDocument.js'

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
async function executable(command: string): Promise<string> {
  if (isAbsolute(command)) return realpath(command)
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    if (!folder) continue
    const path = join(folder, command)
    try { await access(path, constants.X_OK); return await realpath(path) } catch { /* Try the next installed runtime. */ }
  }
  throw new Error('Document runtime unavailable')
}
type Pending = { resolve: (value: PreviewDocumentTableResult) => void; timer: ReturnType<typeof setTimeout>; received?: boolean }
type WarmWorker = {
  control: AbortController
  send?: (line: string) => void
  rss?: WorkerRssMonitor
  idle?: ReturnType<typeof setTimeout>
  pending?: Pending
  done: Promise<void>
  invalid?: boolean
  expired?: boolean
}

function clearIdle(worker: WarmWorker): void {
  clearTimeout(worker.idle)
  worker.idle = undefined
}

function stop(worker: WarmWorker | null): void {
  if (!worker) return
  clearIdle(worker)
  worker.control.abort()
}

function settle(worker: WarmWorker, result: PreviewDocumentTableResult): void {
  const pending = worker.pending
  if (!pending) return
  worker.pending = undefined
  clearTimeout(pending.timer)
  pending.resolve(result)
}

export function createPreviewDocumentRunner(options: { command: string; args: string[]; cwd: string }, limits: { idleMs?: number; requestMs?: number } = {}) {
  let worker: WarmWorker | null = null
  let operation: AbortController | null = null
  let serial: Promise<unknown> = Promise.resolve()
  let generation = 0
  async function start(signal: AbortSignal): Promise<WarmWorker> {
    const command = await executable(options.command)
    signal.throwIfAborted()
    const wrapped = await SandboxManager.wrapWithSandbox(`exec ${[command, ...options.args].map(quote).join(' ')}`, '/bin/sh', {
      network: { allowedDomains: [], deniedDomains: [] },
      filesystem: { allowWrite: [], denyWrite: ['/'], denyRead: [] },
    }, signal)
    signal.throwIfAborted()
    const control = new AbortController()
    const next: WarmWorker = { control, done: Promise.resolve() }
    worker = next
    const finish = (reason: 'failed' | 'limit' | 'cancelled') => {
      clearIdle(next)
      settle(next, { ok: false, reason })
      if (worker === next) worker = null
    }
    next.done = runNdjsonWorker({
      command: '/bin/sh', args: ['-c', `exec ${wrapped}`], cwd: '/', inheritEnv: false,
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/var/empty', LANG: 'en_US.UTF-8', TMPDIR: '/tmp', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      signal: control.signal, forceKillOnAbort: true, maxRssBytes: 512 * 1024 * 1024,
      // Per-request timeouts below kill this warm worker; this is its outer lifetime cap.
      timeoutMs: 24 * 60 * 60 * 1000, escalateKillAfterMs: 250, maxRecordBytes: MAX_DOCUMENT_OUTPUT_BYTES,
      mutationKey: 'preview-document-parser',
      connectInput: send => { next.send = send; return () => { next.send = undefined } },
      connectRssMonitor: rss => { next.rss = rss },
      onRecord: line => {
        const pending = next.pending
        try {
          const parsed = parsePreviewDocumentTableResult(JSON.parse(line.toString('utf8')))
          if (!pending || pending.received || !parsed || !next.rss) next.invalid = true
          else {
            pending.received = true
            void next.rss.finish().then(healthy => {
              if (healthy && !next.invalid && !control.signal.aborted && next.pending === pending) settle(next, parsed)
            })
          }
        } catch { next.invalid = true }
        return next.invalid ? 'stop' : 'continue'
      },
      onOversizeRecord: () => { next.invalid = true },
    }).then(outcome => {
      finish(next.expired || outcome.memoryExceeded || outcome.timedOut ? 'limit' : outcome.aborted ? 'cancelled' : 'failed')
    }, () => finish(control.signal.aborted ? 'cancelled' : 'failed'))
    return next
  }
  return {
    abort(): Promise<void> {
      const current = worker
      const pending = serial
      generation++; operation?.abort(); stop(current)
      return Promise.all([current?.done, pending]).then(() => {})
    },
    read(input: { format: 'csv' | 'tsv' | 'xlsx'; bytes: Uint8Array; sheet?: string; sourceTruncated?: boolean }, signal?: AbortSignal): Promise<PreviewDocumentTableResult> {
      const ticket = ++generation
      // A newer request replaces a busy parser, while an idle one stays warm.
      if (operation) { operation.abort(); stop(worker) }
      const task = serial.catch(() => {}).then(async (): Promise<PreviewDocumentTableResult> => {
        if (ticket !== generation || signal?.aborted) return { ok: false, reason: 'cancelled' }
        if (input.bytes.byteLength > MAX_DOCUMENT_INPUT_BYTES) return { ok: false, reason: 'limit' }
        if (process.platform !== 'darwin' || SandboxManager.getConfig()) return { ok: false, reason: 'refused' }
        const own = new AbortController()
        operation = own
        const cancel = () => { own.abort(); stop(worker) }
        signal?.addEventListener('abort', cancel, { once: true })
        try {
          if (worker && (worker.invalid || worker.control.signal.aborted)) await worker.done
          own.signal.throwIfAborted()
          const current = worker ?? await start(own.signal)
          own.signal.throwIfAborted()
          clearIdle(current)
          const result = await new Promise<PreviewDocumentTableResult>(resolve => {
            if (!current.send || !current.rss) { resolve({ ok: false, reason: 'failed' }); return }
            const timer = setTimeout(() => { current.expired = true; stop(current) }, limits.requestMs ?? 15_000)
            current.pending = { resolve, timer }
            current.rss.start()
            current.send(`${JSON.stringify({ format: input.format, bytes: Buffer.from(input.bytes).toString('base64'), ...(input.sheet === undefined ? {} : { sheet: input.sheet }), sourceTruncated: input.sourceTruncated === true })}\n`)
          })
          own.signal.throwIfAborted()
          if (!result.ok) { stop(current); await current.done; own.signal.throwIfAborted() }
          else if (worker === current && !current.control.signal.aborted && !current.invalid) {
            current.idle = setTimeout(() => stop(current), limits.idleMs ?? 5_000)
            current.idle.unref()
          }
          return result
        } catch {
          const current = worker
          stop(current)
          await current?.done
          return { ok: false, reason: own.signal.aborted ? 'cancelled' : 'failed' }
        }
        finally { signal?.removeEventListener('abort', cancel); if (operation === own) operation = null }
      })
      serial = task
      return task
    },
  }
}
