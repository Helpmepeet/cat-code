import { expect, test } from 'bun:test'
import { createRuntime, type JsonValue, type RuntimeRequest } from './index'

function timerHarness(wallTimeMs = 3000) {
  const runtime = createRuntime({ limits: { wallTimeMs } })
  const out: JsonValue[] = []
  const requests: RuntimeRequest[] = []
  const run = (cellId: string, source: string) => runtime.run({
    cellId, source, signal: new AbortController().signal,
    dispatch: async request => { requests.push(request); return request.payload },
    onOutput: output => out.push(output.value),
  })
  return { runtime, run, out, requests }
}

test('sleep and timers settle nested selected promises in their owner cell', async () => {
  const h = timerHarness()
  try {
    expect(await h.run('selected-timer', `
      await sleep(1);
      return {
        values: [new Promise(resolve => setTimeout(resolve, 2, 7)), sleep(3).then(() => 'awake')],
        request: new Promise(resolve => setTimeout(() => resolve(tools.call('timer request')), 1)),
      };
    `)).toMatchObject({ status: 'ok' })
    expect(h.out).toEqual([{ values: [7, 'awake'], request: 'timer request' }])
    expect(h.requests.map(({ cellId, payload }) => [cellId, payload])).toEqual([['selected-timer', 'timer request']])
  } finally { h.runtime.dispose() }
})

