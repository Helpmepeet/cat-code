import { newQuickJSWASMModule, type QuickJSDeferredPromise, type QuickJSHandle } from 'quickjs-emscripten'
import variant from '@jitl/quickjs-singlefile-cjs-release-sync'
import { boundRuntimeError, encode, type RuntimeLimits } from './protocol'
import { transform } from './transform'

const scope = globalThis as unknown as { postMessage(v: unknown): void; onmessage: (e: MessageEvent) => void }
const modulePromise = newQuickJSWASMModule(variant)
let runtime: ReturnType<Awaited<typeof modulePromise>['newRuntime']>
let ctx: ReturnType<typeof runtime.newContext>
let beginCell: QuickJSHandle
let flushSelected: QuickJSHandle
let describeError: QuickJSHandle
let limits: RuntimeLimits
let current: string | undefined
let hasBash = false
let hasRead = false
let hasEdit = false
let deadline = 0
let waitRevision: number | undefined
let waitStarted: number | undefined
let nextRequest = 0
let requests = 0
let outputBytes = 0
const pending = new Map<number, QuickJSDeferredPromise>()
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
function fatal(error: string) {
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
function pump() {
  if (pumpScheduled) return
  pumpScheduled = true
  setTimeout(() => {
    pumpScheduled = false
    if (!running || waitStarted !== undefined) return
    try {
      const result = runtime.executePendingJobs(64)
      if (result.error) { result.error.dispose(); throw new Error('Guest microtask failed') }
      if (heapOverLimit()) throw new Error('Retained heap limit')
      if (performance.now() >= deadline) throw new Error('Cell computation limit')
      if (runtime.hasPendingJob()) { pump(); return }
      if (waitRevision !== undefined && pending.size > 0) {
        waitStarted = performance.now()
        send({ type: 'human-wait', cellId: current, revision: waitRevision })
        return
      }
      if (settled && pending.size === 0) {
        if (!selectedFlushed) {
          if (unresolvedContinuations()) throw new Error('Unresolved guest continuation: runtime fenced; retained state discarded')
          selectedFlushed = true
          const result = ctx.callFunction(flushSelected, ctx.undefined,
            !failed && outputBytes === 0 ? ctx.true : ctx.false)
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
      }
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
      const text = ctx.getString(dataHandle)
      const bytes = new TextEncoder().encode(text).length
      if (bytes > limits.messageBytes) {
        const reason = `${display ? 'Selected output' : 'Request'} exceeds the ${limits.messageBytes}-byte bridge message limit`
        const detail = `${reason} (${bytes} serialized bytes). ${display ? 'Select a smaller result.' : 'Reduce the input.'}`
        if (!display) refuse(reason, detail)
        rejectOutput(detail)
      }
      encode(JSON.parse(text), limits.messageBytes)
      const stack = ctx.getString(stackHandle)
      // Stack strings are diagnostics only, never evidence of admission. A new
      // owner is admitted only after all guest promises and jobs have drained.
      const match = stack.match(/cell-([a-zA-Z0-9_-]+)\.js:(\d+)/)
      const line = match ? Number(match[2]) : undefined
      const sourceCellId = match?.[1]
      if (display) {
        outputBytes += Math.max(64, bytes)
        if (outputBytes > limits.outputBytes) rejectOutput(`Cell output used ${outputBytes} bytes against the ${limits.outputBytes}-byte combined output and console budget (64 bytes minimum per emission). Select fewer or smaller results.`)
        send({ type: 'output', cellId: current, kind, text, line, sourceCellId })
        return ctx.undefined
      }
      if (kind === 'shell' && !hasBash) refuse('sh requires a granted Bash tool')
      if (kind === 'file' && !hasRead) refuse('file requires a granted Read tool')
      if (kind === 'edit' && !hasEdit) refuse('edit requires a granted Edit tool')
      if (kind !== 'tool' && kind !== 'discover' && kind !== 'shell' && kind !== 'file' && kind !== 'edit') throw new Error('Unknown bridge request')
      if (selectedFlushed) throw new Error('No tool calls after cell completion')
      if (++requests > limits.totalRequests) refuse(`Cell limit of ${limits.totalRequests} request attempts reached`)
      if (pending.size >= limits.pendingRequests) refuse(`Cell limit of ${limits.pendingRequests} pending requests reached`)
      const id = ++nextRequest
      const promise = ctx.newPromise()
      pending.set(id, promise)
      send({ type: 'request', id, cellId: current, kind, text, line, sourceCellId })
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
    const describe = value => {
      if (value === null) return 'Script threw null';
      let message = value;
      if (typeof value === 'object' || typeof value === 'function') {
        message = descriptor(value, 'message')?.value;
      } else if (typeof value !== 'string') {
        return 'Script threw ' + asString(value);
      }
      return (typeof message === 'string' && apply(trim, message, [])) || 'Guest exception without a message';
    };
    // The active cell owns these entries even when it calls a function retained
    // from a previous cell. Guest code only runs for one owner at a time.
    const create = Object.create, box = Object, get = Reflect.get, set = Reflect.set, TypeErrorType = TypeError;
    let pendingWrites = create(null);
    const beginCell = () => { pendingWrites = create(null); };
    const track = declarations => {
      const enterNames = names => {
        for (let i = 0; i < names.length; i++) pendingWrites[names[i]] = true;
      };
      enterNames(declarations);
      return {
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
            for (const name in pendingWrites) {
              const enumerable = descriptor(notebook, name)?.enumerable ?? true;
              define(notebook, name, { configurable: true, enumerable,
                get() { throw new ErrorType('Unfinished assignment to ' + name + '. Assign a new value before reading it.'); },
                set(value) { define(notebook, name, { value, writable: true, configurable: true, enumerable }); }
              });
            }
          } catch { failure(true); }
        }
      };
    };
    const validate = (value, display = true, ancestors = [], depth = 0, field = 'value') => {
      if (depth > 64) throw new ErrorType('JSON nesting limit');
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
      if (typeof value === 'number' && finite(value)) return;
      if (typeof value !== 'object' || ancestors.includes(value)) throw new ErrorType('Non-JSON data at ' + field);
      const array = isArray(value), proto = getPrototype(value);
      if (!array && proto !== plainPrototype && proto !== null) {
        if (proto === NativePromise.prototype) throw new ErrorType('Promise at ' + field + '. Await it before selecting the result.');
        throw new ErrorType('Non-plain data at ' + field);
      }
      const next = [...ancestors, value];
      for (const key of keys(value)) {
        if (array && key === 'length') continue;
        if (typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype') throw new ErrorType('Unsafe JSON key at ' + field + ': ' + asString(key));
        const d = descriptor(value, key);
        if (!('value' in d) || !d.enumerable) throw new ErrorType('Non-data property at ' + key);
        if (display && !array && d.value === undefined) continue;
        validate(d.value, display, next, depth + 1, key);
      }
    };
    delete globalThis.__bridge;
    let selected, selectedStack, serializingImplicit = false;
    const call = (kind, value) => {
      if (serializingImplicit) throw new ErrorType('Tool and output calls are not available while selecting an implicit result');
      const display = kind === 'selected' || kind === 'console';
      let text;
      try { validate(value, display); text = stringify(value); } catch (error) {
        if (!display) invalidInput();
        throw error;
      }
      return bridge(kind, text, new ErrorType().stack);
    };
    const runShell = async (strings, values) => {
      let request;
      try {
        request = { literals: strings?.raw, values };
        validate(request, false);
      } catch {
        invalidInput();
        return { isError: true, content: 'Use sh as a tagged template with strings, finite numbers, or nonempty arrays of those values.' };
      }
      try { return await call('shell', request); } catch (error) {
        return { isError: true, content: typeof error?.message === 'string' ? error.message : 'Shell request failed' };
      }
    };
    const shellTag = (strings, ...values) => {
      let text, unavailable;
      const result = watch((async () => {
        const response = await runShell(strings, values);
        // Capture the delivery verdict before exposing the mutable full result.
        if (response.isError === false && response.dataComplete === true && typeof response.data?.stdout === 'string') {
          text = response.data.stdout;
        } else {
          unavailable = response.textUnavailable ||
            (typeof response.content === 'string' && apply(trim, response.content, []) ? response.content : 'Complete shell output is unavailable.');
        }
        return response;
      })());
      define(result, 'text', { value: () => watch((async () => {
        await result;
        if (unavailable !== undefined) throw new ErrorType(unavailable);
        return text;
      })()) });
      return result;
    };
    const readFile = path => ({ text: () => call('file', { path }) });
    const editFile = (path, oldString, newString) => call('edit', { path, oldString, newString });
    let canRead = false, canEdit = false;
    // A guest assignment still creates an ordinary persistent notebook name.
    const shortcut = (name, get) => define(notebook, name, {
      configurable: true, get,
      set(value) { define(notebook, name, { value, writable: true, configurable: true, enumerable: true }); },
    });
    shortcut('file', () => canRead ? readFile : undefined);
    shortcut('edit', () => canEdit ? editFile : undefined);
    define(globalThis, '__cellBindings', { value: (hasBash, hasRead, hasEdit) => {
      canRead = hasRead;
      canEdit = hasEdit;
      return {
        track, sh: hasBash ? shellTag : undefined,
        tools: Object.freeze({ call: value => call('tool', value), discover: value => call('discover', value) }),
        output: value => call('selected', value),
        console: Object.freeze({ log: (...args) => call('console', args), warn: (...args) => call('console', args), error: (...args) => call('console', args) }),
        __cmSelect: value => { selected = value; selectedStack = value === undefined ? undefined : new ErrorType().stack; }
      };
    } });
    const flush = emit => {
      const value = selected, stack = selectedStack;
      selected = selectedStack = undefined;
      if (!emit || value === undefined) return;
      // A completion is optional: promises and other non-JSON values
      // were previously ignored and must not turn into cell failures.
      // Proxy traps and toJSON can run during serialization. Selecting a
      // result must not cause a new bridge call from that guest code.
      serializingImplicit = true;
      try {
        let text;
        try { validate(value); text = stringify(value); } catch (error) {
          let reason = 'Value could not be displayed';
          try { reason = describe(error); } catch {}
          omitted('Final result omitted: ' + reason);
          return;
        }
        if (text !== undefined) return bridge('selected', text, stack);
        omitted('Final result omitted: value serialized to undefined.');
      } finally {
        serializingImplicit = false;
      }
    };
    return { beginCell, flush, describe };
  })()`)
  const helpers = ctx.unwrapResult(bootstrap)
  beginCell = ctx.getProp(helpers, 'beginCell')
  flushSelected = ctx.getProp(helpers, 'flush')
  describeError = ctx.getProp(helpers, 'describe')
  helpers.dispose()
}
scope.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') { await initialize(data.limits); send({ type: 'ready' }); return }
    if (data.type === 'run') {
      let source: string
      try {
        hasBash = data.hasBash === true
        hasRead = data.hasRead === true
        hasEdit = data.hasEdit === true
        source = transform(data.source, hasBash, hasRead, hasEdit)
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
      running = true; settled = false; selectedFlushed = false; failed = false; diagnostic = undefined; requests = 0; outputBytes = 0
      refusals.clear()
      outputLimitReported = false
      ctx.unwrapResult(ctx.callFunction(beginCell, ctx.undefined)).dispose()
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
        void ctx.resolvePromise(handle).then(resolved => {
          if (resolved.error) recordError(resolved.error)
          else ctx.unwrapResult(resolved).dispose()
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
    } else if (data.type === 'response') {
      const promise = pending.get(data.id)
      if (!promise) return
      pending.delete(data.id)
      const rejected = typeof data.error === 'string'
      const value = rejected ? ctx.newError(data.error) : ctx.unwrapResult(ctx.evalCode(`JSON.parse(${JSON.stringify(data.text)})`))
      if (rejected) promise.reject(value)
      else promise.resolve(value)
      value.dispose(); promise.dispose(); pump()
    }
  } catch (e) { fatal(String(e).slice(0, 2048)) }
}
