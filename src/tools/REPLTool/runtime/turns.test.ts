import { expect, test } from 'bun:test'
import { createRuntime } from './index'
import { RuntimeRequestError, type JsonValue, type RuntimeCell, type RuntimeOutput } from './protocol'

// Hold real worker requests, then choose their completion order. Tests must
// demonstrate simultaneous outstanding operations without racing a short sleep.
function notebook() {
  const runtime = createRuntime({ limits: { wallTimeMs: 3000, messageBytes: 1024 } })
  const results: RuntimeOutput[] = []
  const dispatched: string[] = []
  const finished: string[] = []
  const cell = (cellId: string, source: string, tool = 'Lookup') => {
    const sent = Promise.withResolvers<void>()
    const paused = Promise.withResolvers<void>()
    const response = Promise.withResolvers<JsonValue>()
    const controller = new AbortController()
    const value: RuntimeCell = {
      cellId, source, signal: controller.signal, hasBash: true, hasRead: true,
      namedTools: [{ name: tool, mcp: false }],
      dispatch: async (request, signal) => {
        dispatched.push(request.cellId + ':' + request.kind)
        sent.resolve()
        const result = await response.promise
        signal.throwIfAborted()
        return result
      },
      onOutput: event => results.push(event),
      onHumanWaitChange: waiting => { if (waiting) paused.resolve() },
    }
    const run = () => runtime.run(value).then(outcome => { finished.push(cellId); return outcome })
    const reserve = () => runtime.reserve(cellId, source, controller.signal)
    const join = async () => {
      const release = await reserve()
      if (!release) throw new Error('Admission failed for ' + cellId)
      try { return run() } finally { release() }
    }
    return { response, sent: sent.promise, paused: paused.promise, controller, reserve, join, run }
  }
  return {
    runtime, cell, dispatched, finished,
    outputs: () => results.map(({ cellId, kind, value }) => [cellId, kind, value]),
  }
}

test.each([
  ['file text', 'await file("first").text()', 'text'],
  ['file JSON', 'await file("first").json()', '{"a":1}'],
  ['file lines', 'await file("first").lines()', 'line\\n'],
  ['named', 'await Lookup({})', { dataComplete: true, data: { value: true } }],
  ['discovery', 'await searchTools("Read")', { tools: [] }],
  ['describe', 'await describeTool("Read")', { name: 'Read' }],
  ['receipt', 'await tools.call({name:"Read",input:{}})', { ok: true }],
  ['shell', 'await $`printf done`.text()', { exitCode: 0, stdout: 'done', whole: true }],
  ['then', 'await tools.call(1).then(reply => reply)', { answer: 42 }],
  ['all', 'await Promise.all([tools.call(1), tools.call(2)])', 'result'],
  ['allSettled', 'await Promise.allSettled([tools.call(1), sleep(1)])', 'result'],
] as [string, string, JsonValue][])('a managed %s wait admits an independent cell and restores declarations', async (_type, operation, reply) => {
  const h = notebook()
  const a = h.cell('a', `const before = 41; log("start"); const a = ${operation}; [later,typeof Lookup,typeof Other]`)
  const b = h.cell('b', 'const later = before + 1; [later,typeof Lookup,typeof Other]', 'Other')
  try {
    const first = a.run()
    await a.sent
    expect(await b.join()).toMatchObject({ status: 'ok' })
    expect(h.finished).toEqual(['b'])
    a.response.resolve(reply)
    expect(await first).toMatchObject({ status: 'ok' })
    expect(h.outputs()).toEqual([
      ['a', 'console', 'start'], ['b', 'selected', [42, 'undefined', 'function']],
      ['a', 'selected', [42, 'function', 'undefined']],
    ])
  } finally { h.runtime.dispose() }
})

test.each([
  ['(async () => { await tools.call(1); return 42 })()', 'await pending'],
  ['(async () => tools.call(1))()', 'await pending.then(n => n)'],
  ['({ async read() { return tools.call(1) } }).read()', 'await Promise.race([pending, sleep(150)])'],
  ['[0].map(async () => (await tools.call(1)))[0]', 'await pending'],
] as const)('a retained async result from %s cannot strand the cell that will settle it', async (wrapper, read) => {
  const h = notebook()
  const a = h.cell('a', `const pending = ${wrapper}; await tools.call(2); "first"`)
  const b = h.cell('b', read)
  try {
    const first = a.run()
    await a.sent
    const second = b.join()
    // Let the reservation reach the worker before either host result.
    await Bun.sleep(25)
    a.response.resolve(42)
    expect(await first).toMatchObject({ status: 'ok' })
    expect(await second).toMatchObject({ status: 'ok' })
    expect(h.outputs()).toContainEqual(['b', 'selected', 42])
  } finally { h.runtime.dispose() }
})

