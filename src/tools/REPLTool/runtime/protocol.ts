export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface RuntimeLimits {
  memoryBytes: number
  stackBytes: number
  wallTimeMs: number
  sourceBytes: number
  /** Frame size. An explicit override also caps individual guest messages. */
  messageBytes: number
  /** Combined per-cell selection and log budget, before model preview. */
  outputBytes: number
  /** In-flight dispatch window. An explicit override refuses excess requests immediately. */
  pendingRequests: number
  totalRequests: number
}
export const DEFAULT_LIMITS: RuntimeLimits = {
  memoryBytes: 128 * 1024 * 1024, stackBytes: 512 * 1024,
  wallTimeMs: 10 * 60_000, sourceBytes: 128 * 1024, messageBytes: 256 * 1024,
  outputBytes: 2.25 * 1024 * 1024, pendingRequests: 16, totalRequests: 256,
}
// Logical payloads may span frames. Keep the per-frame transport cap independent.
export const CHILD_INPUT_BYTES = 2 * 1024 * 1024
export const MAX_SHELL_RANGE_BYTES = 320 * 1024
export const HELPER_TEXT_BYTES = 8 * 1024 * 1024
export const MAX_SHELL_FULL_TEXT_BYTES = 64 * 1024 * 1024
// Retaining both a shell promise and its string can charge nearly twice the
// string storage at QuickJS's notebook boundary. Leave room for other values.
export const MAX_SHELL_FULL_TEXT_STORAGE_BYTES = 60 * 1024 * 1024
export const SHELL_TEXT_PREVIEW = 'Shell reader returned a preview. Use readRange() to inspect the saved output.'
export const SHELL_RANGE_BUDGET_BYTES = 256 * 1024 * 1024

/** Rereading approved output does not dispatch a tool. Bound bytes and tiny reads. */
export function shellRangeCharge(kind: string, payload: JsonValue): number {
  if (kind !== 'shell' || !payload || typeof payload !== 'object' || Array.isArray(payload) || payload.op !== 'readRange') return 0
  const bytes = payload.maxBytes
  const maximum = payload.full === true ? MAX_SHELL_FULL_TEXT_BYTES : MAX_SHELL_RANGE_BYTES
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0
    ? Math.max(64 * 1024, Math.min(maximum, bytes)) : maximum
}

export function helperTransferLimit(limits: RuntimeLimits): number {
  return Math.min(HELPER_TEXT_BYTES + limits.messageBytes, Math.floor(limits.memoryBytes / 8))
}

// Attach the verified reader to the engine-owned object identity, not to JSON.
// The ordinary metadata is the fallback when full text cannot fit.
export type ShellTextReader = Readonly<{
  key: 'fullText' | 'text'
  bytes: number
  read: (signal: AbortSignal) => Promise<string>
}>
export const shellTextReaders = new WeakMap<object, ShellTextReader>()

/** Upper bound for the guest string itself. One non-Latin-1 code unit makes
 * the entire QuickJS string wide, even when most input is ASCII. */
export function shellTextStorageBytes(text: string): number {
  return /[^\u0000-\u00ff]/.test(text) ? text.length * 2 : text.length
}

export function shellTextFitsHeap(storageBytes: number, memoryBytes: number, usedBytes = 0): boolean {
  const reserve = Math.min(4 * 1024 * 1024, Math.floor(memoryBytes / 8))
  return storageBytes <= MAX_SHELL_FULL_TEXT_STORAGE_BYTES && 2 * storageBytes + usedBytes + reserve <= memoryBytes
}

