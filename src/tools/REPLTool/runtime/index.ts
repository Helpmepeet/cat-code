import { activeDeadline } from './activeDeadline'
import {
  CHILD_INPUT_BYTES, DEFAULT_LIMITS, HELPER_TEXT_BYTES, MAX_SHELL_FULL_TEXT_BYTES, SHELL_RANGE_BUDGET_BYTES,
  SHELL_TEXT_PREVIEW, shellRangeCharge, shellTextFitsHeap, shellTextReaders, shellTextStorageBytes,
  helperTransferLimit, textFrames, RuntimeRequestError, boundRuntimeError, encode, isValidRuntimeCellId,
  type PersistentRuntime, type RuntimeCell, type RuntimeLimits, type RuntimeNamedTool,
  type RuntimeNamedToolUpdate, type RuntimeOptions, type RuntimeOutcome,
} from './protocol'
export type * from './protocol'

function transferableText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

// QuickJS newString stops at NUL. Bound escaping one frame at a time rather
// than stringify the complete capture before deciding whether it can fit.
function encodeShellString(text: string, frameBytes: number, limit: number): string | undefined {
  const chunks = ['"']
  let bytes = 2
  for (const part of textFrames(text, frameBytes)) {
    const escaped = JSON.stringify(part).slice(1, -1)
    bytes += Buffer.byteLength(escaped)
    if (bytes > limit) return undefined
    chunks.push(escaped)
  }
  chunks.push('"')
  return chunks.join('')
}

// Only called after encode has checked the entire record and its JSON byte
// limit. Keep an own slot so no inherited setter can handle the guest copy.
function splitTextField(value: unknown, maxBytes: number) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const key = Object.hasOwn(value, 'fullText') ? 'fullText' : 'text'
  const text = Object.getOwnPropertyDescriptor(value, key)?.value
  if (!transferableText(text) || text.length <= maxBytes) return
  const envelope = JSON.stringify({ ...value, [key]: '' })
  if (Buffer.byteLength(envelope) <= maxBytes) return { key, text, envelope } as const
}

/** One instance per session/worker. Runs serialize unless the host first
 * reserves a turn at a managed wait. No job may migrate between owners.
 * A cancelled managed wait can be retired with its siblings intact.
 * Unresponsive or unowned work always resets the shared interpreter.
 */
