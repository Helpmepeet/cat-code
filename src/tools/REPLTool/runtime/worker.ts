import { newQuickJSWASMModule, type QuickJSDeferredPromise, type QuickJSHandle } from 'quickjs-emscripten'
import variant from '@jitl/quickjs-singlefile-cjs-release-sync'
import {
  boundRuntimeError, CHILD_INPUT_BYTES, encode, MAX_SHELL_FULL_TEXT_BYTES, SHELL_RANGE_BUDGET_BYTES, SHELL_TEXT_PREVIEW,
  shellRangeCharge, shellTextFitsHeap, textFrames, type RuntimeLimits,
} from './protocol'
import { waitOwners } from './waitOwners'
import { failureLine, syntaxErrorLine } from './failureLine'
import { reservationReferences, transform } from './transform'
import { completionHelpers } from './completion'
import { asyncIteration } from './asyncIteration'
import { fileHelpers } from './fileHelpers'
import { shellHelpers } from './shellHelpers'
import { guestOutput } from './guestOutput'
import { namedToolHelpers } from './namedTools'
import { guestTimers, installGuestTimers } from './guestTimers'

const scope = globalThis as unknown as { postMessage(v: unknown): void; onmessage: (e: MessageEvent) => void }
const modulePromise = newQuickJSWASMModule(variant)
let runtime: ReturnType<Awaited<typeof modulePromise>['newRuntime']>
let ctx: ReturnType<typeof runtime.newContext>
let timers: ReturnType<typeof installGuestTimers>
let isManagedWait: QuickJSHandle
let saveGuest: QuickJSHandle
let conflicts: QuickJSHandle
let delivering: QuickJSHandle
let beginCell: QuickJSHandle
let mergeNamedTools: QuickJSHandle
let failTimerWrites: QuickJSHandle
let flushSelected: QuickJSHandle
let observeSelection: QuickJSHandle
let selectReturned: QuickJSHandle
let parseResponse: QuickJSHandle
let describeError: QuickJSHandle
let engineErrorStack: QuickJSHandle
let limits: RuntimeLimits
let nextRequest = 0
let requestBytes = 0
let selectionBytes = 0
type Submission = {
  type: 'request'; id: number; cellId: string; kind: string; text: string
  line?: number; sourceCellId?: string
}
let queueBytes = 0
let pumpScheduled = false
let pumpTimer: ReturnType<typeof setTimeout> | undefined
let heapExceeded = false

class WorkerCell {
  current: string | undefined
  source = ''
  hasBash = false
  hasRead = false
  hasEdit = false
  hasWrite = false
  manualOutput = false
  deadline = 0
  waitRevision: number | undefined
  waitStarted: number | undefined
  requests = 0
  rangeBytes = 0
  outputBytes = 0
  readonly pending = new Map<number, QuickJSDeferredPromise>()
  readonly queued: { message: Submission; promise: QuickJSDeferredPromise; bytes: number }[] = []
  queuedBytes = 0
  readonly responseParts = new Map<number, string[]>()
  running = false
  settled = false
  selectedFlushed = false
  returnedScalar = false
  failed = false
  diagnostic: string | undefined
  body: QuickJSHandle | undefined
  readonly refusals = new Map<string, number>()
  outputLimitReported = false
  readonly watched = new Set<QuickJSHandle>()
  ranTimer = false
}
let cell = new WorkerCell()

function unresolvedContinuations(): boolean {
  for (const handle of cell.watched) {
    const state = ctx.getPromiseState(handle)
    if (state.type === 'pending') continue
    if (state.type === 'fulfilled') state.value.dispose()
    else state.error.dispose()
    cell.watched.delete(handle); handle.dispose()
  }
  return cell.watched.size > 0
}
function guestHeapBytes(): number {
  const usage = runtime.computeMemoryUsage()
  try {
    const size = ctx.getProp(usage, 'memory_used_size')
    try { return ctx.getNumber(size) } finally { size.dispose() }
  } finally { usage.dispose() }
}
function heapOverLimit(): boolean {
  return heapExceeded ||= guestHeapBytes() > limits.memoryBytes
}
function send(v: unknown) { scope.postMessage(v) }