test('a live promise stays with its owner and can be reused after it settles', async () => {
  const h = notebook()
  const a = h.cell('a', 'const pending = tools.call(1); (await pending).answer')
  const b = h.cell('b', 'try { await pending; } catch (error) { output(error.message) }')
  try {
    const first = a.run()
    await a.sent
    expect((await b.join()).status).toBe('ok')
    expect(h.outputs()).toEqual([['b', 'selected', expect.stringContaining('running Script')]])
    a.response.resolve({ answer: 42 })
    expect((await first).status).toBe('ok')
    expect((await h.cell('c', '(await pending).answer').run()).status).toBe('ok')
    expect(h.outputs().slice(1)).toEqual([['a', 'selected', 42], ['c', 'selected', 42]])
  } finally { h.runtime.dispose() }
})

test.each(['first', 'second'])('fragmented Unicode responses and fast intervals are attributed when %s resolves first', async order => {
  const h = notebook()
  const cells = ['first', 'second'].map((name, i) => h.cell(name,
    `const ticker${i} = setInterval(() => {}, 0);
     const text${i} = await file("text").text();
     clearInterval(ticker${i}); log("finished ${name}"); [text${i}.length, text${i}.slice(-3)]`))
  try {
    const first = cells[0]!.run()
    await cells[0]!.sent
    const second = cells[1]!.join()
    await cells[1]!.sent
    const early = order === 'first' ? 0 : 1
    const late = 1 - early
    const tasks = [first, second]
    for (const i of [early, late]) {
      cells[i]!.response.resolve('🍎'.repeat(2048 + i) + i)
      expect((await tasks[i]!).status).toBe('ok')
    }
    expect(h.finished).toEqual(order === 'first' ? ['first', 'second'] : ['second', 'first'])
    expect(h.outputs()).toEqual([early, late].flatMap(i => {
      const name = i ? 'second' : 'first'
      return [[name, 'console', 'finished ' + name], [name, 'selected', [4097 + 2 * i, '🍎' + i]]]
    }))
  } finally { h.runtime.dispose() }
})

test.each(['first', 'second'])('stopping the %s of two managed waits drops only its own callbacks and unfinished bindings', async target => {
  const h = notebook()
  const tasks = ['first', 'second'].map((name, i) => h.cell(name, `
    const known${i} = ${i};
    const waiting${i} = tools.call("once");
    const answer${i} = await waiting${i};
    output(answer${i});
    await tools.call("finished");
  `))
  try {
    const first = tasks[0]!.run()
    await tasks[0]!.sent
    const second = tasks[1]!.join()
    await tasks[1]!.sent
    const stopped = target === 'first' ? 0 : 1
    const remaining = 1 - stopped
    tasks[stopped]!.controller.abort()
    const outcome = await [first, second][stopped]!
    expect(outcome).toMatchObject({ status: 'cancelled', retained: true, error: expect.stringContaining('answer' + stopped) })
    tasks[stopped]!.response.resolve('late')
    tasks[remaining]!.response.resolve('kept')
    expect((await [first, second][remaining]!).status).toBe('ok')
    const kept = stopped === 0 ? 'second' : 'first'
    expect(h.dispatched).toEqual(['first:tool', 'second:tool', kept + ':tool'])
    const retry = h.cell('retry', `try { await waiting${stopped} } catch (error) { log(error.message) }
      [known0, known1, typeof answer${stopped}, answer${remaining}]`)
    expect((await retry.run()).status).toBe('ok')
    expect(h.outputs()).toEqual([
      [kept, 'selected', 'kept'],
      ['retry', 'console', expect.stringContaining('cancelled Script')],
      ['retry', 'selected', [0, 1, 'undefined', 'kept']],
    ])
  } finally { h.runtime.dispose() }
})

test('abandoning an admission and failing a later parse both leave prior responses deliverable', async () => {
  const h = notebook()
  const a = h.cell('a', 'await tools.call("pending")')
  try {
    const first = a.run()
    await a.sent
    const unused = h.cell('unused', 'output("unexpected")')
    const abandon = await unused.reserve()
    expect(abandon).toBeDefined()
    abandon!()
    expect((await h.cell('bad', 'const =').join()).status).toBe('error')
    const failure = h.cell('fail', 'throw Error("fixture failure")')
    expect((await failure.join()).error).toContain('fixture failure')
    a.response.resolve(42)
    expect((await first).status).toBe('ok')
    expect(h.outputs()).toEqual([['a', 'selected', 42]])
  } finally { h.runtime.dispose() }
})

