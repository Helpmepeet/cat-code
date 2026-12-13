import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten'

const MAX_PENDING_TIMERS = 64
const MAX_TIMERS_PER_CELL = 4096
const MAX_TIMER_DELAY_MS = 2 * 60 * 60_000

type Timer = {
  callback: QuickJSHandle
  delay: number
  repeat: boolean
  wake?: ReturnType<typeof setTimeout>
}

export function installGuestTimers(ctx: QuickJSContext, wakeWorker: () => void) {
  // A fresh owner object for each admission fences even an already queued host
  // wakeup. A host timer marks readiness, and only the worker pump runs JS.
  let owner: { timers: Map<number, Timer>; ready: Set<number>; callbacks: Set<QuickJSHandle>; registrations: number } | undefined
  let next = 0
  const arm = (active: NonNullable<typeof owner>, id: number, timer: Timer) => {
    timer.wake = setTimeout(() => {
      if (active.timers.get(id) !== timer) return
      timer.wake = undefined
      active.ready.add(id)
      wakeWorker()
    }, timer.delay)
  }
  const drop = (active: NonNullable<typeof owner>, id: number, timer: Timer) => {
    active.timers.delete(id)
    active.ready.delete(id)
    clearTimeout(timer.wake)
    timer.callback.dispose()
  }
  const schedule = ctx.newFunction('__cmScheduleTimer', (callback, milliseconds, interval) => {
    if (!owner) return { error: ctx.newError('No active cell for timers') }
    const delay = ctx.getNumber(milliseconds)
    if (!Number.isSafeInteger(delay) || delay < 0 || delay > MAX_TIMER_DELAY_MS) {
      return { error: ctx.newError(`Timer delay must be between 0 and ${MAX_TIMER_DELAY_MS} ms`) }
    }
    if (owner.timers.size >= MAX_PENDING_TIMERS || owner.registrations >= MAX_TIMERS_PER_CELL) {
      return { error: ctx.newError('Cell timer limit reached') }
    }
    const id = ++next
    owner.registrations++
    const timer: Timer = { callback: callback.dup(), delay, repeat: ctx.eq(interval, ctx.true) }
    owner.timers.set(id, timer)
    arm(owner, id, timer)
    return ctx.newNumber(id)
  })
  const clear = ctx.newFunction('__cmClearTimer', idHandle => {
    if (!owner) return
    const id = ctx.getNumber(idHandle)
    const timer = owner.timers.get(id)
    if (timer) drop(owner, id, timer)
  })
  ctx.setProp(ctx.global, '__cmScheduleTimer', schedule)
  ctx.setProp(ctx.global, '__cmClearTimer', clear)
  schedule.dispose(); clear.dispose()

  function discard(active: typeof owner) {
    if (!active) return
    for (const [id, timer] of active.timers) drop(active, id, timer)
    for (const callback of active.callbacks) callback.dispose()
  }
  function disposeCell() {
    discard(owner)
    owner = undefined
  }
  return {
    beginCell() {
      disposeCell()
      owner = { timers: new Map(), ready: new Set(), callbacks: new Set(), registrations: 0 }
    },
    park() {
      const parked = owner
      owner = undefined
      return {
        ready: () => Boolean(parked?.ready.size),
        discard: () => discard(parked),
        restore() { owner = parked },
      }
    },
    disposeCell,
    hasPending: () => Boolean(owner?.timers.size),
    hasRunningCallbacks: () => Boolean(owner?.callbacks.size),
    pollCallbackError(): QuickJSHandle | undefined {
      if (!owner) return
      for (const callback of owner.callbacks) {
        const state = ctx.getPromiseState(callback)
        if (state.type === 'pending') continue
        owner.callbacks.delete(callback)
        callback.dispose()
        if (state.type === 'rejected') return state.error
        state.value.dispose()
      }
    },
    runReady(): { error?: QuickJSHandle } | undefined {
      const active = owner
      if (!active) return
      // Preserve readiness order when several host timers expire during a pause.
      for (const id of active.ready) {
        active.ready.delete(id)
        const timer = active.timers.get(id)!
        const callback = timer.callback.dup()
        if (!timer.repeat) drop(active, id, timer)
        const result = (() => {
          try { return ctx.callFunction(callback, ctx.undefined) }
          finally { callback.dispose() }
        })()
        if (result.error) return { error: result.error }
        const value = result.unwrap()
        if (active !== owner) { value.dispose(); return {} }
        const state = ctx.getPromiseState(value)
        if (state.type === 'pending') {
          if (active.callbacks.size >= MAX_PENDING_TIMERS) {
            value.dispose()
            return { error: ctx.newError('Cell timer callback limit reached') }
          }
          active.callbacks.add(value)
        } else {
          value.dispose()
          if (state.type === 'rejected') return { error: state.error }
          if (!state.notAPromise) state.value.dispose()
        }
        if (timer.repeat && active === owner && active.timers.get(id) === timer) arm(active, id, timer)
        return {}
      }
    },
  }
}