// Send all frames synchronously, including when draining a queued request.
// Only the final frame can trigger dispatch or an output hook on the host.
function sendPayload(message: Submission | {
  type: 'output'; cellId: string; kind: string; text: string; implicit: boolean
  line?: number; sourceCellId?: string
}, bytes: number) {
  if (bytes <= limits.messageBytes) return send(message)
  let last: string | undefined
  for (const part of textFrames(message.text, limits.messageBytes)) {
    if (last) send({ ...message, text: last, more: true })
    last = part
  }
  send({ ...message, text: last })
}
function closeAfterFailure() {
  if (cell.failed) return
  cell.failed = true
  timers.disposeCell()
  send({ type: 'failure', cellId: cell.current })
}
function failedAt(error: QuickJSHandle, message: string): string {
  const result = ctx.callFunction(engineErrorStack, ctx.undefined, error)
  if (result.error) {
    result.error.dispose()
    return ''
  }
  const stack = ctx.unwrapResult(result)
  const frames = [...ctx.getString(stack).matchAll(/at (.+) \(cell-([a-zA-Z0-9_-]+)\.js(?::(\d+))?\)/g)]
  stack.dispose()
  if (!frames.length) return ''
  const [, name, cellId, line] = frames[0]!
  // A function kept from another cell has its own source and line numbers.
  const earlier = cellId === cell.current ? '' : ' from an earlier Script'
  if (line) return earlier ? `\nIn a function${earlier}, line ${line}` : failureLine(cell.source, Number(line), message)
  // The engine omits the line for a function written on one line. The next
  // numbered frame only shows where the failing function was reached from.
  const caller = frames.find(frame => frame[3] && frame[2] === cell.current)
  const at = caller ? failureLine(cell.source, Number(caller[3]), message) : ''
  return at && `\nIn ${name!.startsWith('<') ? 'an unnamed function' : name}${earlier}, reached from:${at}`
}
function recordError(error: QuickJSHandle) {
  closeAfterFailure()
  const result = ctx.callFunction(describeError, ctx.undefined, error)
  if (result.error) {
    result.error.dispose()
  } else {
    const message = ctx.unwrapResult(result)
    const text = ctx.getString(message)
    message.dispose()
    cell.diagnostic = boundRuntimeError(text + failedAt(error, text))
  }
  error.dispose()
}
function countRefusal(reason: string) {
  // A suspended or fenced cell may never reach normal completion. Publish one
  // aggregate per reason when this batch of guest jobs yields to the worker.
  if (!cell.refusals.size) queueMicrotask(flushRefusals)
  cell.refusals.set(reason, (cell.refusals.get(reason) ?? 0) + 1)
}
function flushRefusals() {
  for (const [reason, count] of cell.refusals) send({ type: 'refusal', cellId: cell.current, reason, count })
  cell.refusals.clear()
}
// Run only after guest jobs have drained. A rejection can revoke the entire
// queue in the same turn that frees a slot.
function fillDispatchWindow(): void {
  while (cell.queued.length && (cell.failed || cell.pending.size < limits.pendingRequests)) {
    const { message, promise, bytes } = cell.queued.shift()!
    cell.queuedBytes -= bytes
    if (cell.failed) {
      const reason = 'Cell failed before this request was dispatched'
      countRefusal(reason)
      const error = ctx.newError(reason)
      promise.reject(error)
      error.dispose()
      promise.dispose()
    } else {
      cell.pending.set(message.id, promise)
      sendPayload(message, bytes)
    }
  }
}
function fatal(error: string) {
  timers?.disposeCell()
  flushRefusals()
  send({ type: 'fatal', error })
}
function refuse(reason: string, detail = reason): never {
  countRefusal(reason)
  throw new Error(detail)
}
function rejectOutput(detail: string): never {
  if (!cell.outputLimitReported) {
    send({ type: 'omission', cellId: cell.current, reason: detail })
    cell.outputLimitReported = true
  }
  throw new Error(detail)
}
function recordTimerError(error: QuickJSHandle) {
  ctx.unwrapResult(ctx.callFunction(failTimerWrites, ctx.undefined)).dispose()
  recordError(error)
  if (!cell.settled || unresolvedContinuations()) {
    throw new Error(cell.diagnostic ?? 'Timer callback failed before the cell settled')
  }
}
function runReadyTimer(): boolean {
  const timer = timers.runReady()
  if (!timer) return false
  if (timer.error) recordTimerError(timer.error)
  cell.ranTimer = true
  pump()
  return true
}
// Even a zero-delay interval gets at most one callback before another
// ready owner gets its turn. Run a newly restored owner's timer once first.
function yieldForEvents() {
  if (!cell.ranTimer && runReadyTimer()) return
  cell.ranTimer = false
  const previous = cell
  scheduleTurn()
  if (cell === previous) runReadyTimer()
}
function collectBody(): void {
  if (!cell.body) return
  const state = ctx.getPromiseState(cell.body)
  if (state.type === 'pending') return
  cell.body.dispose()
  cell.body = undefined
  if (state.type === 'rejected') recordError(state.error)
  else {
    const selected = ctx.callFunction(selectReturned, ctx.undefined, state.value)
    state.value.dispose()
    if (selected.error) recordError(selected.error)
    else {
      const scalar = ctx.unwrapResult(selected)
      cell.returnedScalar = ctx.eq(scalar, ctx.true)
      scalar.dispose()
    }
  }
  cell.settled = true
}
function pump(initial = false) {
  if (pumpScheduled && !initial) return
  pumpScheduled = true
  const step = () => {
    pumpScheduled = false
    try {
      if (!cell.running) { scheduleTurn(); return }
      if (cell.waitStarted !== undefined) return
      let executed = 0
      while (executed < 64) {
        // A timer's async callback can reject in any guest job. Fence at the
        // first observed rejection before the next job can issue a request.
        const step = timers.hasRunningCallbacks() ? 1 : 64 - executed
        const result = runtime.executePendingJobs(step)
        if (result.error) { result.error.dispose(); throw new Error('Guest microtask failed') }
        const timerError = timers.pollCallbackError()
        if (timerError) recordTimerError(timerError)
        const jobs = result.unwrap()
        if (jobs === 0) break
        executed += jobs
        if (!runtime.hasPendingJob()) break
      }
      // A fulfilled promise may still retain a large response. Keep the
      // continuation fence, but release settled handles between guest turns.
      if (cell.watched.size) unresolvedContinuations()
      if (heapOverLimit()) throw new Error('Retained heap limit')
      if (performance.now() >= cell.deadline) throw new Error('Cell computation limit')
      if (runtime.hasPendingJob()) { pump(); return }
      collectBody()
      if (runtime.hasPendingJob()) { pump(); return }
      if (cell.queued.length) {
        if (!cell.failed) ctx.unwrapResult(ctx.callFunction(observeSelection, ctx.undefined)).dispose()
        fillDispatchWindow()
        if (runtime.hasPendingJob()) { pump(); return }
      }

      if (cell.waitRevision !== undefined && cell.pending.size > 0) {
        cell.waitStarted = performance.now()
        send({ type: 'human-wait', cellId: cell.current, revision: cell.waitRevision })
        return
      }

      if (cell.settled && cell.pending.size === 0) {
        if (!cell.selectedFlushed) {
          if (unresolvedContinuations() || timers.hasRunningCallbacks()) {
            if (timers.hasPending()) { yieldForEvents(); return }
            throw new Error('Unresolved guest continuation: runtime fenced; retained state discarded')
          }
          timers.disposeCell()
          cell.selectedFlushed = true
          const result = ctx.callFunction(flushSelected, ctx.undefined,
            cell.failed ? ctx.undefined : cell.manualOutput ? ctx.false : ctx.true)
          if (result.error) {
            recordError(result.error)
          } else ctx.unwrapResult(result).dispose()
          // Serialization can run guest code. Recheck jobs, limits and the
          // continuation fence before releasing the current owner.
          if (heapOverLimit()) throw new Error('Retained heap limit')
          if (performance.now() >= cell.deadline) throw new Error('Cell computation limit')
          if (runtime.hasPendingJob()) { pump(); return }
          if (cell.pending.size > 0) return
        }
        if (unresolvedContinuations()) throw new Error('Unresolved guest continuation: runtime fenced; retained state discarded')
        cell.running = false
        flushRefusals()
        send({ type: 'done', cellId: cell.current, status: cell.failed ? 'error' : 'ok', error: cell.diagnostic })
        cell = new WorkerCell()
        scheduleTurn()
        return
      }
      // A scalar such as "started" cannot depend on any of the outstanding
      // calls. Let an eligible host hand off the existing owner while these
      // finish. Keep the value and late logs together until final review.
      if (cell.returnedScalar && !cell.manualOutput && cell.pending.size && canRetireWait()) {
        cell.returnedScalar = false
        send({ type: 'draining', cellId: cell.current })
      }
      // Outstanding bridge requests still drain after the body ends. They
      // cannot keep unrelated timers alive without a watched continuation.
      if (cell.settled && !unresolvedContinuations() && !timers.hasRunningCallbacks()) timers.disposeCell()
      yieldForEvents()
    } catch (e) { fatal(String(e).slice(0, 2048)) }
  }
  // Drain the first bounded batch before processing incoming replies or
  // cancellation. The initial await must finish attaching its reactions.
  if (initial) {
    clearTimeout(pumpTimer)
    queueMicrotask(step)
  } else pumpTimer = setTimeout(step, 0)
}
async function initialize(l: RuntimeLimits) {
  limits = l
  const module = await modulePromise
  runtime = module.newRuntime()
  runtime.setMemoryLimit(l.memoryBytes)
  runtime.setMaxStackSize(l.stackBytes)
  // The allocator limit alone does not account for every retained array resize
  // in this WASM build. Measure live guest storage as well, including across cells.
  runtime.setInterruptHandler(() => cell.running && (performance.now() >= cell.deadline || heapOverLimit()))
  runtime.removeModuleLoader()
  ctx = runtime.newContext()
  timers = installGuestTimers(ctx, pump)
  const watch = ctx.newFunction('__cmWatch', value => {
    const state = ctx.getPromiseState(value)
    if (state.type === 'fulfilled') {
      state.value.dispose()
      if (state.notAPromise) return { error: ctx.newError('Expected native promise') }
    } else if (state.type === 'rejected') state.error.dispose()
    if (cell.watched.size >= 4096) {
      unresolvedContinuations()
      if (cell.watched.size >= 4096) return { error: ctx.newError('Tracked promise limit') }
    }
    cell.watched.add(value.dup())
    return value.dup()
  })
  ctx.setProp(ctx.global, '__cmWatch', watch); watch.dispose()
  // Never invoke a guest-supplied then/constructor to inspect returned data.
  const promiseState = ctx.newFunction('__cmPromiseState', value => {
    const state = ctx.getPromiseState(value)
    if (state.type === 'fulfilled' && state.notAPromise) {
      state.value.dispose()
      return ctx.undefined
    }
    const record = ctx.newObject(ctx.null)
    const status = ctx.newNumber(state.type === 'pending' ? 0 : state.type === 'fulfilled' ? 1 : 2)
    ctx.setProp(record, '0', status)
    status.dispose()
    if (state.type !== 'pending') {
      const result = state.type === 'fulfilled' ? state.value : state.error
      ctx.setProp(record, '1', result)
      result.dispose()
    }
    return record
  })
  ctx.setProp(ctx.global, '__cmPromiseState', promiseState); promiseState.dispose()
  const notifyFailure = ctx.newFunction('__cmFailure', discard => {
    closeAfterFailure()
    if (ctx.eq(discard, ctx.true)) fatal('Could not invalidate an unfinished assignment. Retained state discarded.')
  })
  ctx.setProp(ctx.global, '__cmFailure', notifyFailure); notifyFailure.dispose()
  const omission = ctx.newFunction('__cmOmission', reason => {
    if (cell.running && cell.selectedFlushed) send({ type: 'omission', cellId: cell.current, reason: boundRuntimeError(ctx.getString(reason)) })
  })
  ctx.setProp(ctx.global, '__cmOmission', omission); omission.dispose()
  const invalidInput = ctx.newFunction('__cmInvalidInput', () => countRefusal('Request input could not be serialized'))
  ctx.setProp(ctx.global, '__cmInvalidInput', invalidInput); invalidInput.dispose()
  const bridge = ctx.newFunction('__bridge', (kindHandle, dataHandle, stackHandle) => {
    try {
      if (!cell.current || !cell.running) throw new Error('No active cell')
      const kind = ctx.getString(kindHandle)
      const display = kind === 'console' || kind === 'selected'
      if (cell.failed && !display) refuse('Cell had already failed')
      const text = ctx.getString(dataHandle)
      const implicit = kind === 'selected' && cell.selectedFlushed
      const cap = display ? selectionBytes : kind === 'discover' ? limits.messageBytes : requestBytes
      const bytes = Buffer.byteLength(text)
      if (bytes > cap) {
        const reason = `${display ? 'Selected output' : 'Request'} exceeds the ${cap}-byte ${display ? 'output' : 'bridge message'} limit`
        const advice = display ? 'Select a smaller result.'
          : cap > limits.messageBytes ? `Reduce the input. Each child tool accepts up to ${CHILD_INPUT_BYTES} serialized bytes (2 MiB).`
          : 'Reduce the input.'
        const detail = `${reason} (${bytes} serialized bytes). ${advice}`
        if (!display) refuse(reason, detail)
        rejectOutput(detail)
      }
      const payload = JSON.parse(text)
      encode(payload, cap)
      const stack = ctx.getString(stackHandle)
      // Stack strings are diagnostics only, never evidence of admission. A new
      // turn starts only at a drained job queue with owned continuations.
      const match = stack.match(/cell-([a-zA-Z0-9_-]+)\.js:(\d+)/)
      const line = match ? Number(match[2]) : undefined
      const sourceCellId = match?.[1]
      if (display) {
        if (kind === 'selected' && !cell.selectedFlushed) cell.manualOutput = true
        cell.outputBytes += Math.max(64, bytes)
        const totalCap = limits.outputBytes
        if (cell.outputBytes > totalCap) rejectOutput(`Cell output used ${cell.outputBytes} bytes against the ${totalCap}-byte combined output and console budget (64 bytes minimum per emission). Select fewer or smaller results.`)
        sendPayload({ type: 'output', cellId: cell.current, kind, text, line, sourceCellId, implicit }, bytes)
        return ctx.undefined
      }
      if (kind === 'shell' && !cell.hasBash) refuse('sh requires a granted Bash tool')
      if (kind === 'file' && !cell.hasRead) refuse('file requires a granted Read tool')
      if (kind === 'edit' && !cell.hasEdit) refuse('edit requires a granted Edit tool')
      if (kind === 'write' && !cell.hasWrite) refuse('write requires a granted Write tool')
      if (kind !== 'tool' && kind !== 'discover' && kind !== 'shell' && kind !== 'file' && kind !== 'edit' && kind !== 'write') throw new Error('Unknown bridge request')
      if (cell.selectedFlushed) throw new Error('No tool calls after cell completion')
      const charge = shellRangeCharge(kind, payload)
      if (charge) {
        if (cell.rangeBytes + charge > SHELL_RANGE_BUDGET_BYTES) refuse('Saved shell range budget exceeded. Continue reading in another Script.')
        cell.rangeBytes += charge
      } else if (++cell.requests > limits.totalRequests) refuse(`Cell limit of ${limits.totalRequests} request attempts reached`)
      const enqueue = cell.queued.length > 0 || cell.pending.size >= limits.pendingRequests
      if (enqueue && cell.queuedBytes + bytes > queueBytes) {
        refuse(queueBytes ? 'The cell request queue is full. Submit smaller inputs or await an earlier result.'
          : `Cell limit of ${limits.pendingRequests} pending requests reached`)
      }
      const id = ++nextRequest
      const promise = ctx.newPromise()
      const message: Submission = { type: 'request', id, cellId: cell.current, kind, text, line, sourceCellId }
      if (enqueue) {
        cell.queuedBytes += bytes
        cell.queued.push({ message, promise, bytes })
      } else {
        cell.pending.set(id, promise)
        sendPayload(message, bytes)
      }
      return promise.handle.dup()
    } catch (e) { return { error: ctx.newError(String(e).slice(0, 2048)) } }
  })
  ctx.setProp(ctx.global, '__bridge', bridge)
  bridge.dispose()
  // Capture authority and serialization intrinsics before guest code can mutate globals.
  const bootstrap = ctx.evalCode(`(() => {
    "use strict";
    const bridge = __bridge, stringify = JSON.stringify, ErrorType = Error;
    const failure = __cmFailure, omitted = __cmOmission, invalidInput = __cmInvalidInput, notebook = globalThis;
    delete globalThis.__cmFailure; delete globalThis.__cmOmission; delete globalThis.__cmInvalidInput;
    const NativePromise = Promise, nativeThen = Promise.prototype.then;
    const watch = __cmWatch, apply = Reflect.apply, define = Object.defineProperty;
    delete globalThis.__cmWatch;

    ${asyncIteration}
    const TrackedPromise = function Promise(executor) {
      if (!new.target) throw new TypeError('Promise requires new');
      return watch(new NativePromise(executor));
    };
    define(TrackedPromise, 'prototype', { value: NativePromise.prototype });
    define(NativePromise.prototype, 'constructor', { value: TrackedPromise, writable: false, configurable: false });
    ${waitOwners}
    for (const name of ['resolve', 'reject', 'all', 'allSettled', 'race', 'any']) {
      const fn = NativePromise[name];
      if (!fn) continue;
      define(TrackedPromise, name, { value: name === 'resolve' ? value => adopt(value) :
        name === 'reject' ? value => watch(apply(fn, NativePromise, [value])) :
        (...args) => combinePromises(fn, args) });
    }
    define(globalThis, 'Promise', { value: TrackedPromise, writable: false, configurable: false });
    const disabled = () => { throw new ErrorType('Dynamic guest compilation is disabled'); };
    for (const fn of [function(){}, async function(){}, function*(){}, async function*(){}]) {
      define(Object.getPrototypeOf(fn), 'constructor', { value: disabled, writable: false, configurable: false });
    }
    define(globalThis, 'eval', { value: disabled, writable: false, configurable: false });
    define(globalThis, 'Function', { value: disabled, writable: false, configurable: false });
    const keys = Reflect.ownKeys, descriptor = Object.getOwnPropertyDescriptor;
    const getPrototype = Object.getPrototypeOf, plainPrototype = Object.prototype;
    const isArray = Array.isArray, finite = Number.isFinite;
    const trim = String.prototype.trim, asString = String;
    const promiseState = __cmPromiseState;
    delete globalThis.__cmPromiseState;
    ${completionHelpers}
    const describe = value => {
      if (isCompletionProxy(value)) return 'Script threw a proxy value';
      if (value === null) return 'Script threw null';
      let message = value;
      if (typeof value === 'object' || typeof value === 'function') {
        const field = descriptor(value, 'message');
        message = field && completionHasOwn(field, 'value') ? field.value : undefined;
      } else if (typeof value !== 'string') {
        return 'Script threw ' + asString(value);
      }
      return (typeof message === 'string' && apply(trim, message, [])) || 'Guest exception without a message';
    };
    // The active cell owns these entries even when it calls a function retained
    // from a previous cell. Guest code only runs for one owner at a time.
    const create = Object.create, box = Object, get = Reflect.get, set = Reflect.set, TypeErrorType = TypeError;
    const invalidatedBindings = create(null);
    let pendingWrites = create(null), failWrites;
    const parkedWrites = create(null), sameValue = Object.is;
    let nextPark = 0;
    const completedWrite = (name, value) => {
      delete pendingWrites[name];
      // A computed global key or a retained function can reach a binding
      // whose name did not occur in this cell's source. Never invalidate a
      // later acknowledged assignment, even when it rewrote the same value.
      for (const id in parkedWrites) delete parkedWrites[id][name];
      return value;
    };
    const parkWrites = writes => {
      const id = ++nextPark, before = create(null);
      parkedWrites[id] = writes;
      for (const name in writes) before[name] = descriptor(notebook, name);
      return () => {
        delete parkedWrites[id];
        // Also cover reflective writes and aliases outside assignment syntax.
        // Inspect own descriptors only, without invoking guest accessors.
        for (const name in writes) {
          const prior = before[name], current = descriptor(notebook, name);
          if (!prior || !current) {
            if (prior !== current) delete writes[name];
            continue;
          }
          const fields = keys(prior);
          for (let i = 0; i < fields.length; i++) {
            const key = fields[i];
            if (!completionHasOwn(current, key) || !sameValue(prior[key], current[key])) {
              delete writes[name];
              break;
            }
          }
        }
      };
    };
    let invalidatedDetail = '';
    const isUnset = (name, field = descriptor(notebook, name)) => field && completionHasOwn(field, 'get') &&
      field.get !== undefined && field.get === invalidatedBindings[name]?.getUnset;
    const arrayProto = Array.prototype, iteratorKey = Symbol.iterator;
    const arrayIterator = arrayProto[iteratorKey], arrayIncludes = arrayProto.includes;
    const arrayIteratorProto = getPrototype(apply(arrayIterator, [], []));
    const arrayIteratorNext = arrayIteratorProto.next;
    const unchanged = (receiver, key, expected) => {
      const field = descriptor(receiver, key);
      return field && completionHasOwn(field, 'value') && field.value === expected;
    };
    const canPreflightAcrossBridge = () => getPrototype(arrayProto) === plainPrototype &&
      unchanged(arrayProto, iteratorKey, arrayIterator) && unchanged(arrayProto, 'includes', arrayIncludes) &&
      unchanged(arrayIteratorProto, 'next', arrayIteratorNext) &&
      !descriptor(plainPrototype, 'toJSON') && !descriptor(arrayProto, 'toJSON') &&
      !descriptor(plainPrototype, 'then') && !descriptor(arrayProto, 'then');
    const canPreflightAcrossWrite = name => {
      if (!unchanged(notebook, 'globalThis', notebook)) return false;
      let receiver = notebook;
      for (let depth = 0; receiver !== null && depth <= 64; depth++) {
        if (isCompletionProxy(receiver)) return false;
        const field = descriptor(receiver, name);
        if (field) return completionHasOwn(field, 'value') ? field.writable
          : receiver === notebook && isUnset(name, field) && field.set === invalidatedBindings[name]?.setUnset;
        receiver = getPrototype(receiver);
      }
      return receiver === null;
    };
    const preflight = names => {
      for (let i = 0; i < names.length; i++) {
        const operation = names[i];
        if (operation === null) {
          if (!canPreflightAcrossBridge()) return;
          continue;
        }
        let name = operation;
        if (typeof operation !== 'string') {
          const kind = operation[0];
          name = operation[1];
          if (kind === 'tool') {
            if (!descriptor(activeNamedTools, name) || !canPreflightAcrossBridge()) return;
            continue;
          }
          if (kind === 'shortcut') {
            const field = descriptor(notebook, name);
            if (!canWrite || !field || !completionHasOwn(field, 'get') || field.get !== writeShortcut) return;
            continue;
          }
          if (kind === 'write') {
            if (!canPreflightAcrossWrite(name)) return;
            continue;
          }
          if (!unchanged(notebook, 'globalThis', notebook)) return;
        }
        const field = descriptor(notebook, name);
        if (isUnset(name, field)) {
          throw new ErrorType('Unfinished assignment to ' + name + '. Nothing in this script ran. Assign a new value before reading it.');
        }
        // A getter can repair a later name, and an absent global can abort
        // execution before the later read. Leave both to normal evaluation.
        if (!field || !completionHasOwn(field, 'value')) return;
      }
    };
    const typeofName = (name, read) => isUnset(name) ? 'undefined' : read();
    const describeFailure = error => describe(error) + invalidatedDetail;
    // An authored error explains itself. These are raised by the engine or a
    // helper. Read own data only, so no guest getter runs after the failure.
    const enginePrototypes = [TypeError.prototype, ReferenceError.prototype, RangeError.prototype, SyntaxError.prototype];
    const engineErrorStack = error => {
      if (typeof error !== 'object' || error === null || isCompletionProxy(error)) return '';
      const proto = getPrototype(error), stack = descriptor(error, 'stack');
      for (let i = 0; i < enginePrototypes.length; i++) {
        if (enginePrototypes[i] === proto) {
          return stack && completionHasOwn(stack, 'value') && typeof stack.value === 'string' ? stack.value : '';
        }
      }
      return '';
    };
    const beginCell = names => {
      waitOwner = newWaitOwner();
      pendingWrites = create(null); invalidatedDetail = ''; setNamedTools(parseNamed(names));
    };
    const invalidateWrites = writes => {
      let listed = '', remaining = 0;
      for (const name in writes) {
        const enumerable = descriptor(notebook, name)?.enumerable ?? true;
        const getUnset = () => { throw new ErrorType('Unfinished assignment to ' + name + '. Assign a new value before reading it.'); };
        const setUnset = value => {
          define(notebook, name, completionDescriptor(value, enumerable));
          delete invalidatedBindings[name];
        };
        const field = create(null);
        field.get = getUnset; field.set = setUnset;
        field.configurable = true; field.enumerable = enumerable;
        define(notebook, name, field);
        invalidatedBindings[name] = { getUnset, setUnset };
        if (listed.length + name.length < 512) listed += (listed ? ', ' : '') + name;
        else remaining++;
      }
      if (listed || remaining) return '\\nNot set by this script: ' + listed +
        (remaining ? (listed ? ', and ' : '') + remaining + ' more' : '') + '.';
      return '';
    };
    const track = declarations => {
      const enterNames = names => {
        for (let i = 0; i < names.length; i++) pendingWrites[names[i]] = true;
      };
      enterNames(declarations);
      const writes = {
        enter(...names) { enterNames(names); return names[0]; },
        done: completedWrite,
        target(name, write) {
          return { set value(next) { pendingWrites[name] = true; write(next); completedWrite(name); } };
        },
        member(base, key, operator, strict) {
          // A primitive key determines the notebook binding before the RHS.
          // Object keys are coerced once, at the native read or write point.
          let name = base === notebook && (key === null ||
            (typeof key !== 'object' && typeof key !== 'function' && typeof key !== 'symbol')) ? asString(key) : undefined;
          let propertyKey;
          const resolveKey = () => {
            if (propertyKey === undefined) {
              propertyKey = keys({ [key]: null })[0];
              if (base === notebook && typeof propertyKey === 'string') name = propertyKey;
            }
            return propertyKey;
          };
          const enter = () => { if (name !== undefined) pendingWrites[name] = true; };
          if (operator === '=') enter();
          return {
            get value() {
              if (base === null || base === undefined) throw new TypeErrorType('Cannot read a property of null or undefined');
              const value = get(box(base), resolveKey(), base);
              if (operator === '&&=' ? value : operator === '||=' ? !value : operator === '??=' ? value == null : true) enter();
              return value;
            },
            set value(value) {
              const target = resolveKey();
              if (base === null || base === undefined) throw new TypeErrorType('Cannot set a property of null or undefined');
              if (!set(box(base), target, value, base) && strict) throw new TypeErrorType('Cannot assign to this property');
              if (name !== undefined) completedWrite(name);
            }
          };
        },
        *iterations(keys, names, source) {
          if (keys) {
            for (const key in source) { enterNames(names); yield key; }
          } else {
            for (const value of source) { enterNames(names); yield value; }
          }
        },
        fail() {
          // Fence dispatch before the next guest job, even in this QuickJS batch.
          failure(false);
          try {
            invalidatedDetail = invalidateWrites(pendingWrites);
          } catch { failure(true); }
        }
      };
      failWrites = writes.fail;
      return writes;
    };
    const selectionBudget = ${selectionBytes};
    const selectionJoin = Array.prototype.join, selectionSlice = String.prototype.slice;
    const selectionCharCode = String.prototype.charCodeAt;
    const encodeSelection = value => {
      const chunks = completionArray();
      const chunkSize = 4096;
      let pending = '', remaining = selectionBudget;
      const check = size => {
        if (size > remaining) {
          throw new ErrorType('Selected output exceeds the ' + selectionBudget + '-byte output limit. Select a smaller result.');
        }
      };
      const write = (text, emit) => {
        // Encoded code units are a lower bound; the bridge still checks UTF-8 bytes.
        check(text.length);
        remaining -= text.length;
        if (!emit) return;
        pending += text;
        if (pending.length >= chunkSize) {
          chunks[chunks.length] = pending;
          pending = '';
        }
      };
      const primitive = (value, emit) => {
        if (!emit && typeof value === 'string') {
          // Extra array properties still use inspection budget, but are never encoded.
          const size = value.length + 2;
          check(size);
          remaining -= size;
          return;
        }
        if (typeof value !== 'string' || value.length <= chunkSize) {
          write(stringify(value), emit);
          return;
        }
        check(value.length + 2);
        write('"', emit);
        for (let i = 0; i < value.length;) {
          let end = i + chunkSize;
          if (end < value.length) {
            const last = apply(selectionCharCode, value, [end - 1]);
            if (last >= 0xd800 && last <= 0xdbff) end--; // Keep surrogate pairs together.
          }
          const quoted = stringify(apply(selectionSlice, value, [i, end]));
          write(apply(selectionSlice, quoted, [1, -1]), emit);
          i = end;
        }
        write('"', emit);
      };
      const holes = (from, to, emit) => {
        if (from === to) return;
        check(5 * (to - from) - (from === 0 ? 1 : 0));
        for (let i = from; i < to; i++) write(i === 0 ? 'null' : ',null', emit);
      };
      validate(value, true, completionArray(), 0, 'value', false, { check, write, primitive, holes });
      if (!chunks.length) return pending;
      if (pending.length) chunks[chunks.length] = pending;
      return apply(selectionJoin, chunks, ['']);
    };
    const validate = (value, display, ancestors = [], depth = 0, field = 'value', copy = false, selection, emit = true) => {
      if (depth > 64) throw new ErrorType('JSON nesting limit');
      if (display) value = displayPrimitive(value);
      if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
          (typeof value === 'number' && finite(value))) {
        if (selection) selection.primitive(value, emit);
        return value;
      }
      if (typeof value !== 'object') throw new ErrorType('Non-JSON data at ' + field);
      for (let i = 0; i < depth; i++) {
        if (ancestors[i] === value) throw new ErrorType('Non-JSON data at ' + field);
      }
      if (display && isCompletionProxy(value)) throw new ErrorType('Proxy values cannot be displayed at ' + field);
      const array = isArray(value), proto = getPrototype(value);
      if (!array && proto !== plainPrototype && proto !== null) {
        if (proto === NativePromise.prototype) throw new ErrorType('Promise at ' + field + '. Await it before selecting the result.');
        throw new ErrorType('Non-plain data at ' + field);
      }
      // Display writes descriptor values directly. Only strict shell copies allocate containers.
      const out = copy ? (array ? completionArray() : create(null)) : undefined;
      let length = 0, entries = 0, nextIndex = 0;
      if (array && (copy || selection)) {
        length = descriptor(value, 'length').value;
        if (display && 2 * length + 1 > selectionBudget) throw new ErrorType('Array exceeds the selected output limit. Select a smaller result.');
        if (!display && length > ${l.messageBytes}) throw new ErrorType('Array exceeds the request limit');
        if (selection) selection.check(length ? 2 * length + 1 : 2);
        if (out) out.length = length;
      }
      if (selection) {
        selection.write(array ? '[' : '{', emit);
        ancestors[depth] = value; // The display stack has no prototype.
      } else define(ancestors, depth, completionDescriptor(value));
      const own = keys(value);
      for (let i = 0; i < own.length; i++) {
        const key = own[i];
        if (array && key === 'length') continue;
        if (display && typeof key === 'symbol') continue;
        if (typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype') {
          const hint = display ? '. Check which operations completed before retrying' + unsafeOutputHint : '';
          throw new ErrorType('Unsafe JSON key at ' + field + ': ' + asString(key) + hint);
        }
        const d = descriptor(value, key);
        if (shellMethod(value, key, d)) continue;
        if (!completionHasOwn(d, 'value') || !d.enumerable) throw new ErrorType('Non-data property at ' + key);
        let item = d.value;
        if (display && item === undefined) {
          if (!array) continue;
          item = null; // Match implicit display without dropping the array position.
        }
        let emitItem = emit;
        if (selection) {
          const index = array ? completionNumber(key) : -1;
          if (array && index >= 0 && index < length && index % 1 === 0 && asString(index) === key) {
            // Reflect.ownKeys lists ordinary array indices in ascending order.
            selection.holes(nextIndex, index, emit);
            if (index) selection.write(',', emit);
            nextIndex = index + 1;
          } else {
            // Validate and charge extra array properties without emitting them.
            emitItem = emit && !array;
            if (!array && entries++ > 0) selection.write(',', emitItem);
            selection.primitive(key, emitItem);
            selection.write(':', emitItem);
          }
        }
        const snapshot = validate(item, display, ancestors, depth + 1, key, copy, selection, emitItem);
        if (out) define(out, key, completionDescriptor(snapshot));
      }
      if (selection) {
        if (array) selection.holes(nextIndex, length, emit);
        selection.write(array ? ']' : '}', emit);
      }
      return out;
    };
    delete globalThis.__bridge;
    let selected, selectedStack, serializingImplicit = false;
    const call = (kind, value, stack, fromShellQueue = false) => {
      if (serializingImplicit) throw new ErrorType('Tool and output calls are not available while selecting an implicit result');
      const display = kind === 'selected' || kind === 'console';
      if (!display) {
        checkSelection();
        if (!fromShellQueue) flushShell();
      }
      let text;
      try {
        if (display) text = encodeSelection(value);
        else {
          validate(value, false);
          text = stringify(value);
        }
      } catch (error) {
        if (!display) invalidInput();
        throw error;
      }
      const response = bridge(kind, text, stack ?? new ErrorType().stack);
      return display ? response : externalWait(response);
    };
    const helperTextBytes = ${MAX_SHELL_FULL_TEXT_BYTES};
    ${shellHelpers}
    ${fileHelpers}
    let canRead = false, canEdit = false, canWrite = false, canBash = false;
    // A guest assignment still creates an ordinary persistent notebook name.
    const shortcut = (name, get) => define(notebook, name, {
      configurable: true, get,
      set(value) { define(notebook, name, { value, writable: true, configurable: true, enumerable: true }); },
    });
    ${guestOutput}
    ${guestTimers}
    ${namedToolHelpers}
    shortcut('searchTools', () => searchTools);
    shortcut('describeTool', () => describeTool);
    shortcut('$', () => canBash ? dollarTag : undefined);
    shortcut('sh', () => canBash ? shellTag : undefined);
    shortcut('tools', () => activeNamedTools);
    const output = value => call('selected', value);
    shortcut('output', () => output);
    shortcut('file', () => canRead ? readFile : undefined);
    shortcut('edit', () => canEdit ? editFile : undefined);
    const writeShortcut = () => canWrite ? writeFile : undefined;
    shortcut('write', writeShortcut);
    const completions = new WeakMap(), put = WeakMap.prototype.set, lookup = WeakMap.prototype.get;
    // QuickJS sees the lowered program. Only substitute source for the exact
    // notebook function, leaving native, bound and unrelated functions alone.
    const sources = new WeakMap(), functionPrototype = getPrototype(disabled);
    const nativeSource = functionPrototype.toString;
    const rememberSource = (fn, source) => {
      apply(put, sources, [fn, source]);
      return fn;
    };
    const printSource = {
      toString() { return apply(lookup, sources, [this]) ?? apply(nativeSource, this, []); }
    }.toString;
    define(functionPrototype, 'toString', { value: rememberSource(printSource, apply(nativeSource, nativeSource, [])) });
    // Inspect the actual settled envelope (including finally overrides)
    // before another guest job can dispatch work after a selected rejection.
    let bodyPromise, rejectedSelection;
    const checkSelection = promise => {
      if (promise !== undefined) { bodyPromise = promise; return; }
      if (!bodyPromise || rejectedSelection) return;
      const state = promiseState(bodyPromise);
      if (state[0] !== 1) return;
      const record = apply(lookup, completions, [state[1]]);
      if (!record) return;
      try { encodeCompletion(record.value, ${l.messageBytes}, false, true); }
      catch (error) {
        if (isCompletionOmission(error)) return;
        rejectedSelection = { error };
        failure(false);
      }
    };
    const selectReturned = envelope => {
      const record = apply(lookup, completions, [envelope]);
      selected = record?.value;
      selectedStack = record?.stack;
      return selected === null || typeof selected === 'boolean' ||
        typeof selected === 'number' || typeof selected === 'string';
    };
    define(globalThis, '__cellBindings', { value: (hasBash, hasRead, hasEdit, hasWrite) => {
      canBash = hasBash;
      canRead = hasRead;
      canEdit = hasEdit;
      canWrite = hasWrite;
      return {
        track, preflight, typeofName, rememberSource, sh: hasBash ? shellTag : undefined, $: hasBash ? dollarTag : undefined,
        tools: activeNamedTools,
        output,
        console: debugConsole,
        __cmSelect: value => {
          const envelope = create(null);
          apply(put, completions, [envelope, { value, stack: new ErrorType().stack }]);
          return envelope;
        }
      };
    } });
    const flush = emit => {
      // A retained settled helper must not pin all of its parent results.
      waitOwner.parents = new OwnerMap();
      const value = selected, stack = selectedStack;
      bodyPromise = selected = selectedStack = undefined;
      if (rejectedSelection) {
        const error = rejectedSelection.error;
        rejectedSelection = undefined;
        failWrites();
        throw error;
      }
      if (emit === undefined || value === undefined) return;
      serializingImplicit = true;
      try {
        const text = encodeCompletion(value, ${selectionBytes}, emit, false, ${l.messageBytes});
        if (emit && text !== undefined) bridge('selected', text, stack);
      } catch (error) {
        if (!isCompletionOmission(error)) { failWrites(); throw error; }
        if (emit) omitted('Final result omitted: ' + describe(error));
      } finally {
        serializingImplicit = false;
      }
    };
    const usesPending = (writes, references) => {
      for (const name in writes) {
        if (references === null || completionHasOwn(references, name)) return true;
      }
      return false;
    };
    const conflicts = references => usesPending(pendingWrites, references);
    const saveGuest = () => {
      const resumeWrites = parkWrites(pendingWrites);
      const state = {
        __proto__: null, pendingWrites, failWrites, invalidatedDetail, selected, selectedStack,
        bodyPromise, rejectedSelection, canRead, canBash, canEdit, canWrite,
        activeNamedTools, activeNamedTable, activeNamedList, activeNamedMcp, waitOwner, pendingShell,
      };
      bodyPromise = rejectedSelection = pendingShell = failWrites = selected = selectedStack = undefined;
      return references => {
        if (references !== undefined && references !== false) return usesPending(state.pendingWrites, references);
        resumeWrites();
        if (references === false) {
          state.waitOwner.cancelled = true;
          state.waitOwner.parents = new OwnerMap();
          return invalidateWrites(state.pendingWrites);
        }
        ({ pendingWrites, failWrites, invalidatedDetail, selected, selectedStack,
           bodyPromise, rejectedSelection, canRead, canBash, canEdit, canWrite,
           activeNamedTools, activeNamedTable, activeNamedList, activeNamedMcp, waitOwner, pendingShell } = state);
        for (const name in activeNamedList) installBareTool(name);
        mergeNamedTools({ add: [], remove: [] });
      };
    };
    return { saveGuest, conflicts, delivering, isManagedWait, beginCell, mergeNamedTools, failTimerWrites, flush, checkSelection, selectReturned, describe: describeFailure, engineErrorStack, parseResponse: JSON.parse };
  })()`)
  const helpers = ctx.unwrapResult(bootstrap)
  saveGuest = ctx.getProp(helpers, 'saveGuest')
  conflicts = ctx.getProp(helpers, 'conflicts')
  delivering = ctx.getProp(helpers, 'delivering')
  isManagedWait = ctx.getProp(helpers, 'isManagedWait')
  beginCell = ctx.getProp(helpers, 'beginCell')
  mergeNamedTools = ctx.getProp(helpers, 'mergeNamedTools')
  failTimerWrites = ctx.getProp(helpers, 'failTimerWrites')
  flushSelected = ctx.getProp(helpers, 'flush')
  observeSelection = ctx.getProp(helpers, 'checkSelection')
  selectReturned = ctx.getProp(helpers, 'selectReturned')
  parseResponse = ctx.getProp(helpers, 'parseResponse')
  describeError = ctx.getProp(helpers, 'describe')
  engineErrorStack = ctx.getProp(helpers, 'engineErrorStack')
  helpers.dispose()
}
function applyNamedToolUpdate(namesJson: string, remove: boolean): void {
  const names = ctx.newString(remove ? '{"add":[],"remove":' + namesJson + '}' : '{"add":' + namesJson + ',"remove":[]}')
  const update = ctx.unwrapResult(ctx.callFunction(parseResponse, ctx.undefined, names))
  names.dispose()
  ctx.unwrapResult(ctx.callFunction(mergeNamedTools, ctx.undefined, update)).dispose()
  update.dispose()
}
type Frame = {
  type: 'response'; cellId: string; id: number; text: string; fileText?: true; textField?: 'fullText' | 'text';
  shellTextBytes?: number; shellTextJson?: true; largeShellText?: true; error?: string; names?: string
} | {
  type: 'response-part'; cellId: string; id: number; text: string
} | {
  type: 'named-removals'; cellId: string; id: number; names: string
} | {
  type: 'set-human-wait'; cellId: string; waiting: boolean; revision: number
}
type Suspended = {
  cell: WorkerCell
  restore: QuickJSHandle
  timers: ReturnType<typeof timers.park>
  inbox: Frame[]
}
const suspended = new Map<string, Suspended>()
let reservation: { cellId: string; source: string; references: string; granted: boolean } | undefined