export function createRuntime(options: RuntimeOptions = {}): PersistentRuntime {
  const limits: RuntimeLimits = { ...DEFAULT_LIMITS, ...options.limits }
  for (const [key, value] of Object.entries(limits)) {
    const ceiling = key === 'wallTimeMs' ? 2 * 60 * 60_000 : DEFAULT_LIMITS[key as keyof RuntimeLimits] * 8
    if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling) throw new Error(`Invalid runtime limit: ${key}`)
  }
  // Explicit embedder message limits still constrain whole logical payloads.
  const requestBytes = options.limits?.messageBytes ?? CHILD_INPUT_BYTES + limits.messageBytes
  const selectionBytes = Math.min(limits.outputBytes, options.limits?.messageBytes ?? Infinity)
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
  type Owner = {
    cell: RuntimeCell
    launched: boolean
    cancelled: boolean
    finish: (outcome: RuntimeOutcome) => void
    controller: AbortController
    calls: number
    pending: number
    output: number
    rangeBytes: number
    partial?: { type: string; kind: string; id?: number; implicit?: boolean; bytes: number; parts: string[] }
    selected: boolean
    waitRevision: number
    waiting: boolean
    requestedWait: boolean
    failed: boolean
    namedEntries: Set<string>
    discoveryBytes: number
    deadline: ReturnType<typeof activeDeadline>
  }
  const owners = new Map<string, Owner>()
  // QuickJS assembles a complete string in its Worker. Do not leave multiple
  // large captures allocated or queued while a parked Script waits to resume.
  type ShellTransfer = { owner: Owner; id: number; posted: boolean }
  let fullShellTransfer: ShellTransfer | undefined
  const live = (owner: Owner) => owners.get(owner.cell.cellId) === owner && !dead
  let reservation: {
    cellId: string
    source: string
    granted: boolean
    resolve: (release?: () => void) => void
    cleanup: () => void
  } | undefined
  function abandon() {
    if (!reservation) return
    const previous = reservation
    reservation = undefined
    previous.cleanup()
    previous.resolve()
    if (!dead) worker.postMessage({ type: 'abandon', cellId: previous.cellId })
  }
  let readyResolve: () => void
  let readyReject: (e: Error) => void
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  void ready.catch(() => {})
  const startup = setTimeout(() => stop('limit', 'Runtime startup timed out'), Math.min(10_000, limits.wallTimeMs))
  function stop(status: 'limit' | 'cancelled' | 'disposed', error?: string, cause?: string) {
    if (dead) return
    dead = true
    clearTimeout(startup)
    worker.terminate()
    readyReject(new Error(error ?? 'Runtime disposed'))
    for (const [cellId, owner] of owners) {
      owner.controller.abort()
      owner.finish({ cellId, status: cause && cause !== cellId ? 'disposed' : status,
        error: cause && cause !== cellId ? 'A concurrent Script stopped the shared interpreter.' : error })
    }
    owners.clear()
    abandon()
  }
  worker.onerror = event => { event.preventDefault(); stop('disposed', 'Isolated runtime failed to load or execute') }
  worker.onmessage = async ({ data }) => {
    if (dead) return
    if (data.type === 'ready') { clearTimeout(startup); readyResolve(); return }
    if (data.type === 'fatal') { stop('limit', String(data.error).slice(0, 2048)); return }
    if (data.type === 'cancel-reset') {
      stop('cancelled', 'Script cancelled outside a managed wait.', data.cellId)
      return
    }
    if (data.type === 'reserved') {
      const slot = reservation
      if (slot && data.cellId === slot.cellId) {
        slot.granted = true
        slot.resolve(() => { if (slot === reservation) abandon() })
      }
      return
    }
    const owner = owners.get(data.cellId)
    if (!owner || data.cellId !== owner.cell.cellId) { stop('disposed', 'Stale runtime message'); return }
    if (owner.cancelled) {
      // Already posted frames may have been queued when the host cancelled
      // this cell. No further requests or selections can leave this owner.
      if (data.type === 'done') {
        if (fullShellTransfer?.owner === owner && fullShellTransfer.posted) fullShellTransfer = undefined
        owners.delete(data.cellId)
        owner.finish({ cellId: data.cellId, status: 'cancelled', retained: true,
          error: data.status === 'cancelled' ? boundRuntimeError(data.error) : 'Script cancelled.' })
      }
      return
    }
    try {
      const partial = owner.partial
      if (partial && (data.type !== partial.type || data.kind !== partial.kind ||
          data.id !== partial.id || data.implicit !== partial.implicit)) throw new Error('Interrupted bridge payload')
      if (data.type === 'shell-text-consumed') {
        if (fullShellTransfer?.owner !== owner || fullShellTransfer.id !== data.id || !fullShellTransfer.posted) {
          throw new Error('Unexpected complete shell text acknowledgment')
        }
        fullShellTransfer = undefined
      } else if (data.type === 'human-wait') {
        if (owner.requestedWait && data.revision === owner.waitRevision && !owner.waiting) {
          if (!owner.deadline.pause()) return
          owner.waiting = true
          owner.cell.onHumanWaitChange?.(true)
        }
      } else if (data.type === 'draining') {
        if (owner.pending && !owner.failed && !owner.requestedWait) owner.cell.onDraining?.()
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
        owners.delete(data.cellId)
      } else if (data.type === 'output' || data.type === 'request') {
        if (typeof data.text !== 'string') throw new Error('Invalid bridge frame')
        const frameBytes = Buffer.byteLength(data.text)
        if (frameBytes > limits.messageBytes) throw new Error('Message byte limit')
        const implicit = data.type === 'output' && data.kind === 'selected' && data.implicit === true
        if (implicit && (owner.selected || owner.failed || owner.pending)) throw new Error('Invalid implicit output')
        const cap = data.type === 'output' ? selectionBytes : data.kind === 'discover' ? limits.messageBytes : requestBytes
        const bytes = (partial?.bytes ?? 0) + frameBytes
        if (bytes > cap) throw new Error('Bridge payload byte limit')
        if (data.more) {
          if (frameBytes < 63) throw new Error('Invalid bridge frame')
          const parts = partial?.parts ?? []
          parts.push(data.text)
          owner.partial = { type: data.type, kind: data.kind, id: data.id, implicit: data.implicit, bytes, parts }
          return
        }
        owner.partial = undefined
        const payload = JSON.parse(partial ? partial.parts.join('') + data.text : data.text)
        encode(payload, cap)
        const line = Number.isSafeInteger(data.line) && data.line > 0 ? data.line : undefined
        const sourceCellId = typeof data.sourceCellId === 'string' && usedCells.has(data.sourceCellId) ? data.sourceCellId : undefined
        if (data.type === 'output') {
          if (data.kind === 'selected') owner.selected = true
          owner.output += Math.max(64, bytes)
          if (owner.output > limits.outputBytes) throw new Error('Output byte limit')
          owner.cell.onOutput?.({ cellId: owner.cell.cellId, kind: data.kind, value: payload, line, sourceCellId })
        } else {
          if (owner.failed) throw new Error('Request after cell failure')
          const charge = shellRangeCharge(data.kind, payload)
          if (charge) {
            if (owner.rangeBytes + charge > SHELL_RANGE_BUDGET_BYTES) throw new Error('Saved shell range budget exceeded')
            owner.rangeBytes += charge
          } else if (++owner.calls > limits.totalRequests) throw new Error('Request limit')
          if (++owner.pending > limits.pendingRequests) throw new Error('Pending request limit')
          let response: { fileText?: true; textField?: 'fullText' | 'text'; text?: string;
            shellTextBytes?: number; shellTextJson?: true; largeShellText?: true; error?: string; names?: string } | undefined
          let transfer: ShellTransfer | undefined
          try {
            let update: RuntimeNamedToolUpdate | undefined
            const value = await owner.cell.dispatch(
              { cellId: owner.cell.cellId, kind: data.kind, payload, line, sourceCellId },
              owner.controller.signal,
              names => { if (data.kind === 'discover') update = names },
            )
            if (!live(owner) || owner.controller.signal.aborted) return
            const helper = data.kind === 'file' || data.kind === 'shell'
            const cap = helper ? helperTransferLimit(limits) : limits.messageBytes
            const record = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
            const reader = data.kind === 'shell' && record ? shellTextReaders.get(record) : undefined
            const fileText = data.kind === 'file' && transferableText(value)
            let text: string
            let field: ReturnType<typeof splitTextField>
            let shellTextBytes: number | undefined
            let shellTextJson = false
            if (reader && record) {
              const eager = reader.key === 'fullText'
              const fallback = eager ? encode(record, cap) : 'null'
              const large = reader.bytes > HELPER_TEXT_BYTES
              // Fill an own slot; never invoke setters on a guest prototype.
              const rawRecord = { ...record, [reader.key]: null }
              const metadata = encode(rawRecord, cap)
              const metadataBytes = Buffer.byteLength(metadata)
              const rawLimit = Math.min(MAX_SHELL_FULL_TEXT_BYTES, Math.floor(limits.memoryBytes / 2))
              const logicalLimit = options.limits?.messageBytes ?? Infinity
              text = fallback
              let complete = false
              if (metadataBytes <= limits.messageBytes && reader.bytes <= rawLimit &&
                  metadataBytes + reader.bytes <= logicalLimit && (!large || !fullShellTransfer)) {
                if (large) fullShellTransfer = transfer = { owner, id: data.id, posted: false }
                const full = await reader.read(owner.controller.signal)
                if (!live(owner) || owner.controller.signal.aborted) return
                const storageBytes = shellTextStorageBytes(full)
                if (Buffer.byteLength(full) !== reader.bytes) throw new RuntimeRequestError('The complete saved shell text is unavailable.')
                if (shellTextFitsHeap(storageBytes, limits.memoryBytes)) {
                  const encoded = !transferableText(full)
                  // Escaping can turn a small capture into an extended transfer.
                  // If a different read owns the slot, stop at the inline limit.
                  const available = fullShellTransfer && !transfer ? HELPER_TEXT_BYTES : rawLimit
                  const payload = encoded
                    ? encodeShellString(full, limits.messageBytes, Math.min(available, logicalLimit - metadataBytes + 4))
                    : full
                  if (payload) {
                    if (encoded && !transfer && Buffer.byteLength(payload) > HELPER_TEXT_BYTES) {
                      fullShellTransfer = transfer = { owner, id: data.id, posted: false }
                    }
                    field = { key: reader.key, text: payload, envelope: metadata }
                    text = payload
                    shellTextBytes = encoded ? Math.max(storageBytes, shellTextStorageBytes(payload)) : storageBytes
                    shellTextJson = encoded
                    complete = true
                  } else if (payload === '') {
                    text = encode({ ...rawRecord, ...(eager ? { whole: true } : {}), [reader.key]: '' }, cap)
                    complete = true
                  }
                }
              }
              if (!complete) owner.cell.onOmission?.(SHELL_TEXT_PREVIEW)
            } else {
              // Preserve the existing JSON charge and exact file text path.
              const encoded = encode(value, cap)
              field = helper && !fileText ? splitTextField(value, limits.messageBytes) : undefined
              text = fileText ? value : field?.text ?? encoded
            }
            response = field ? { text: field.envelope, textField: field.key,
              ...(shellTextBytes === undefined ? {} : { shellTextBytes }), ...(shellTextJson ? { shellTextJson: true } : {}),
              ...(transfer ? { largeShellText: true } : {}) }
              : fileText ? { text, fileText: true } : { text }
            if (field || (helper && Buffer.byteLength(text) > limits.messageBytes)) {
              let sent = 0
              for (const part of textFrames(text, limits.messageBytes)) {
                if (!live(owner) || owner.controller.signal.aborted) return
                sent += part.length
                // A split record ends with its metadata. Other replies send
                // their last fragment in the terminal frame as usual.
                if (!field && sent === text.length) response.text = part
                else worker.postMessage({ type: 'response-part', cellId: data.cellId, id: data.id, text: part })
              }
            }
            if (update) {
              // Revocations must fit even when the public schema uses the
              // whole response budget. Send their own bounded frames first.
              let removals: string[] = []
              let removalBytes = 2
              const flushRemovals = () => {
                if (!removals.length) return
                worker.postMessage({ type: 'named-removals', cellId: data.cellId, id: data.id, names: '[' + removals.join(',') + ']' })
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
          } finally {
            if (transfer && (!response?.largeShellText || !live(owner) || owner.controller.signal.aborted) &&
                fullShellTransfer === transfer) fullShellTransfer = undefined
          }
          owner.pending--
          if (response && live(owner) && !owner.controller.signal.aborted) {
            worker.postMessage({ type: 'response', cellId: data.cellId, id: data.id, ...response })
            if (transfer && response.largeShellText) transfer.posted = true
          }
        }
      } else throw new Error('Unknown runtime message')
    } catch (e) { stop('limit', String(e).slice(0, 2048)) }
  }
  // Explicit pendingRequests is a hard admission ceiling for embedders. In
  // normal cells bound the in-flight window and queue small bursts behind it.
  const queueBytes = options.limits?.pendingRequests === undefined ? Math.floor(limits.memoryBytes / 16) : 0
  worker.postMessage({ type: 'init', limits, queueBytes, requestBytes, selectionBytes })
  return {
    async reserve(cellId, source, signal) {
      if (dead || signal.aborted || reservation || owners.size >= 8 ||
          !isValidRuntimeCellId(cellId) || usedCells.has(cellId) || Buffer.byteLength(source) > limits.sourceBytes) return
      if (!owners.size) return () => {}
      return new Promise<(() => void) | undefined>(resolve => {
        const cancelled = () => { if (slot === reservation) abandon() }
        const slot = {
          cellId, source, granted: false, resolve,
          cleanup: () => signal.removeEventListener('abort', cancelled),
        }
        reservation = slot
        signal.addEventListener('abort', cancelled, { once: true })
        void ready.then(() => {
          if (slot === reservation) worker.postMessage({ type: 'reserve', cellId, source })
        }).catch(cancelled)
      })
    },
    async run(cell) {
      if (dead) return { cellId: cell.cellId, status: 'disposed' }
      if ((owners.size || reservation) && (!reservation?.granted || reservation.cellId !== cell.cellId ||
          reservation.source !== cell.source)) return { cellId: cell.cellId, status: 'error', error: 'Runtime is busy' }
      if (usedCells.has(cell.cellId)) return { cellId: cell.cellId, status: 'error', error: 'Cell ID already used' }
      if (!isValidRuntimeCellId(cell.cellId) || Buffer.byteLength(cell.source) > limits.sourceBytes) return { cellId: cell.cellId, status: 'limit', error: 'Invalid cell ID or source byte limit' }
      if (cell.signal.aborted) return { cellId: cell.cellId, status: 'cancelled' }
      if (usedCells.size >= 10_000) { stop('limit', 'Runtime cell count limit'); return { cellId: cell.cellId, status: 'limit', error: 'Runtime cell count limit' } }
      reservation?.cleanup()
      reservation = undefined
      usedCells.add(cell.cellId)
      return new Promise<RuntimeOutcome>(resolve => {
        const deadline = activeDeadline(limits.wallTimeMs, () => stop('limit', 'Cell wall time limit', cell.cellId))
        let reset: ReturnType<typeof setTimeout> | undefined
        const abort = () => {
          if (dead || !live(owner)) return
          const discard = () => stop('cancelled', 'Cell cancelled', cell.cellId)
          if (owners.size === 1) { discard(); return }
          owner.cancelled = true
          owner.controller.abort()
          if (!owner.launched) {
            worker.postMessage({ type: 'abandon', cellId: cell.cellId })
            owners.delete(cell.cellId)
            owner.finish({ cellId: cell.cellId, status: 'cancelled', retained: true })
            return
          }
          // An unresponsive worker cannot confirm a safe independent stop.
          // Bound the handshake even when guest JS never yields to messages.
          reset = setTimeout(discard, 250)
          worker.postMessage({ type: 'cancel', cellId: cell.cellId })
        }
        const owner: Owner = {
          launched: false, cancelled: false,
          cell, controller: new AbortController(), calls: 0, pending: 0, output: 0, rangeBytes: 0, selected: false,
          waitRevision: 0, waiting: false, requestedWait: false, failed: false, deadline,
          namedEntries: new Set<string>(), discoveryBytes: limits.messageBytes,
          finish(outcome: RuntimeOutcome) {
            clearTimeout(reset)
            deadline.dispose()
            cell.signal.removeEventListener('abort', abort)
            resolve(outcome)
          },
        }
        owners.set(cell.cellId, owner)
        deadline.resume()
        cell.signal.addEventListener('abort', abort, { once: true })
        void ready.then(() => {
          if (!live(owner)) return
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
          if (!live(owner)) return
          owner.launched = true
          worker.postMessage({
            type: 'run', cellId: cell.cellId, source: cell.source,
            names: '[' + names.join(',') + ']',
            hasBash: cell.hasBash === true, hasRead: cell.hasRead === true, hasEdit: cell.hasEdit === true, hasWrite: cell.hasWrite === true,
          })
        }).catch(() => stop('disposed', 'Runtime unavailable'))
      })
    },
    setHumanWait(cellId, waiting) {
      const owner = owners.get(cellId)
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