test.each([
  ['cancelled', 'globalThis[key] = 55', 55],
  ['cancelled', 'globalThis[key] = 1', 1],
  ['cancelled', 'Reflect.set(self, key, 9)', 9],
  ['failed', 'Object.defineProperty(self, key, {value: 8})', 8],
  ['failed', 'globalThis[key] = 5', 5],
] as const)('an earlier %s assignment preserves a completed indirect write via %s', async (mode, write, expected) => {
  const h = notebook()
  const a = h.cell('a', 'answer = await tools.call("pending");')
  const b = h.cell('b', `${write}; await tools.call("other");`)
  try {
    expect((await h.cell('setup', 'var answer = 1; const key = "answer";').run()).status).toBe('ok')
    const first = a.run()
    await a.sent
    const second = b.join()
    await b.sent
    if (mode === 'cancelled') a.controller.abort()
    else a.response.reject(new RuntimeRequestError('earlier read failed'))
    expect((await first).status).toBe(mode === 'cancelled' ? 'cancelled' : 'error')
    b.response.resolve(null)
    expect((await second).status).toBe('ok')
    expect((await h.cell('c', 'answer').run()).status).toBe('ok')
    expect(h.outputs().at(-1)).toEqual(['c', 'selected', expected])
  } finally { h.runtime.dispose() }
})

test('a human wait blocks admission but can be stopped without interrupting a parked Script', async () => {
  const h = notebook()
  const a = h.cell('a', 'await tools.call("read")')
  const b = h.cell('b', 'await tools.call("ask")')
  try {
    const first = a.run()
    await a.sent
    const second = b.join()
    await b.sent
    h.runtime.setHumanWait('b', true)
    await b.paused
    const c = h.cell('c', '42')
    const unused = c.reserve()
    await Bun.sleep(20)
    c.controller.abort()
    expect(await unused).toBeUndefined()
    b.controller.abort()
    expect(await second).toMatchObject({ status: 'cancelled', retained: true })
    a.response.resolve('original result')
    expect((await first).status).toBe('ok')
    expect(h.outputs()).toEqual([['a', 'selected', 'original result']])
  } finally { h.runtime.dispose() }
})

test.each(['name', 'escaped', 'key', 'executor', 'thenable'])('an unresolved %s dependency waits and a queued cancellation has no side effects', async kind => {
  const h = notebook()
  const custom = kind === 'executor' || kind === 'thenable'
  const a = h.cell('a', custom ? `
    var resume
    const gate = ${kind === 'thenable' ? 'Promise.resolve({then(resolve){resume=resolve}})' : 'new Promise(resolve=>resume=resolve)'};
    gate.then(() => output("original owner"));
    await tools.call(1); resume()
  ` : 'const incomplete = await tools.call(1);')
  const b = h.cell('b', custom ? 'output("forbidden ordering")'
    : kind === 'escaped' ? 'output(\\u0069ncomplete)' : kind === 'key' ? 'output(self["incomplete"])' : 'output(incomplete)')
  try {
    const first = a.run()
    await a.sent
    const waiting = b.reserve()
    const timeout = setTimeout(() => b.controller.abort(), 80)
    try { expect(await waiting).toBeUndefined() } finally { clearTimeout(timeout) }
    a.response.resolve('available')
    expect((await first).status).toBe('ok')
    expect(h.outputs()).toEqual(custom ? [['a', 'selected', 'original owner']] : [])
    expect((await h.cell('c', 'output("resumed")').run()).status).toBe('ok')
  } finally { h.runtime.dispose() }
})

test('a parked rejection invalidates only its unfinished assignment, with no later callbacks', async () => {
  const h = notebook()
  const a = h.cell('a', 'const unfinished = await tools.call(1); await tools.call(2)')
  const b = h.cell('b', 'const independent = 23;')
  try {
    const first = a.run()
    await a.sent
    expect((await b.join()).status).toBe('ok')
    a.response.reject(new RuntimeRequestError('fixture refusal'))
    expect(await first).toMatchObject({ status: 'error', error: expect.stringContaining('fixture refusal') })
    expect((await h.cell('c', '[typeof unfinished, independent]').run()).status).toBe('ok')
    expect(h.dispatched).toEqual(['a:tool'])
    expect(h.outputs()).toEqual([['c', 'selected', ['undefined', 23]]])
  } finally { h.runtime.dispose() }
})