function checked(predicate: QuickJSHandle, value: QuickJSHandle): boolean {
  const result = ctx.unwrapResult(ctx.callFunction(predicate, ctx.undefined, value))
  try { return ctx.eq(result, ctx.true) } finally { result.dispose() }
}

/** Only switch at an empty job queue. All live reactions must depend on
 * unfulfilled host I/O or private timer resolutions. An executor retained by
 * notebook JS must never get to resume its callbacks in another cell's turn. */
function canRetireWait(): boolean {
  if (cell.failed || cell.selectedFlushed ||
      timers.hasRunningCallbacks() || runtime.hasPendingJob() ||
      (!cell.pending.size && !timers.hasPending()) || (!cell.settled && !cell.watched.size)) return false
  for (const handle of cell.watched) if (!checked(isManagedWait, handle)) return false
  return true
}

function canAdmit(references: string): boolean {
  // Reserve room for another dispatch window without multiplying the
  // number of outstanding helper payloads by the size of the host queue.
  let outstanding = cell.running ? cell.pending.size : 0
  for (const part of suspended.values()) outstanding += part.cell.pending.size
  if (outstanding > limits.pendingRequests) return false
  if (!cell.running && !suspended.size) return true
  const json = ctx.newString(references)
  const handle = ctx.unwrapResult(ctx.callFunction(parseResponse, ctx.undefined, json))
  json.dispose()
  try {
    if (cell.running && checked(conflicts, handle)) return false
    for (const part of suspended.values()) if (checked(part.restore, handle)) return false
    return true
  } finally { handle.dispose() }
}

