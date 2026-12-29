import { expect, test } from 'bun:test'
import { createRuntime } from './index'
import { RuntimeRequestError, type JsonValue, type RuntimeRequest } from './protocol'

function completionHarness() {
  const runtime = createRuntime()
  const selected: JsonValue[] = []
  const requests: RuntimeRequest[] = []
  const omissions: string[] = []
  const run = (source: string, cellId = 'completion') => runtime.run({
    cellId, source, signal: new AbortController().signal,
    dispatch: async request => {
      requests.push(request)
      if (request.payload === 'denied') throw new RuntimeRequestError('Tool permission was denied')
      return { answer: 42 }
    },
    onOutput(output) { if (output.kind === 'selected') selected.push(output.value) },
    onOmission(reason) { omissions.push(reason) },
  })
  return { runtime, run, selected, requests, omissions }
}

test('top-level await and return select data while nested function returns stay native', async () => {
  const h = completionHarness()
  try {
    expect(await h.run(`
      "use strict";
      function identity(x) { return x; }
      async function helper() { return tools.call('answer'); }
      const seed = await Promise.resolve(7);
      if (seed > 1) return { seed: identity(seed), answers: [helper(), { second: Promise.resolve(9) }] };
      await tools.call('unreachable');
    `)).toMatchObject({ status: 'ok' })
    expect(h.selected).toEqual([{ seed: 7, answers: [{ answer: 42 }, { second: 9 }] }])
    expect(h.requests.map(request => request.payload)).toEqual(['answer'])
  } finally { h.runtime.dispose() }
})

test('finally can override a pending return, including bare return and caught throw', async () => {
  const h = completionHarness()
  try {
    expect((await h.run('try { return 1; } finally { return 2; }')).status).toBe('ok')
    expect((await h.run('try { return 3; } finally { return; }', 'bare')).status).toBe('ok')
    expect((await h.run('try { try { return 4; } finally { throw Error("caught"); } } catch {}', 'caught')).status).toBe('ok')
    expect((await h.run('try { return 5; } finally { await Promise.resolve(); }', 'await')).status).toBe('ok')
    expect(h.selected).toEqual([2, 5])
  } finally { h.runtime.dispose() }
})

test('rejections in selected promises reach the cell error even with explicit output', async () => {
  const h = completionHarness()
  try {
    expect(await h.run('return { bad: [tools.call("denied")] };')).toMatchObject({
      status: 'error', error: 'Tool permission was denied',
    })
    expect(await h.run('output("kept"); Promise.reject(Error("selected rejection"));', 'manual')).toMatchObject({
      status: 'error', error: 'selected rejection',
    })
    expect(await h.run('output("sparse"); const xs = []; xs[1000000] = Promise.reject(Error("sparse rejection")); return xs;', 'sparse')).toMatchObject({
      status: 'error', error: 'sparse rejection',
    })
    expect((await h.run('output("summary"); "x".repeat(300000);', 'summary')).status).toBe('ok')
    expect((await h.run('return "next cell";', 'recovery')).status).toBe('ok')
    expect(h.selected).toEqual(['kept', 'sparse', 'summary', 'next cell'])
  } finally { h.runtime.dispose() }
})

test('a selected rejection invalidates unfinished assignments before the next cell', async () => {
  const h = completionHarness()
  try {
    expect((await h.run('let dest = "old"; const getDest = () => dest;')).status).toBe('ok')
    expect(await h.run(`
      try { dest = await Promise.reject(Error('incomplete update')); } catch {}
      return { result: Promise.reject(Error('selected failure')) };
    `, 'pending-write')).toMatchObject({ status: 'error', error: 'selected failure\nNot set by this script: dest.' })
    expect(await h.run('return tools.call(getDest());', 'stale')).toMatchObject({
      status: 'error', error: expect.stringContaining('Unfinished assignment to dest'),
    })
    expect((await h.run('dest = "new"; return getDest();', 'repaired')).status).toBe('ok')
    expect(h.requests).toEqual([])
    expect(h.selected).toEqual(['new'])
  } finally { h.runtime.dispose() }
})