/** Keep a surrogate pair together even at a frame boundary. */
export function* textFrames(text: string, maxBytes: number): Generator<string> {
  const size = Math.floor(maxBytes / 3)
  if (size < 64) throw new RuntimeRequestError('The bridge frame is too small to deliver this text.')
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + size, text.length)
    if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--
    yield text.slice(start, end)
    start = end
  }
}
export interface RuntimeRequest { cellId: string; kind: 'tool' | 'discover' | 'shell' | 'file' | 'edit' | 'write'; payload: JsonValue; line?: number; sourceCellId?: string }
export interface RuntimeOutput { cellId: string; kind: 'console' | 'selected'; value: JsonValue; line?: number; sourceCellId?: string }
export interface RuntimeOutcome {
  cellId: string
  status: 'ok' | 'error' | 'cancelled' | 'limit' | 'disposed'
  error?: string
  /** A managed wait was retired without discarding its concurrent siblings. */
  retained?: true
}
export type RuntimeNamedTool = { name: string; mcp: boolean; principal?: string }
export type RuntimeNamedToolUpdate = { add: readonly RuntimeNamedTool[]; remove: readonly string[] }
export interface RuntimeCell {
  cellId: string
  source: string
  hasBash?: boolean
  hasRead?: boolean
  hasEdit?: boolean
  hasWrite?: boolean
  /** principal is engine-private and must never be included in a worker frame. */
  namedTools?: readonly RuntimeNamedTool[]
  signal: AbortSignal
  /** Private bridge metadata applied before a discovery response resolves. */
  dispatch: (request: RuntimeRequest, signal: AbortSignal, publishNamedTools: (update: RuntimeNamedToolUpdate) => void) => Promise<JsonValue>
  onOutput?: (output: RuntimeOutput) => void
  /** The body returned a scalar while independent, owned I/O is still pending. */
  onDraining?: () => void
  onHumanWaitChange?: (waiting: boolean) => void
  /** Revoke queued work as soon as an uncaught guest failure is observed. */
  onFailure?: () => void
  onRefusal?: (count: number, reason: string) => void
  onOmission?: (reason: string) => void
}
// Host scheduling owns background receipts and worker/session identity. A runtime
// admits one JS turn at a time, requires unique IDs, and drains unawaited host calls.
// Callers must honor dispatch AbortSignal; termination cannot undo host effects.
// Unresolved guest continuations fence/dispose the runtime, discarding all retained
// state. Drained cells preserve state. Dynamic compilation is unsupported.
// Async iteration and generator methods track their step and close promises.
// wallTimeMs defaults to 10 minutes; background owners may select up to 2 hours.
export interface RuntimeOptions { limits?: Partial<RuntimeLimits> }
export interface PersistentRuntime {
  /** Optional concurrent admission. Release the turn if the caller decides against running. */
  reserve(cellId: string, source: string, signal: AbortSignal): Promise<(() => void) | undefined>
  run(cell: RuntimeCell): Promise<RuntimeOutcome>
  setHumanWait(cellId: string, waiting: boolean): void
  dispose(): void
}

export function isValidRuntimeCellId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

/** Only authored messages and effective tool results may cross to the guest. */
export class RuntimeRequestError extends Error {}

export function boundRuntimeError(message: string): string {
  const limit = 2048
  if (message.length <= limit) return message
  const marker = '\n[Error text omitted]\n'
  return message.slice(0, 256) + marker + message.slice(-(limit - 256 - marker.length))
}

// Validate descriptors before serialization: do not invoke getters or toJSON in host data.
export function encode(value: unknown, cap: number): string {
  const seen = new Set<object>()
  let budget = cap
  function visit(v: unknown, depth: number): void {
    if (--budget < 0 || depth > 64) throw new Error('JSON data limit')
    if (v === null || typeof v === 'boolean') return
    if (typeof v === 'number' && Number.isFinite(v)) return
    if (typeof v === 'string') { budget -= v.length; return }
    if (typeof v !== 'object' || !v) throw new Error('Non-JSON data')
    if (seen.has(v)) throw new Error('Cyclic data')
    const proto = Object.getPrototypeOf(v)
    if (proto !== Object.prototype && proto !== null && !Array.isArray(v)) throw new Error('Non-plain data')
    seen.add(v)
    for (const key of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && key === 'length') continue
      if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Unsafe JSON key')
      const d = Object.getOwnPropertyDescriptor(v, key)!
      if (!('value' in d) || !d.enumerable) throw new Error('Non-data property')
      budget -= key.length
      visit(d.value, depth + 1)
    }
    seen.delete(v)
  }
  visit(value, 0)
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > cap) throw new Error('JSON byte limit')
  return text
}
