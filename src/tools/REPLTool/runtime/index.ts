import { activeDeadline } from './activeDeadline'
import { DEFAULT_LIMITS, helperTransferLimit, textFrames, RuntimeRequestError, boundRuntimeError, encode, isValidRuntimeCellId, type PersistentRuntime, type RuntimeCell, type RuntimeLimits, type RuntimeNamedTool, type RuntimeNamedToolUpdate, type RuntimeOptions, type RuntimeOutcome } from './protocol'
export type * from './protocol'

/** One instance per session/worker. Runs serialize; independent instances may run concurrently.
 * Cancellation destroys the context, including retained values. Create a new instance to reset.
 */
export function createRuntime(options: RuntimeOptions = {}): PersistentRuntime {
  const limits: RuntimeLimits = { ...DEFAULT_LIMITS, ...options.limits }
  for (const [key, value] of Object.entries(limits)) {
    const ceiling = key === 'wallTimeMs' ? 2 * 60 * 60_000 : DEFAULT_LIMITS[key as keyof RuntimeLimits] * 8
    if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling) throw new Error(`Invalid runtime limit: ${key}`)
  }
  // Keep explicit embedder limits authoritative. An implicit selection
  // can carry an exact helper read to the normal hook and preview boundary.
  const implicitBytes = Math.min(
    options.limits?.messageBytes ?? Math.max(limits.messageBytes, helperTransferLimit(limits)),
    options.limits?.outputBytes ?? Infinity,
  )
  // The CLI and sidecar compile the Worker entry as worker.js beside the host
  // at the root of Bun's embedded filesystem.
  const worker = new Worker(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url).href)
  let dead = false
  const usedCells = new Set<string>()
  // Give retained MCP functions a stable binding without sending server
  // configuration or its digest to the guest. Revocation retires that binding.
  let mcpBindings = new Map<string, { principal: string; id: number }>()
  let nextBindingId = 0
  function encodeNamedTool({ name, mcp, principal }: RuntimeNamedTool) {
    const previous = mcpBindings.get(name)
    const binding = mcp && principal
      ? previous?.principal === principal ? previous : { principal, id: ++nextBindingId }
      : undefined
    return { row: JSON.stringify({ name, mcp, binding: binding?.id }), binding }
  }
  let active: {
    cell: RuntimeCell
    finish: (outcome: RuntimeOutcome) => void
    controller: AbortController
    calls: number
    pending: number
    output: number
    finalParts: string[]
    selected: boolean
    waitRevision: number
    waiting: boolean
    requestedWait: boolean
    failed: boolean
    namedEntries: Set<string>
    discoveryBytes: number
    deadline: ReturnType<typeof activeDeadline>
  } | undefined
  let readyResolve: () => void
  let readyReject: (e: Error) => void
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  void ready.catch(() => {})
  const startup = setTimeout(() => stop('limit', 'Runtime startup timed out'), Math.min(10_000, limits.wallTimeMs))
  function stop(status: RuntimeOutcome['status'], error?: string) {
    if (dead) return
    dead = true
    clearTimeout(startup)
    worker.terminate()
    readyReject(new Error(error ?? 'Runtime disposed'))
    active?.controller.abort()
    active?.finish({ cellId: active.cell.cellId, status, error })
    active = undefined
  }
  worker.onerror = event => { event.preventDefault(); stop('error', 'Isolated runtime failed to load or execute') }
  worker.onmessage = async ({ data }) => {
    if (dead) return
    if (data.type === 'ready') { clearTimeout(startup); readyResolve(); return }
    if (data.type === 'fatal') { stop('limit', String(data.error).slice(0, 2048)); return }
    const owner = active
    if (!owner || data.cellId !== owner.cell.cellId) { stop('error', 'Stale runtime message'); return }
    try {
      if (owner.finalParts.length && data.type !== 'selection-part' &&
          !(data.type === 'output' && data.implicit && data.kind === 'selected')) {
        throw new Error('Interrupted implicit output')
      }
      if (data.type === 'human-wait') {
        if (owner.requestedWait && data.revision === owner.waitRevision && !owner.waiting) {
          if (!owner.deadline.pause()) return
          owner.waiting = true
          owner.cell.onHumanWaitChange?.(true)
        }
      } else if (data.type === 'failure') {
        if (!owner.failed) {
          owner.failed = true
          owner.cell.onFailure?.()
        }
      } else if (data.type === 'omission') {
        owner.cell.onOmission?.(boundRuntimeError(data.reason))
      } else if (data.type === 'refusal') {
        owner.cell.onRefusal?.(data.count, boundRuntimeError(data.reason))
      } else if (data.type === 'done') {
        if (owner.pending) throw new Error('Runtime completed with pending requests')
        owner.controller.abort()
        const outcome = data.status === 'ok' && !owner.failed
          ? { status: 'ok' as const }
          : { status: 'error' as const, error: boundRuntimeError(data.error || 'Guest exception') }
        owner.finish({ cellId: owner.cell.cellId, ...outcome })
        active = undefined
      } else if (data.type === 'output' || data.type === 'request' || data.type === 'selection-part') {
        if (typeof data.text !== 'string' || Buffer.byteLength(data.text) > limits.messageBytes) throw new Error('Message byte limit')
        const implicit = data.type === 'selection-part' ||
          (data.type === 'output' && data.kind === 'selected' && data.implicit === true)
        if (implicit) {
          if (owner.selected || owner.failed || owner.pending) throw new Error('Invalid implicit output')
          const bytes = Buffer.byteLength(data.text)
          if (data.type === 'selection-part' && bytes < 63) throw new Error('Invalid selection frame')
          owner.output += owner.finalParts.length ? bytes : Math.max(64, bytes)
          if (owner.output > implicitBytes) throw new Error('Implicit output byte limit')
          if (data.type === 'selection-part') {
            owner.finalParts.push(data.text)
            return
          }
        }
        const payload = JSON.parse(owner.finalParts.length ? owner.finalParts.join('') + data.text : data.text)
        owner.finalParts.length = 0
        encode(payload, implicit ? implicitBytes : limits.messageBytes)
        const line = Number.isSafeInteger(data.line) && data.line > 0 ? data.line : undefined
        const sourceCellId = typeof data.sourceCellId === 'string' && usedCells.has(data.sourceCellId) ? data.sourceCellId : undefined
        if (data.type === 'output') {
          if (data.kind === 'selected') owner.selected = true
          if (!implicit) {
            owner.output += Math.max(64, Buffer.byteLength(data.text))
            if (owner.output > limits.outputBytes) throw new Error('Output byte limit')
          }
          owner.cell.onOutput?.({ cellId: owner.cell.cellId, kind: data.kind, value: payload, line, sourceCellId })
        } else {
          if (owner.failed) throw new Error('Request after cell failure')
          if (++owner.calls > limits.totalRequests || ++owner.pending > limits.pendingRequests) throw new Error('Request limit')
          let response: { text?: string; error?: string; names?: string }
          try {
            let update: RuntimeNamedToolUpdate | undefined
            const value = await owner.cell.dispatch(
              { cellId: owner.cell.cellId, kind: data.kind, payload, line, sourceCellId },
              owner.controller.signal,
              names => { if (data.kind === 'discover') update = names },
            )
            if (dead || active !== owner || owner.controller.signal.aborted) return
            const helper = data.kind === 'file' || data.kind === 'shell'
            const cap = helper ? helperTransferLimit(limits) : limits.messageBytes
            const text = encode(value, cap)
            // The transport is private to this worker. Frame large reads and
            // reassemble once, without compiling their contents as JS source.
            response = { text }
            if (helper && Buffer.byteLength(text) > limits.messageBytes) {
              let last: string | undefined
              for (const part of textFrames(text, limits.messageBytes)) {
                if (dead || active !== owner || owner.controller.signal.aborted) return
                if (last) worker.postMessage({ type: 'response-part', id: data.id, text: last })
                last = part
              }
              response.text = last
            }
            if (update) {
              // Revocations must fit even when the public schema uses the
              // whole response budget. Send their own bounded frames first.
              let removals: string[] = []
              let removalBytes = 2
              const flushRemovals = () => {
                if (!removals.length) return
                worker.postMessage({ type: 'named-removals', id: data.id, names: '[' + removals.join(',') + ']' })
                removals = []
                removalBytes = 2
              }
              for (const name of update.remove) {
                mcpBindings.delete(name)
                if (!owner.namedEntries.delete(name)) continue
                const row = JSON.stringify(name)
                const bytes = Buffer.byteLength(row) + 1
                if (removalBytes + bytes > limits.messageBytes) flushRemovals()
                removals.push(row)
                removalBytes += bytes
              }
              flushRemovals()
              const added: string[] = []
              let available = limits.messageBytes - Buffer.byteLength(text) - 2
              let omitted = false
              for (const entry of update.add) {
                if (owner.namedEntries.has(entry.name)) continue
                const { row, binding } = encodeNamedTool(entry)
                const bytes = Buffer.byteLength(row) + 1
                if (bytes > Math.min(available, owner.discoveryBytes)) { omitted = true; continue }
                owner.discoveryBytes -= bytes
                available -= bytes
                owner.namedEntries.add(entry.name)
                if (binding) mcpBindings.set(entry.name, binding)
                added.push(row)
              }
              if (omitted) owner.cell.onOmission?.('Some tool shortcuts exceed the discovery bridge limit. Use tools.call with their names.')
              if (added.length) response.names = '[' + added.join(',') + ']'
            }
          } catch (error) {
            response = { error: error instanceof RuntimeRequestError ? boundRuntimeError(error.message) : 'Host request failed' }
          }
          owner.pending--
          if (!dead && active === owner && !owner.controller.signal.aborted) worker.postMessage({ type: 'response', id: data.id, ...response })
        }
      } else throw new Error('Unknown runtime message')
    } catch (e) { stop('limit', String(e).slice(0, 2048)) }
  }
  // Explicit pendingRequests is a hard admission ceiling for embedders. In
  // normal cells bound the in-flight window and queue small bursts behind it.
  const queueBytes = options.limits?.pendingRequests === undefined ? Math.floor(limits.memoryBytes / 16) : 0
  worker.postMessage({ type: 'init', limits, queueBytes, implicitBytes })
  return {
    async run(cell) {
      if (dead) return { cellId: cell.cellId, status: 'disposed' }
      if (active) return { cellId: cell.cellId, status: 'error', error: 'Runtime is busy' }
      if (usedCells.has(cell.cellId)) return { cellId: cell.cellId, status: 'error', error: 'Cell ID already used' }
      if (!isValidRuntimeCellId(cell.cellId) || new TextEncoder().encode(cell.source).length > limits.sourceBytes) return { cellId: cell.cellId, status: 'limit', error: 'Invalid cell ID or source byte limit' }
      if (cell.signal.aborted) return { cellId: cell.cellId, status: 'cancelled' }
      if (usedCells.size >= 10_000) { stop('limit', 'Runtime cell count limit'); return { cellId: cell.cellId, status: 'limit', error: 'Runtime cell count limit' } }
      usedCells.add(cell.cellId)
      return new Promise<RuntimeOutcome>(resolve => {
        const deadline = activeDeadline(limits.wallTimeMs, () => stop('limit', 'Cell wall time limit'))
        const abort = () => stop('cancelled', 'Cell cancelled')
        const owner = {
          cell, controller: new AbortController(), calls: 0, pending: 0, output: 0, finalParts: [] as string[], selected: false,
          waitRevision: 0, waiting: false, requestedWait: false, failed: false, deadline,
          namedEntries: new Set<string>(), discoveryBytes: limits.messageBytes,
          finish(outcome: RuntimeOutcome) { deadline.dispose(); cell.signal.removeEventListener('abort', abort); resolve(outcome) },
        }
        active = owner
        deadline.resume()
        cell.signal.addEventListener('abort', abort, { once: true })
        void ready.then(() => {
          if (dead || active !== owner) return
          // Declarations only. The engine resolves every call again under the
          // live grants. Leave room to use discovery even with a huge MCP pool.
          const names: string[] = []
          let available = limits.messageBytes - 2
          const current = new Map<string, { principal: string; id: number }>()
          for (const entry of cell.namedTools ?? []) {
            const { name } = entry
            const { row, binding } = encodeNamedTool(entry)
            available -= Buffer.byteLength(row) + 1
            if (available < 0) {
              cell.onOmission?.('The granted tool list exceeds one bridge frame. Use searchTools to find additional tools.')
              break
            }
            if (binding) current.set(name, binding)
            owner.namedEntries.add(name)
            names.push(row)
          }
          mcpBindings = current
          if (!dead && active === owner) worker.postMessage({
            type: 'run', cellId: cell.cellId, source: cell.source,
            names: '[' + names.join(',') + ']',
            hasBash: cell.hasBash === true, hasRead: cell.hasRead === true, hasEdit: cell.hasEdit === true, hasWrite: cell.hasWrite === true,
          })
        }).catch(() => stop('error', 'Runtime unavailable'))
      })
    },
    setHumanWait(cellId, waiting) {
      const owner = active
      if (dead || !owner || owner.cell.cellId !== cellId || owner.requestedWait === waiting) return
      owner.requestedWait = waiting
      worker.postMessage({ type: 'set-human-wait', cellId, waiting, revision: ++owner.waitRevision })
      if (!waiting && owner.waiting) {
        owner.waiting = false
        owner.deadline.resume()
        owner.cell.onHumanWaitChange?.(false)
      }
    },
    dispose() { stop('disposed') },
  }
}