test('completion snapshots common values and never invokes guest coercion hooks', async () => {
  const h = completionHarness()
  try {
    expect((await h.run(`
      const value = Promise.resolve({safe: true});
      Object.defineProperty(value, 'then', { get() { return tools.call('promise getter'); } });
      Object.defineProperty(value, 'constructor', { get() { return tools.call('promise species'); } });
      const date = new Date('2026-12-12T00:00:00Z');
      date.toISOString = () => tools.call('date override');
      Object.prototype.toJSON = () => tools.call('inherited toJSON');
      Array.prototype.toJSON = () => tools.call('array toJSON');
      return {
        big: 152n, date, map: new Map([['x', value]]), set: new Set([1, 2]),
        list: [, undefined, Infinity, Symbol('optional')],
        then() { return tools.call('thenable'); },
        toJSON() { return tools.call('own toJSON'); },
      };
    `)).status).toBe('ok')
    expect(h.selected).toEqual([{
      big: '152n', date: '2026-12-12T00:00:00.000Z', map: [['x', { safe: true }]],
      set: [1, 2], list: [null, null, 'Infinity', 'Symbol(optional)'],
    }])
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('a handled rejection can be displayed as structured error data', async () => {
  const h = completionHarness()
  try {
    expect((await h.run(`
      class ExampleError extends Error {}
      const error = new ExampleError('exit 1');
      error.name = 'ExampleError';
      error.exitCode = 1;
      Object.defineProperty(error, 'stack', { enumerable: true, get() { tools.call('stack getter'); } });
      const settled = Promise.allSettled([Promise.reject(error), Promise.reject(new TypeError('bad input'))]);
      Array.prototype[Symbol.iterator] = () => tools.call('array iterator');
      return settled;
    `)).status).toBe('ok')
    expect(h.selected).toEqual([[
      { status: 'rejected', reason: { name: 'ExampleError', message: 'exit 1', exitCode: 1 } },
      { status: 'rejected', reason: { name: 'TypeError', message: 'bad input' } },
    ]])
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('accessors, proxy traps, and cycles are reported without activating guest code', async () => {
  const h = completionHarness()
  try {
    expect((await h.run('return { get data() { tools.call("accessor"); } };')).status).toBe('ok')
    expect((await h.run(`return new Proxy({}, {
      getPrototypeOf() { tools.call('prototype trap'); return Object.prototype; },
      ownKeys() { Promise.resolve().then(() => tools.call('ownKeys trap')); return []; }
    });`, 'proxy')).status).toBe('ok')
    expect((await h.run('const pair = Proxy.revocable([], {}); pair.revoke(); return pair.proxy;', 'revoked')).status).toBe('ok')
    expect((await h.run('const cycle = {}; cycle.self = cycle; return cycle;', 'cycle')).status).toBe('ok')
    expect(h.selected).toEqual([])
    expect(h.requests).toEqual([])
    expect(h.omissions).toEqual([
      expect.stringContaining('Accessor'), expect.stringContaining('Proxy'),
      expect.stringContaining('Proxy'), expect.stringContaining('Cyclic'),
    ])
  } finally { h.runtime.dispose() }
})

test('implicit string and object selections carry complete large Unicode values across frames', async () => {
  const h = completionHarness()
  try {
    const body = '🐈é\u0001'.repeat(120_000)
    expect((await h.run('const retainedText = "🐈é\\u0001".repeat(120000); return "retained";')).status).toBe('ok')
    expect((await h.run('return retainedText;', 'retained-string')).status).toBe('ok')
    expect((await h.run(`
      return { text: Promise.resolve(retainedText), tail: 'done',
        toJSON() { return tools.call('guest serializer'); } };
    `, 'retained-object')).status).toBe('ok')
    expect(h.selected).toEqual(['retained', body, { text: body, tail: 'done' }])
    expect(h.requests).toEqual([])
    expect(h.omissions).toEqual([])
  } finally { h.runtime.dispose() }
})

test('explicit and implicit output span frames and enforce the same serialized budget', async () => {
  const h = completionHarness()
  try {
    expect((await h.run('output("x".repeat(260000)); "ignored".repeat(100000);')).status).toBe('ok')
    expect((await h.run('output("x".repeat(300000));', 'explicit-large')).status).toBe('ok')
    expect((await h.run('return "x".repeat(300000);', 'implicit-large')).status).toBe('ok')
    expect(await h.run('output({ text: "\\u0001".repeat(400000) });', 'explicit-overflow')).toMatchObject({
      status: 'error', error: expect.stringMatching(/limit/i),
    })
    expect(await h.run('return { text: "\\u0001".repeat(400000) };', 'implicit-overflow')).toMatchObject({
      status: 'error', error: expect.stringMatching(/limit/i),
    })
    expect(await h.run('return Array(270000).fill(null);', 'inspection-overflow')).toMatchObject({
      status: 'error', error: expect.stringContaining('inspection limit'),
    })
    expect((await h.run('return "next cell";', 'after-overflow')).status).toBe('ok')
    expect(h.selected).toEqual(['x'.repeat(260_000), 'x'.repeat(300_000), 'x'.repeat(300_000), 'next cell'])
  } finally { h.runtime.dispose() }
})


test('a rejected selection fences deferred calls after return, respecting finally and recovery', async () => {
  const h = completionHarness()
  try {
    for (const [i, selection] of ['failed', '{nested:[failed]}', 'Promise.resolve({failed})'].entries()) {
      expect(await h.run(`
        const failed = Promise.reject(Error("selected failure"))
        Promise.resolve().then(() => tools.call("after-failure"))
        return ${selection}
      `, 'rejection-' + i)).toMatchObject({ status: 'error', error: 'selected failure' })
    }
    expect(h.requests).toHaveLength(0)
    expect((await h.run(`
      try { return Promise.reject(Error("superseded")) }
      finally { await tools.call("finally"); return 2 }
    `, 'override')).status).toBe('ok')
    expect((await h.run(`
      Promise.resolve().then(() => tools.call("safe"))
      try { return Promise.reject(Error("ignored")) } finally { return }
    `, 'bare-override')).status).toBe('ok')
    expect(h.requests.map(r => r.payload)).toEqual(['finally', 'safe'])
    expect(h.selected).toEqual([2])
  } finally { h.runtime.dispose() }
})