test('intervals recur only while registered and both clear APIs accept timer IDs', async () => {
  const h = timerHarness()
  try {
    expect(await h.run('interval', `
      const cancelled = setTimeout(() => tools.call('cancelled'), 0);
      clearInterval(cancelled);
      let ticks = 0;
      const count = await new Promise(resolve => {
        const id = setInterval(() => {
          if (++ticks === 3) { clearTimeout(id); resolve(ticks); }
        }, 1);
      });
      await sleep(4);
      return [count, ticks];
    `)).toMatchObject({ status: 'ok' })
    expect(h.out).toEqual([[3, 3]])
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('detached and failed timer callbacks cannot act in a later cell', async () => {
  const h = timerHarness()
  try {
    expect(await h.run('detached', `
      const old = setTimeout(() => tools.call('old timeout'), 20);
      setInterval(() => tools.call('old interval'), 20);
      setTimeout(() => tools.call('zero-delay detached'), 0);
      return 'finished';
    `)).toMatchObject({ status: 'ok' })
    expect(await h.run('failed', `
      setTimeout(() => tools.call('after failure'), 20);
      throw Error('stop now');
    `)).toMatchObject({ status: 'error', error: 'stop now' })
    expect(await h.run('next', `
      const own = new Promise(resolve => setTimeout(resolve, 25, 'new timer'));
      clearTimeout(old);
      return own;
    `)).toMatchObject({ status: 'ok' })
    expect(h.out).toEqual(['finished', 'new timer'])
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('timer callback failure revokes pending timers and fences a suspended cell', async () => {
  const h = timerHarness()
  try {
    expect(await h.run('timer-error', `
      setTimeout(() => { throw Error('timer failed'); }, 0);
      setTimeout(() => tools.call('should never run'), 25);
      await sleep(25);
    `)).toMatchObject({ status: 'limit', error: expect.stringContaining('timer failed') })
    expect(await h.run('later', 'return 1;')).toMatchObject({ status: 'disposed' })
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('async timer rejection fences the next queued guest job and revokes other timers', async () => {
  const h = timerHarness()
  try {
    expect(await h.run('rejected-callback', `
      setTimeout(async () => {
        await sleep(2);
        Promise.resolve().then(() => tools.call('queued after throw'));
        throw Error('async timer failed');
      }, 0);
      setTimeout(() => tools.call('other timer'), 100);
      await sleep(100);
    `)).toMatchObject({ status: 'limit', error: expect.stringContaining('async timer failed') })
    expect(await h.run('after-rejection', 'return 1;')).toMatchObject({ status: 'disposed' })
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('an async timer rejection after selected work settles returns a recoverable cell error', async () => {
  const h = timerHarness()
  try {
    expect(await h.run('drained-rejection', `
      let resolve;
      const result = new Promise(done => { resolve = done; });
      setTimeout(async () => {
        await sleep(2);
        resolve('do not select');
        throw Error('async callback rejected');
      }, 0);
      return result;
    `)).toMatchObject({ status: 'error', error: 'async callback rejected' })
    expect(h.out).toEqual([])
    expect(await h.run('next-clean-cell', 'return "ready";')).toMatchObject({ status: 'ok' })
    expect(h.out).toEqual(['ready'])
  } finally { h.runtime.dispose() }
})

test('a detached timer cannot add work while an unawaited tool request drains', async () => {
  const runtime = createRuntime()
  const requests: JsonValue[] = []
  try {
    expect(await runtime.run({
      cellId: 'drain-with-timer', signal: new AbortController().signal,
      source: `tools.call('initial'); setTimeout(() => tools.call('detached'), 0); return 'finished';`,
      dispatch: async request => {
        requests.push(request.payload)
        await Bun.sleep(25)
        return null
      },
    })).toMatchObject({ status: 'ok' })
    expect(requests).toEqual(['initial'])
  } finally { runtime.dispose() }
})

test('timers that become ready during a human wait run in readiness order after resume', async () => {
  const runtime = createRuntime({ limits: { wallTimeMs: 3000 } })
  const events: string[] = []
  let release: (() => void) | undefined
  try {
    expect(await runtime.run({
      cellId: 'human-wait-timer', signal: new AbortController().signal,
      source: `
        setTimeout(() => tools.call('slow timer'), 100);
        setTimeout(() => tools.call('fast timer'), 40);
        await tools.call('pause');
      `,
      dispatch: async request => {
        events.push(String(request.payload))
        if (request.payload === 'pause') {
          await new Promise<void>(resolve => {
            release = resolve
            runtime.setHumanWait('human-wait-timer', true)
          })
        } else if (request.payload === 'slow timer') release?.()
        return null
      },
      onHumanWaitChange(waiting) {
        if (!waiting) return
        events.push('waiting')
        setTimeout(() => {
          events.push('resuming')
          runtime.setHumanWait('human-wait-timer', false)
        }, 150)
      },
    })).toMatchObject({ status: 'ok' })
    expect(events).toEqual(['pause', 'waiting', 'resuming', 'fast timer', 'slow timer'])
  } finally { runtime.dispose() }
})

test('timer limits and deadlines bound delayed continuation work', async () => {
  const h = timerHarness(500)
  try {
    expect(await h.run('timer-limit', `
      for (let i = 0; i < 64; i++) setTimeout(() => {}, 1000);
      setInterval(() => {}, 1000);
    `)).toMatchObject({ status: 'error', error: 'Cell timer limit reached' })
    expect(await h.run('invalid-delay', 'return sleep(Infinity);')).toMatchObject({
      status: 'error', error: expect.stringContaining('Timer delay must be between'),
    })
    expect(await h.run('registration-limit', `
      for (let i = 0; i <= 4096; i++) clearTimeout(setTimeout(() => {}, 1000));
    `)).toMatchObject({ status: 'error', error: 'Cell timer limit reached' })
    expect(await h.run('deadline', `
      setTimeout(() => tools.call('after deadline'), 1000);
      return sleep(1000);
    `)).toMatchObject({ status: 'limit' })
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('aborting a cell awaiting sleep cancels all timer callbacks', async () => {
  const runtime = createRuntime({ limits: { wallTimeMs: 3000 } })
  const controller = new AbortController()
  let requests = 0
  try {
    expect(await runtime.run({
      cellId: 'abort-timer', signal: controller.signal,
      source: `setInterval(() => tools.call('late'), 50); output('armed'); await sleep(1000);`,
      onOutput: () => controller.abort(),
      dispatch: async () => { requests++; return null },
    })).toMatchObject({ status: 'cancelled' })
    expect(await runtime.run({
      cellId: 'after-abort', source: 'return 1;', signal: new AbortController().signal, dispatch: async () => null,
    })).toMatchObject({ status: 'disposed' })
    expect(requests).toBe(0)
  } finally { runtime.dispose() }
})

test('base64 supports Latin-1, ASCII whitespace and forgiving padding', async () => {
  const h = timerHarness()
  try {
    expect(await h.run('base64', String.raw`
      return [btoa('a\x00\xff'), atob('YQD/'), atob(' \tYQ\n==\r'), atob('YQ'), btoa(''), atob('')];
    `)).toMatchObject({ status: 'ok' })
    expect(h.out).toEqual([['YQD/', 'a\x00\xff', 'a', 'a', '', '']])
    expect(await h.run('unicode', 'return btoa("🐈");')).toMatchObject({ status: 'error', error: expect.stringContaining('Latin-1') })
    for (const [i, invalid] of ['A', 'YQ=', 'YQ===', 'Y=Q=', 'YQ\v=='].entries()) {
      expect(await h.run(`padding-${i}`, `return atob(${JSON.stringify(invalid)});`)).toMatchObject({
        status: 'error', error: expect.stringContaining('Invalid base64 text'),
      })
    }
  } finally { h.runtime.dispose() }
})
