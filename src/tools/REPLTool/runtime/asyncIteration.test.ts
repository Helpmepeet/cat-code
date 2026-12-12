import { expect, test } from 'bun:test'
import { createRuntime, type JsonValue, type RuntimeRequest } from './index'

function iterationHarness() {
  const runtime = createRuntime({ limits: { wallTimeMs: 2000 } })
  const requests: RuntimeRequest[] = []
  const selection: JsonValue[] = []
  const run = (cellId: string, source: string) => runtime.run({
    cellId, source, signal: new AbortController().signal,
    dispatch: async request => { requests.push(request); return request.payload },
    onOutput: event => selection.push(event.value),
  })
  return { runtime, run, selection, requests }
}

test('async generators, delegation and sync iterables preserve their value semantics', async () => {
  const h = iterationHarness()
  try {
    expect(await h.run('iteration-values', `
      const seen = [];
      async function* items() { yield sleep(2).then(() => 1); yield* [Promise.resolve(2), 3]; }
      for await (const item of items()) seen.push(item);
      for await (const item of [Promise.resolve(4), 5]) seen.push(item);
      const promised = Promise.resolve(6);
      const asyncSource = { [Symbol.asyncIterator]() {
        let next = true;
        return { next() { return next ? (next = false, { value: promised }) : { done: true }; } };
      } };
      for await (const item of asyncSource) seen.push(item === promised);
      return seen;
    `)).toMatchObject({ status: 'ok' })
    expect(h.selection).toEqual([[1, 2, 3, 4, 5, true]])
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('normal async iterator exhaustion does not read the final value or call return', async () => {
  const h = iterationHarness()
  try {
    expect(await h.run('iteration-exhaustion', `
      const seen = [];
      const source = {
        [Symbol.asyncIterator]() { return this; },
        async next() {
          if (seen.length === 0) return { value: 1 };
          return {
            get done() { seen.push('done'); return true; },
            get value() { tools.call('final value getter'); return 2; },
          };
        },
        return() { return tools.call('iterator return'); },
      };
      for await (const item of source) seen.push(item);
      return seen;
    `)).toMatchObject({ status: 'ok' })
    expect(h.selection).toEqual([[1, 'done']])
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('native async generator delegation awaits return before the generator request settles', async () => {
  const h = iterationHarness()
  try {
    expect(await h.run('delegate-close', `
      const events = [];
      const source = {
        [Symbol.asyncIterator]() { return this; }, next() { return { value: 1 }; },
        return(value) { return { then(resolve) {
          sleep(2).then(() => { events.push('delegate closed'); resolve({ done: true, value }); });
        } }; },
      };
      async function* delegate() { yield* source; }
      const instance = delegate();
      await instance.next();
      const record = await instance.return(7);
      events.push(record.value);
      return events;
    `)).toMatchObject({ status: 'ok' })
    expect(h.selection).toEqual([['delegate closed', 7]])
  } finally { h.runtime.dispose() }
})

test('a drained generator resumes only when a later cell explicitly calls it', async () => {
  const h = iterationHarness()
  try {
    expect(await h.run('definition', `
      const saved = (async function* () { yield 1; yield tools.call('resumed'); })();
      return await saved.next();
    `)).toMatchObject({ status: 'ok' })
    expect(h.requests).toEqual([])
    expect(await h.run('resume', 'return await saved.next();')).toMatchObject({ status: 'ok' })
    expect(h.selection).toEqual([{ done: false, value: 1 }, { done: false, value: 'resumed' }])
    expect(h.requests.map(({ cellId, payload }) => [cellId, payload])).toEqual([['resume', 'resumed']])
  } finally { h.runtime.dispose() }
})

test('break closes async and sync iterators and awaits their closing values', async () => {
  const h = iterationHarness()
  try {
    expect(await h.run('iteration-close', `
      const seen = [];
      const asyncSource = { [Symbol.asyncIterator]() { return this; },
        get next() { seen.push('get next'); return function () { return { done: false, value: 7 }; }; },
        get return() { seen.push('get return'); return function () {
          if (this !== asyncSource) throw Error('lost iterator receiver');
          return { then(resolve) {
            tools.call('async close').then(() => { seen.push('closed'); resolve({ done: true }); });
          } };
        }; },
      };
      for await (const item of asyncSource) { seen.push(item); break; }
      const syncSource = { [Symbol.iterator]() { return this; },
        next() { return { done: false, value: 8 }; },
        return() { return { done: true, value: sleep(2).then(() => seen.push('sync closed')) }; },
      };
      for await (const item of syncSource) { seen.push(item); break; }
      return seen;
    `)).toMatchObject({ status: 'ok' })
    expect(h.selection).toEqual([['get next', 7, 'get return', 'closed', 8, 'sync closed']])
    expect(h.requests.map(request => request.payload)).toEqual(['async close'])
  } finally { h.runtime.dispose() }
})

test('close errors preserve an earlier body or sync-value error', async () => {
  const h = iterationHarness()
  try {
    expect(await h.run('close-precedence', `
      const seen = [];
      const make = () => ({
        [Symbol.asyncIterator]() { return this; }, next() { return { value: 1 }; },
        async return() { await sleep(1); throw Error('close error'); },
      });
      try { for await (const item of make()) throw Error('body error'); }
      catch (error) { seen.push(error.message); }
      try { for await (const item of make()) break; }
      catch (error) { seen.push(error.message); }
      const sync = {
        [Symbol.iterator]() { return this; }, next() { return { value: Promise.reject(Error('sync value error')) }; },
        return() { seen.push('sync return'); throw Error('sync close error'); },
      };
      try { for await (const item of sync) {} }
      catch (error) { seen.push(error.message); }
      return seen;
    `)).toMatchObject({ status: 'ok' })
    expect(h.selection).toEqual([['body error', 'close error', 'sync return', 'sync value error']])
  } finally { h.runtime.dispose() }
})

test('labeled nested loops preserve continue, break and the right-hand lexical scope', async () => {
  const h = iterationHarness()
  try {
    expect(await h.run('labels', `
      const seen = [];
      async function* inner(name) { try { yield name; } finally { await sleep(1); seen.push('close-' + name); } }
      outer: alsoOuter: for await (const n of [1, 2, 3])
        for await (const item of inner(n)) {
          seen.push(item);
          if (n === 1) continue outer;
          break alsoOuter;
        }
      const list = [3];
      try { for await (let list of list) {} } catch (error) { seen.push(error.name); }
      return seen;
    `)).toMatchObject({ status: 'ok' })
    expect(h.selection).toEqual([[1, 'close-1', 2, 'close-2', 'ReferenceError']])
  } finally { h.runtime.dispose() }
})

test('cancelled iterator closing cannot dispatch afterward', async () => {
  const runtime = createRuntime({ limits: { wallTimeMs: 2000 } })
  const controller = new AbortController()
  const requests: JsonValue[] = []
  let dispatchAborted = false
  try {
    expect(await runtime.run({
      cellId: 'cancel-close', signal: controller.signal,
      source: `
        const src = { [Symbol.asyncIterator]() { return this; }, next() { return { value: 1 }; },
          async return() { await tools.call('closing'); await tools.call('late'); return { done: true }; },
        };
        for await (const item of src) break;
        await tools.call('after loop');
      `,
      dispatch: async (request, signal) => {
        requests.push(request.payload)
        signal.addEventListener('abort', () => { dispatchAborted = true }, { once: true })
        controller.abort()
        return null
      },
    })).toMatchObject({ status: 'cancelled' })
    expect(dispatchAborted).toBe(true)
    expect(requests).toEqual(['closing'])
  } finally { runtime.dispose() }
})

test('async assignment writes start only at the yielded value and retain partial writes', async () => {
  const h = iterationHarness()
  try {
    expect((await h.run('setup', `let saved = 'old', late = 'old'; const readLate = () => late;`)).status).toBe('ok')
    expect(await h.run('rejected-value', `for await ([saved, late] of [Promise.reject(Error('no iteration value'))]) {}`))
      .toMatchObject({ status: 'error', error: 'no iteration value' })
    expect((await h.run('unchanged', 'return [saved, late];')).status).toBe('ok')
    expect(await h.run('partial', `
      async function* source() {
        try { yield ['new']; }
        finally { await tools.call('generator closed'); }
      }
      for await ([saved, late = JSON.parse('broken')] of source()) { await tools.call('unreachable'); }
    `)).toMatchObject({ status: 'error', error: expect.stringContaining('Not set by this script: late') })
    expect((await h.run('saved', 'return saved;')).status).toBe('ok')
    expect(await h.run('stale', 'return readLate();')).toMatchObject({
      status: 'error', error: expect.stringContaining('Unfinished assignment to late'),
    })
    expect((await h.run('repair', `for await ({ repaired: late } of [{ repaired: 'fixed' }]) {} return late;`)).status).toBe('ok')
    expect(h.requests.map(request => request.payload)).toEqual(['generator closed'])
    expect(h.selection).toEqual([['old', 'old'], 'new', 'fixed'])
  } finally { h.runtime.dispose() }
})

for (const [name, source] of [
  ['async next', `(async () => { for await (const item of {
    [Symbol.asyncIterator]() { return { next() { return { then(resolve) { release = resolve; } }; } }; }
  }) { await tools.call('stale'); } })();`],
  ['sync value', `(async () => { for await (const item of [{ then(resolve) { release = resolve; } }]) {
    await tools.call('stale');
  } })();`],
  ['async close', `(async () => { for await (const item of {
    [Symbol.asyncIterator]() { return { next: () => ({ value: 1 }),
      return: () => ({ then(resolve) { release = resolve; } }) }; }
  }) break; await tools.call('stale'); })();`],
  ['sync close', `(async () => { for await (const item of {
    [Symbol.iterator]() { return { next: () => ({ value: 1 }),
      return: () => ({ done: true, value: { then(resolve) { release = resolve; } } }) }; }
  }) break; await tools.call('stale'); })();`],
  ['borrowed generator next', `const instance = (async function* () {
    yield { then(resolve) { release = resolve; } }; await tools.call('stale');
  })();
  const next = Object.getPrototypeOf(Object.getPrototypeOf(instance)).next;
  const derived = Object.create(instance);
  Reflect.apply(derived.next, instance, []).then(() => tools.call('stale'));
  if (next !== derived.next) throw Error('unexpected prototype methods');`],
  ['generator return', `const instance = (async function* () {})();
  instance.return({ then(resolve) { release = resolve; } }).then(() => tools.call('stale'));`],
  ['delegated return', `const source = { [Symbol.asyncIterator]() { return this; },
    next() { return { value: 1 }; }, return() { return { then(resolve) { release = resolve; } }; } };
  const instance = (async function* () { yield* source; })();
  await instance.next(); instance.return(7).then(() => tools.call('stale'));`],
  ['generator throw', `const instance = (async function* () {
    try { yield 1; } catch { yield { then(resolve) { release = resolve; } }; }
  })(); await instance.next(); instance.throw(Error('caught')).then(() => tools.call('stale'));`],
] as const) {
  test(`unresolved ${name} cannot borrow a later cell`, async () => {
    const h = iterationHarness()
    try {
      expect(await h.run('first', `let release; ${source}\nreturn 1;`)).toMatchObject({
        status: 'limit', error: expect.stringContaining('Unresolved guest continuation'),
      })
      expect((await h.run('next', 'release?.({ done: false, value: 1 });')).status).toBe('disposed')
      expect(h.requests).toEqual([])
    } finally { h.runtime.dispose() }
  })
}

test('async generator constructors are unavailable through function, instance and method prototype paths', async () => {
  const h = iterationHarness()
  try {
    expect(await h.run('constructors', `
      const generator = async function* () {};
      const instance = generator();
      const instanceProto = Object.getPrototypeOf(instance);
      const common = Object.getPrototypeOf(instanceProto);
      const paths = [generator.constructor, Object.getPrototypeOf(generator).constructor,
        instance.constructor, instance.constructor.constructor, instanceProto.constructor.constructor,
        common.constructor, common.constructor.constructor,
        common.next.constructor, common.return.constructor, common.throw.constructor];
      for (const make of paths) {
        let stopped = false;
        try { make('return 1'); } catch { stopped = true; }
        if (!stopped) throw Error('Dynamic compilation was exposed');
      }
      return paths.length;
    `)).toMatchObject({ status: 'ok' })
    expect(h.selection).toEqual([10])
  } finally { h.runtime.dispose() }
})