export const guestTimers = String.raw`
    const scheduleTimer = __cmScheduleTimer, clearTimer = __cmClearTimer;
    delete globalThis.__cmScheduleTimer; delete globalThis.__cmClearTimer;
    const toTimerNumber = Number, floorTimer = Math.floor, finiteTimer = Number.isFinite;
    const timerDelay = value => {
      const ms = toTimerNumber(value);
      return ms <= 0 || ms !== ms ? 0 : floorTimer(ms);
    };
    const addTimer = repeat => (handler, delay = 0, ...args) => {
      if (typeof handler !== 'function') throw new TypeErrorType('Timer callback must be a function');
      return scheduleTimer(() => apply(handler, notebook, args), timerDelay(delay), repeat);
    };
    const failTimerWrites = () => failWrites?.();
    const removeTimer = (timer = 0) => {
      const id = toTimerNumber(timer);
      if (finiteTimer(id)) clearTimer(id);
    };
    const sleep = (delay = 0) => watch(externalWait(new NativePromise(resolve => {
      scheduleTimer(resolve, timerDelay(delay), false);
    })));

    const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const charCode = String.prototype.charCodeAt, findChar = String.prototype.indexOf;
    const fromCode = String.fromCharCode, joinBase64 = Array.prototype.join;
    const base64Text = () => {
      const chunks = create(null);
      let count = 0, chunk = '';
      return {
        append(text) {
          chunk += text;
          if (chunk.length >= 4096) { chunks[count++] = chunk; chunk = ''; }
        },
        finish() {
          chunks[count++] = chunk;
          chunks.length = count;
          return apply(joinBase64, chunks, ['']);
        }
      };
    };
    const binaryToBase64 = function btoa(value) {
      if (arguments.length === 0 || typeof value === 'symbol') throw new TypeErrorType('btoa expects a string');
      const input = asString(value), output = base64Text();
      for (let i = 0; i < input.length; i += 3) {
        const first = apply(charCode, input, [i]);
        const second = i + 1 < input.length ? apply(charCode, input, [i + 1]) : 0;
        const third = i + 2 < input.length ? apply(charCode, input, [i + 2]) : 0;
        if (first > 255 || second > 255 || third > 255) throw new TypeErrorType('btoa expects Latin-1 characters');
        output.append(base64Alphabet[first >> 2] + base64Alphabet[((first & 3) << 4) | (second >> 4)]
          + (i + 1 < input.length ? base64Alphabet[((second & 15) << 2) | (third >> 6)] : '=')
          + (i + 2 < input.length ? base64Alphabet[third & 63] : '='));
      }
      return output.finish();
    };
    const base64ToBinary = function atob(value) {
      if (arguments.length === 0 || typeof value === 'symbol') throw new TypeErrorType('atob expects a string');
      const input = asString(value), output = base64Text();
      let bits = 0, partial = 0, digits = 0, padding = 0;
      for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') continue;
        if (ch === '=') { padding++; continue; }
        const index = apply(findChar, base64Alphabet, [ch]);
        if (padding || index < 0) throw new TypeErrorType('Invalid base64 text');
        digits++;
        partial = (partial << 6) | index;
        bits += 6;
        if (bits >= 8) { bits -= 8; output.append(fromCode((partial >> bits) & 255)); }
      }
      if (digits % 4 === 1 || padding > 2 || (padding && (digits + padding) % 4 !== 0)) {
        throw new TypeErrorType('Invalid base64 text');
      }
      return output.finish();
    };
    const timeout = addTimer(false), interval = addTimer(true);
    shortcut('setTimeout', () => timeout);
    shortcut('setInterval', () => interval);
    shortcut('clearTimeout', () => removeTimer);
    shortcut('clearInterval', () => removeTimer);
    shortcut('sleep', () => sleep);
    shortcut('atob', () => base64ToBinary);
    shortcut('btoa', () => binaryToBase64);
`