function suspendCurrent(): Suspended {
  flushRefusals()
  const restore = ctx.unwrapResult(ctx.callFunction(saveGuest, ctx.undefined))
  const parked = { cell, restore, timers: timers.park(), inbox: [] }
  cell = new WorkerCell()
  return parked
}

// Drop the only resolvers for this cell. With an empty job queue and every
// pending continuation rooted at private host I/O, no future cell can resume
// it. Never try to salvage a cell with a guest-controlled pending resolver.
function cancelTurn(cellId: string) {
  let saved = suspended.get(cellId)
  if (saved) suspended.delete(cellId)
  else {
    if (cell.current !== cellId) return
    if (!canRetireWait()) {
      send({ type: 'cancel-reset', cellId })
      return
    }
    saved = suspendCurrent()
  }
  saved.timers.discard()
  const detail = ctx.unwrapResult(ctx.callFunction(saved.restore, ctx.undefined, ctx.false))
  const error = boundRuntimeError('Script cancelled.' + ctx.getString(detail))
  detail.dispose()
  saved.restore.dispose()
  for (const handle of saved.cell.watched) handle.dispose()
  for (const promise of saved.cell.pending.values()) promise.dispose()
  for (const entry of saved.cell.queued) entry.promise.dispose()
  saved.cell.body?.dispose()
  send({ type: 'done', cellId, status: 'cancelled', error })
  pump()
}

