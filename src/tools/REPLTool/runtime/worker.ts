import { newQuickJSWASMModule, type QuickJSDeferredPromise, type QuickJSHandle } from 'quickjs-emscripten'
import variant from '@jitl/quickjs-singlefile-cjs-release-sync'
import { boundRuntimeError, encode, textFrames, type RuntimeLimits } from './protocol'
import { transform } from './transform'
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
let beginCell: QuickJSHandle
let mergeNamedTools: QuickJSHandle
let failTimerWrites: QuickJSHandle
let flushSelected: QuickJSHandle
let observeSelection: QuickJSHandle
let selectReturned: QuickJSHandle
let parseResponse: QuickJSHandle
let describeError: QuickJSHandle
let limits: RuntimeLimits
let current: string | undefined
let hasBash = false
let hasRead = false
let hasEdit = false
let hasWrite = false
let manualOutput = false
let deadline = 0
let waitRevision: number | undefined
let waitStarted: number | undefined
let nextRequest = 0
let requests = 0
let outputBytes = 0
let implicitBytes = 0
const pending = new Map<number, QuickJSDeferredPromise>()
type Submission = {
  type: 'request'; id: number; cellId: string; kind: string; text: string
  line?: number; sourceCellId?: string
}
const queued: { message: Submission; promise: QuickJSDeferredPromise; bytes: number }[] = []
let queueBytes = 0
let queuedBytes = 0
const responseParts = new Map<number, string[]>()
let running = false
let settled = false
let selectedFlushed = false
let failed = false
let diagnostic: string | undefined
const refusals = new Map<string, number>()
let outputLimitReported = false
let pumpScheduled = false
let heapExceeded = false
const watched = new Set<QuickJSHandle>()
function unresolvedContinuations(): boolean {
  for (const handle of watched) {
    const state = ctx.getPromiseState(handle)
    if (state.type === 'pending') continue
    if (state.type === 'fulfilled') state.value.dispose()
    else state.error.dispose()
    watched.delete(handle); handle.dispose()
  }
  return watched.size > 0
}
function heapOverLimit(): boolean {
  if (heapExceeded) return true
  const usage = runtime.computeMemoryUsage()
  try {
    const size = ctx.getProp(usage, 'memory_used_size')
    try { heapExceeded = ctx.getNumber(size) > limits.memoryBytes } finally { size.dispose() }
  } finally { usage.dispose() }
  return heapExceeded
}
function send(v: unknown) { scope.postMessage(v) }
function closeAfterFailure() {
  if (failed) return
  failed = true
  timers.disposeCell()
  send({ type: 'failure', cellId: current })
}
function recordError(error: QuickJSHandle) {
  closeAfterFailure()
  const result = ctx.callFunction(describeError, ctx.undefined, error)
  if (result.error) {
    result.error.dispose()
  } else {
    const message = ctx.unwrapResult(result)
    diagnostic = boundRuntimeError(ctx.getString(message))
    message.dispose()
  }
  error.dispose()
}
function countRefusal(reason: string) {
  // A suspended or fenced cell may never reach normal completion. Publish one
  // aggregate per reason when this batch of guest jobs yields to the worker.
  if (!refusals.size) queueMicrotask(flushRefusals)
  refusals.set(reason, (refusals.get(reason) ?? 0) + 1)
}
function flushRefusals() {
  for (const [reason, count] of refusals) send({ type: 'refusal', cellId: current, reason, count })
  refusals.clear()
}
// Run only after guest jobs have drained. A rejection can revoke the entire
// queue in the same turn that frees a slot.
function fillDispatchWindow(): void {
  while (queued.length && (failed || pending.size < limits.pendingRequests)) {
    const { message, promise, bytes } = queued.shift()!
    queuedBytes -= bytes
    if (failed) {
      const reason = 'Cell failed before this request was dispatched'
      countRefusal(reason)
      const error = ctx.newError(reason)
      promise.reject(error)
      error.dispose()
      promise.dispose()
    } else {
      pending.set(message.id, promise)
      send(message)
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
  if (!outputLimitReported) {
    send({ type: 'omission', cellId: current, reason: detail })
    outputLimitReported = true
  }
  throw new Error(detail)
}
function recordTimerError(error: QuickJSHandle) {
  ctx.unwrapResult(ctx.callFunction(failTimerWrites, ctx.undefined)).dispose()
  recordError(error)
  if (!settled || unresolvedContinuations()) {
    throw new Error(diagnostic ?? 'Timer callback failed before the cell settled')
  }
}
function runReadyTimer(): boolean {
  const timer = timers.runReady()
  if (!timer) return false
  if (timer.error) recordTimerError(timer.error)
  pump()
  return true
}
function pump() {
  if (pumpScheduled) return
  pumpScheduled = true
  setTimeout(() => {
    pumpScheduled = false
    if (!running || waitStarted !== undefined) return
    try {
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
      if (watched.size) unresolvedContinuations()
      if (heapOverLimit()) throw new Error('Retained heap limit')
      if (performance.now() >= deadline) throw new Error('Cell computation limit')
      if (runtime.hasPendingJob()) { pump(); return }
      if (queued.length) {
        if (!failed) ctx.unwrapResult(ctx.callFunction(observeSelection, ctx.undefined)).dispose()
        fillDispatchWindow()
        if (runtime.hasPendingJob()) { pump(); return }
      }
      if (waitRevision !== undefined && pending.size > 0) {
        waitStarted = performance.now()
        send({ type: 'human-wait', cellId: current, revision: waitRevision })
        return
      }
      // The host callback observing the cell promise runs in a microtask after
      // this batch. It must see a completed cell before a detached timer can run.
      if (!settled && timers.hasPending() && executed > 0) { pump(); return }
      if (settled && pending.size === 0) {
        if (!selectedFlushed) {
          if (unresolvedContinuations() || timers.hasRunningCallbacks()) {
            if (runReadyTimer() || timers.hasPending()) return
            throw new Error('Unresolved guest continuation: runtime fenced; retained state discarded')
          }
          timers.disposeCell()
          selectedFlushed = true
          const result = ctx.callFunction(flushSelected, ctx.undefined,
            failed ? ctx.undefined : manualOutput ? ctx.false : ctx.true)
          if (result.error) {
            recordError(result.error)
          } else ctx.unwrapResult(result).dispose()
          // Serialization can run guest code. Recheck jobs, limits and the
          // continuation fence before releasing the current owner.
          if (heapOverLimit()) throw new Error('Retained heap limit')
          if (performance.now() >= deadline) throw new Error('Cell computation limit')
          if (runtime.hasPendingJob()) { pump(); return }
          if (pending.size > 0) return
        }
        if (unresolvedContinuations()) throw new Error('Unresolved guest continuation: runtime fenced; retained state discarded')
        running = false
        flushRefusals()
        send({ type: 'done', cellId: current, status: failed ? 'error' : 'ok', error: diagnostic })
        current = undefined
        return
      }
      // Outstanding bridge requests still drain after the body ends. They
      // cannot keep unrelated timers alive without a watched continuation.
      if (settled && !unresolvedContinuations() && !timers.hasRunningCallbacks()) timers.disposeCell()
      runReadyTimer()
    } catch (e) { fatal(String(e).slice(0, 2048)) }
  }, 0)
}
async function initialize(l: RuntimeLimits) {
  limits = l
  const module = await modulePromise
  runtime = module.newRuntime()
  runtime.setMemoryLimit(l.memoryBytes)
  runtime.setMaxStackSize(l.stackBytes)
  // The allocator limit alone does not account for every retained array resize
  // in this WASM build. Measure live guest storage as well, including across cells.
  runtime.setInterruptHandler(() => running && (performance.now() >= deadline || heapOverLimit()))
  runtime.removeModuleLoader()
  ctx = runtime.newContext()
  timers = installGuestTimers(ctx, pump)
  const watch = ctx.newFunction('__cmWatch', value => {
    const state = ctx.getPromiseState(value)
    if (state.type === 'fulfilled') {
      state.value.dispose()
      if (state.notAPromise) return { error: ctx.newError('Expected native promise') }
    } else if (state.type === 'rejected') state.error.dispose()
    if (watched.size >= 4096) {
      unresolvedContinuations()
      if (watched.size >= 4096) return { error: ctx.newError('Tracked promise limit') }
    }
    watched.add(value.dup())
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
    if (running && selectedFlushed) send({ type: 'omission', cellId: current, reason: boundRuntimeError(ctx.getString(reason)) })
  })
  ctx.setProp(ctx.global, '__cmOmission', omission); omission.dispose()
  const invalidInput = ctx.newFunction('__cmInvalidInput', () => countRefusal('Request input could not be serialized'))
  ctx.setProp(ctx.global, '__cmInvalidInput', invalidInput); invalidInput.dispose()
  const bridge = ctx.newFunction('__bridge', (kindHandle, dataHandle, stackHandle) => {
    try {
      if (!current || !running) throw new Error('No active cell')
      const kind = ctx.getString(kindHandle)
      const display = kind === 'console' || kind === 'selected'
      if (failed && !display) refuse('Cell had already failed')
      let text = ctx.getString(dataHandle)
      const implicit = kind === 'selected' && selectedFlushed
      const cap = implicit ? implicitBytes : limits.messageBytes
      const bytes = new TextEncoder().encode(text).length
      if (bytes > cap) {
        const reason = `${display ? 'Selected output' : 'Request'} exceeds the ${cap}-byte ${implicit ? 'implicit output' : 'bridge message'} limit`
        const detail = `${reason} (${bytes} serialized bytes). ${display ? 'Select a smaller result.' : 'Reduce the input.'}`
        if (!display) refuse(reason, detail)
        rejectOutput(detail)
      }
      encode(JSON.parse(text), cap)
      const stack = ctx.getString(stackHandle)
      // Stack strings are diagnostics only, never evidence of admission. A new
      // owner is admitted only after all guest promises and jobs have drained.
      const match = stack.match(/cell-([a-zA-Z0-9_-]+)\.js:(\d+)/)
      const line = match ? Number(match[2]) : undefined
      const sourceCellId = match?.[1]
      if (display) {
        if (kind === 'selected' && !selectedFlushed) manualOutput = true
        outputBytes += Math.max(64, bytes)
        const totalCap = implicit ? implicitBytes : limits.outputBytes
        if (outputBytes > totalCap) rejectOutput(`Cell output used ${outputBytes} bytes against the ${totalCap}-byte combined output and console budget (64 bytes minimum per emission). Select fewer or smaller results.`)
        if (implicit && bytes > limits.messageBytes) {
          let last: string | undefined
          for (const part of textFrames(text, limits.messageBytes)) {
            if (last) send({ type: 'selection-part', cellId: current, text: last })
            last = part
          }
          text = last!
        }
        send({ type: 'output', cellId: current, kind, text, line, sourceCellId, implicit })
        return ctx.undefined
      }
      if (kind === 'shell' && !hasBash) refuse('sh requires a granted Bash tool')
      if (kind === 'file' && !hasRead) refuse('file requires a granted Read tool')
      if (kind === 'edit' && !hasEdit) refuse('edit requires a granted Edit tool')
      if (kind === 'write' && !hasWrite) refuse('write requires a granted Write tool')
      if (kind !== 'tool' && kind !== 'discover' && kind !== 'shell' && kind !== 'file' && kind !== 'edit' && kind !== 'write') throw new Error('Unknown bridge request')
      if (selectedFlushed) throw new Error('No tool calls after cell completion')
      if (++requests > limits.totalRequests) refuse(`Cell limit of ${limits.totalRequests} request attempts reached`)
      const enqueue = queued.length > 0 || pending.size >= limits.pendingRequests
      if (enqueue && queuedBytes + bytes > queueBytes) {
        refuse(queueBytes ? 'The cell request queue is full. Submit smaller inputs or await an earlier result.'
          : `Cell limit of ${limits.pendingRequests} pending requests reached`)
      }
      const id = ++nextRequest
      const promise = ctx.newPromise()
      const message: Submission = { type: 'request', id, cellId: current, kind, text, line, sourceCellId }
      if (enqueue) {
        queuedBytes += bytes
        queued.push({ message, promise, bytes })
      } else {
        pending.set(id, promise)
        send(message)
      }
      return promise.handle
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
    const adopt = value => watch(NativePromise.resolve(value));
    define(globalThis, '__cmAdopt', { value: adopt });
    ${asyncIteration}
    const TrackedPromise = function Promise(executor) {
      if (!new.target) throw new TypeError('Promise requires new');
      return watch(new NativePromise(executor));
    };
    define(TrackedPromise, 'prototype', { value: NativePromise.prototype });
    define(NativePromise.prototype, 'constructor', { value: TrackedPromise, writable: false, configurable: false });
    define(NativePromise.prototype, 'then', { value: function(...args) { return watch(apply(nativeThen, this, args)); }, writable: false, configurable: false });
    for (const name of ['resolve', 'reject', 'all', 'allSettled', 'race', 'any']) {
      const fn = NativePromise[name];
      if (fn) define(TrackedPromise, name, { value: (...args) => watch(apply(fn, NativePromise, args)) });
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
    const beginCell = names => {
      pendingWrites = create(null); invalidatedDetail = ''; setNamedTools(parseNamed(names));
    };
    const track = declarations => {
      const enterNames = names => {
        for (let i = 0; i < names.length; i++) pendingWrites[names[i]] = true;
      };
      enterNames(declarations);
      const writes = {
        enter(...names) { enterNames(names); return names[0]; },
        done(name, value) { delete pendingWrites[name]; return value; },
        target(name, write) {
          return { set value(next) { pendingWrites[name] = true; write(next); delete pendingWrites[name]; } };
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
              if (name !== undefined) delete pendingWrites[name];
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
            let listed = '', remaining = 0;
            for (const name in pendingWrites) {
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
            if (listed || remaining) invalidatedDetail = '\\nNot set by this script: ' + listed +
              (remaining ? (listed ? ', and ' : '') + remaining + ' more' : '') + '.';
          } catch { failure(true); }
        }
      };
      failWrites = writes.fail;
      return writes;
    };
    const validate = (value, display = true, ancestors = [], depth = 0, field = 'value', copy = false) => {
      if (depth > 64) throw new ErrorType('JSON nesting limit');
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
      if (typeof value === 'number' && finite(value)) return value;
      if (typeof value !== 'object' || ancestors.includes(value)) throw new ErrorType('Non-JSON data at ' + field);
      const array = isArray(value), proto = getPrototype(value);
      if (!array && proto !== plainPrototype && proto !== null) {
        if (proto === NativePromise.prototype) throw new ErrorType('Promise at ' + field + '. Await it before selecting the result.');
        throw new ErrorType('Non-plain data at ' + field);
      }
      const next = [...ancestors, value];
      const out = copy ? (array ? completionArray() : create(null)) : undefined;
      if (copy && array) {
        const length = descriptor(value, 'length').value;
        if (length > ${l.messageBytes}) throw new ErrorType('Array exceeds the request limit');
        out.length = length;
      }
      for (const key of keys(value)) {
        if (array && key === 'length') continue;
        if (typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype') throw new ErrorType('Unsafe JSON key at ' + field + ': ' + asString(key));
        const d = descriptor(value, key);
        if (shellMethod(value, key, d)) continue;
        if (!completionHasOwn(d, 'value') || !d.enumerable) throw new ErrorType('Non-data property at ' + key);
        if (display && !array && d.value === undefined) continue;
        const item = validate(d.value, display, next, depth + 1, key, copy);
        if (copy) define(out, key, completionDescriptor(item));
      }
      return out;
    };
    delete globalThis.__bridge;
    let selected, selectedStack, serializingImplicit = false;
    const call = (kind, value, stack) => {
      if (serializingImplicit) throw new ErrorType('Tool and output calls are not available while selecting an implicit result');
      const display = kind === 'selected' || kind === 'console';
      if (!display) { checkSelection(); flushShell(); }
      let text;
      try { validate(value, display); text = stringify(value); } catch (error) {
        if (!display) invalidInput();
        throw error;
      }
      return bridge(kind, text, stack ?? new ErrorType().stack);
    };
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
    };
    define(globalThis, '__cellBindings', { value: (hasBash, hasRead, hasEdit, hasWrite) => {
      canBash = hasBash;
      canRead = hasRead;
      canEdit = hasEdit;
      canWrite = hasWrite;
      return {
        track, preflight, typeofName, sh: hasBash ? shellTag : undefined, $: hasBash ? dollarTag : undefined,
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
        const text = encodeCompletion(value, ${implicitBytes}, emit, false, ${l.messageBytes});
        if (emit && text !== undefined) bridge('selected', text, stack);
      } catch (error) {
        if (!isCompletionOmission(error)) { failWrites(); throw error; }
        if (emit) omitted('Final result omitted: ' + describe(error));
      } finally {
        serializingImplicit = false;
      }
    };
    return { beginCell, mergeNamedTools, failTimerWrites, flush, checkSelection, selectReturned, describe: describeFailure, parseResponse: JSON.parse };
  })()`)
  const helpers = ctx.unwrapResult(bootstrap)
  beginCell = ctx.getProp(helpers, 'beginCell')
  mergeNamedTools = ctx.getProp(helpers, 'mergeNamedTools')
  failTimerWrites = ctx.getProp(helpers, 'failTimerWrites')
  flushSelected = ctx.getProp(helpers, 'flush')
  observeSelection = ctx.getProp(helpers, 'checkSelection')
  selectReturned = ctx.getProp(helpers, 'selectReturned')
  parseResponse = ctx.getProp(helpers, 'parseResponse')
  describeError = ctx.getProp(helpers, 'describe')
  helpers.dispose()
}
function applyNamedToolUpdate(namesJson: string, remove: boolean): void {
  const names = ctx.newString(remove ? '{"add":[],"remove":' + namesJson + '}' : '{"add":' + namesJson + ',"remove":[]}')
  const update = ctx.unwrapResult(ctx.callFunction(parseResponse, ctx.undefined, names))
  names.dispose()
  ctx.unwrapResult(ctx.callFunction(mergeNamedTools, ctx.undefined, update)).dispose()
  update.dispose()
}
scope.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      queueBytes = data.queueBytes
      implicitBytes = data.implicitBytes
      await initialize(data.limits)
      send({ type: 'ready' })
      return
    }
    if (data.type === 'run') {
      let source: string
      try {
        hasBash = data.hasBash === true
        hasRead = data.hasRead === true
        hasEdit = data.hasEdit === true
        hasWrite = data.hasWrite === true
        source = transform(data.source, hasBash, hasRead, hasEdit, hasWrite)
      } catch (error) {
        // Parsing and profile validation run before guest state can change.
        send({ type: 'failure', cellId: data.cellId })
        send({ type: 'done', cellId: data.cellId, status: 'error', error: String(error).slice(0, 2048) })
        return
      }
      current = data.cellId
      deadline = performance.now() + limits.wallTimeMs
      waitRevision = undefined
      waitStarted = undefined
      manualOutput = false
      running = true; settled = false; selectedFlushed = false; failed = false; diagnostic = undefined; requests = 0; outputBytes = 0
      refusals.clear()
      outputLimitReported = false
      timers.beginCell()
      const names = ctx.newString(data.names)
      try { ctx.unwrapResult(ctx.callFunction(beginCell, ctx.undefined, names)).dispose() }
      finally { names.dispose() }
      const result = ctx.evalCode(source, `cell-${current}.js`, { type: 'global' })
      if (result.error) {
        if (performance.now() >= deadline || heapExceeded) {
          result.error.dispose()
          fatal(heapExceeded ? 'Retained heap limit' : 'Cell computation limit')
          return
        }
        recordError(result.error); settled = true
      } else {
        const handle = ctx.unwrapResult(result)
        ctx.unwrapResult(ctx.callFunction(observeSelection, ctx.undefined, handle)).dispose()
        void ctx.resolvePromise(handle).then(resolved => {
          if (resolved.error) recordError(resolved.error)
          else {
            const value = ctx.unwrapResult(resolved)
            const selected = ctx.callFunction(selectReturned, ctx.undefined, value)
            value.dispose()
            if (selected.error) recordError(selected.error)
            else ctx.unwrapResult(selected).dispose()
          }
          settled = true; pump()
        })
        handle.dispose()
      }
      pump()
    } else if (data.type === 'set-human-wait') {
      if (current !== data.cellId || !running) return
      if (data.waiting) {
        waitRevision = data.revision
      } else {
        waitRevision = undefined
        if (waitStarted !== undefined) deadline += performance.now() - waitStarted
        waitStarted = undefined
      }
      pump()
    } else if (data.type === 'response-part') {
      if (!pending.has(data.id)) throw new Error('Unexpected response fragment')
      const parts = responseParts.get(data.id) ?? []
      parts.push(data.text)
      responseParts.set(data.id, parts)
    } else if (data.type === 'named-removals') {
      if (!pending.has(data.id) || typeof data.names !== 'string') throw new Error('Unexpected tool declaration removal')
      applyNamedToolUpdate(data.names, true)
    } else if (data.type === 'response') {
      const promise = pending.get(data.id)
      if (!promise) return
      pending.delete(data.id)
      const rejected = typeof data.error === 'string'
      const parts = responseParts.get(data.id)
      responseParts.delete(data.id)
      if (!rejected && typeof data.names === 'string') applyNamedToolUpdate(data.names, false)
      const text = rejected ? undefined : ctx.newString(parts ? parts.join('') + data.text : data.text)
      const value = text ? ctx.unwrapResult(ctx.callFunction(parseResponse, ctx.undefined, text)) : ctx.newError(data.error)
      text?.dispose()
      if (rejected) promise.reject(value)
      else promise.resolve(value)
      value.dispose(); promise.dispose(); pump()
    }
  } catch (e) { fatal(String(e).slice(0, 2048)) }
}