function scheduleTurn() {
  if (reservation?.granted) return
  const next = Array.from(suspended.values()).find(saved => saved.inbox.length || saved.timers.ready())
  if (!next && !reservation) return
  // A permission prompt can be cancelled but never yields admission.
  if (cell.running && (cell.waitRevision !== undefined || !canRetireWait())) return
  const admit = reservation && canAdmit(reservation.references)
  if (!next && !admit) return
  if (cell.running) suspended.set(cell.current!, suspendCurrent())
  if (!admit && next) {
    cell = next.cell
    suspended.delete(cell.current!)
    ctx.unwrapResult(ctx.callFunction(next.restore, ctx.undefined)).dispose()
    next.restore.dispose()
    next.timers.restore()
    for (const frame of next.inbox) receive(frame)
    pump()
  } else if (reservation) {
    reservation.granted = true
    send({ type: 'reserved', cellId: reservation.cellId })
  }
}

function receive(data: Frame) {
  if (data.type === 'set-human-wait') {
    if (cell.current !== data.cellId || !cell.running) return
    if (data.waiting) {
      cell.waitRevision = data.revision
    } else {
      cell.waitRevision = undefined
      if (cell.waitStarted !== undefined) cell.deadline += performance.now() - cell.waitStarted
      cell.waitStarted = undefined
    }
    pump()
  } else if (data.type === 'response-part') {
    if (!cell.pending.has(data.id) || typeof data.text !== 'string' || Buffer.byteLength(data.text) > limits.messageBytes) {
      throw new Error('Invalid response fragment')
    }
    const parts = cell.responseParts.get(data.id) ?? []
    parts.push(data.text)
    cell.responseParts.set(data.id, parts)
  } else if (data.type === 'named-removals') {
    if (!cell.pending.has(data.id) || typeof data.names !== 'string') throw new Error('Unexpected tool declaration removal')
    applyNamedToolUpdate(data.names, true)
  } else if (data.type === 'response') {
    const promise = cell.pending.get(data.id)
    if (!promise) return
    cell.pending.delete(data.id)
    const rejected = typeof data.error === 'string'
    const parts = cell.responseParts.get(data.id)
    cell.responseParts.delete(data.id)
    if (!rejected && typeof data.names === 'string') applyNamedToolUpdate(data.names, false)
    let value: QuickJSHandle
    if (rejected) {
      value = ctx.newError(data.error)
    } else {
      if (parts && !data.textField) parts.push(data.text)
      const text = ctx.newString(parts && !data.textField ? parts.join('') : data.text)
      if (data.fileText) {
        value = text
      } else {
        try {
          value = ctx.unwrapResult(ctx.callFunction(parseResponse, ctx.undefined, text))
        } finally {
          text.dispose()
        }
        if (data.textField) {
          if (!parts) throw new Error('Missing helper text response fragments')
          const shellBytes = data.shellTextBytes
          let attached = false
          // The raw string allocation can bypass part of the WASM allocator
          // limit. Check live usage before joining and leave room for jobs.
          if (shellBytes === undefined || (!heapExceeded &&
              shellTextFitsHeap(shellBytes, limits.memoryBytes, guestHeapBytes()))) {
            let full = ctx.newString(parts.join(''))
            try {
              if (data.shellTextJson && ctx.typeof(full) === 'string') {
                const decoded = ctx.callFunction(parseResponse, ctx.undefined, full)
                full.dispose()
                if ('value' in decoded) full = decoded.value
                else {
                  decoded.error.dispose()
                  full = ctx.null
                }
              }
              if (shellBytes === undefined || ctx.typeof(full) === 'string') {
                ctx.setProp(value, data.textField, full)
                if (shellBytes !== undefined && data.textField === 'fullText') ctx.setProp(value, 'whole', ctx.true)
                attached = true
              }
            } finally {
              full.dispose()
            }
          }
          if (!attached) {
            if (data.textField === 'text') { value.dispose(); value = ctx.null }
            send({ type: 'omission', cellId: data.cellId, reason: SHELL_TEXT_PREVIEW })
          }
        }
      }
    }
    ctx.unwrapResult(ctx.callFunction(delivering, ctx.undefined, promise.handle)).dispose()
    if (rejected) promise.reject(value)
    else promise.resolve(value)
    value.dispose(); promise.dispose()
    if (data.largeShellText) send({ type: 'shell-text-consumed', cellId: data.cellId, id: data.id })
    pump()
  }
}

scope.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      queueBytes = data.queueBytes
      requestBytes = data.requestBytes
      selectionBytes = data.selectionBytes
      await initialize(data.limits)
      send({ type: 'ready' })
      return
    }
    if (data.type === 'run') {
      if (cell.running || (reservation && (!reservation.granted || reservation.cellId !== data.cellId ||
          reservation.source !== data.source)) || (!reservation && suspended.size)) {
        throw new Error('Unexpected admission')
      }
      reservation = undefined
      cell = new WorkerCell()
      let source: string
      try {
        cell.hasBash = data.hasBash === true
        cell.hasRead = data.hasRead === true
        cell.hasEdit = data.hasEdit === true
        cell.hasWrite = data.hasWrite === true
        source = transform(data.source, cell.hasBash, cell.hasRead, cell.hasEdit, cell.hasWrite)
      } catch (error) {
        // Parsing and profile validation run before guest state can change.
        send({ type: 'failure', cellId: data.cellId })
        send({ type: 'done', cellId: data.cellId, status: 'error', error: boundRuntimeError(String(error) + syntaxErrorLine(data.source)) })
        scheduleTurn()
        return
      }
      cell.current = data.cellId
      cell.source = data.source
      cell.deadline = performance.now() + limits.wallTimeMs
      cell.running = true
      timers.beginCell()
      const names = ctx.newString(data.names)
      try { ctx.unwrapResult(ctx.callFunction(beginCell, ctx.undefined, names)).dispose() }
      finally { names.dispose() }
      const result = ctx.evalCode(source, `cell-${cell.current}.js`, { type: 'global' })
      if (result.error) {
        if (performance.now() >= cell.deadline || heapExceeded) {
          result.error.dispose()
          fatal(heapExceeded ? 'Retained heap limit' : 'Cell computation limit')
          return
        }
        recordError(result.error); cell.settled = true
      } else {
        const handle = ctx.unwrapResult(result)
        ctx.unwrapResult(ctx.callFunction(observeSelection, ctx.undefined, handle)).dispose()
        cell.body = handle
        collectBody()
      }
      pump(true)
      return
    }
    if (data.type === 'reserve') {
      if (reservation) throw new Error('Duplicate admission request')
      reservation = { cellId: data.cellId, source: data.source,
        references: reservationReferences(data.source), granted: false }
      pump()
      return
    }
    if (data.type === 'cancel') {
      cancelTurn(data.cellId)
      return
    }
    if (data.type === 'abandon') {
      if (reservation?.cellId === data.cellId) reservation = undefined
      pump()
      return
    }
    const parked = suspended.get(data.cellId)
    if (parked) {
      parked.inbox.push(data)
      pump()
      return
    }
    if (data.cellId === cell.current && cell.running) receive(data)
  } catch (e) { fatal(String(e).slice(0, 2048)) }
}
