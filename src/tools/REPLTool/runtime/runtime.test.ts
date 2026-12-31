import { test, expect } from 'bun:test'
import { createRuntime } from './index'
import { encode, RuntimeRequestError, type RuntimeOutput, type RuntimeRequest } from './protocol'

function harness(limits = {}) {
  const runtime = createRuntime({ limits })
  const outputs: RuntimeOutput[] = []
  const requests: RuntimeRequest[] = []
  let sequence = 0
  const run = (source: string, cellId = `cell-${++sequence}`, signal = new AbortController().signal) => runtime.run({
    source, cellId, signal, onOutput: value => outputs.push(value),
    dispatch: async request => { requests.push(request); return { answer: 42 } },
  })
  return { runtime, run, outputs, requests }
}
test('persistent declarations, top-level await, output and retained helper identity', async () => {
  const h = harness()
  try {
    expect((await h.run('const x = 10; function helper(){ return tools.call({x}); }\nconst result = await helper(); output(result);')).status).toBe('ok')
    expect((await h.run('x += 1; output(await helper());', 'b')).status).toBe('ok')
    expect(h.requests.map(r => r.cellId)).toEqual(['cell-1', 'b'])
    expect(h.requests.map(r => r.payload)).toEqual([{ x: 10 }, { x: 11 }])
    expect(h.outputs[0]?.value).toEqual({ answer: 42 })
    expect(h.outputs[0]?.line).toBe(2)
  } finally { h.runtime.dispose() }
})
test.each([
  ['object return', 'return{ok:true}', { ok: true }],
  ['array return', 'return[1]', [1]],
  ['await expression', 'await[1]', [1]],
  ['nested compact await', 'return await await[2]', [2]],
  ['async returns', 'async function obj(){return{ok:true}} const arr = async () => {return[1]}; return [await obj(), await arr()]', [{ ok: true }, [1]]],
  ['for-await operand', 'const result = []; for await (const n of[1, 2]) result.push(n); return result', [1, 2]],
  ['comment and parentheses', 'return/*kept*/({ok:await([true])})', { ok: [true] }],
  ['sync return and newline ASI', 'function sync(){return[1]} async function asi(){return\n[2]} return [sync(), (await asi()) === undefined]', [[1], true]],
  ['compact notebook write after keyword', 'let a = 1; function inc(){return++a} function set(){return(a)=5} const first = inc(), second = set(); void++a; let thrown; try { throw++a } catch (e) { thrown = e } let matched = 0; switch (8) { case++a: matched = a } return [first, second, thrown, matched]', [2, 5, 7, 8]],
  ['compact for-of and for-in destructuring', 'let a = 0; const seen = []; for ([a] of[[1], [2]]) seen.push(a); for ([a] in{x:1}) seen.push(a); return seen', [1, 2, 'x']],
  ['compact for-await destructuring', 'let a = 0; const seen = []; for await ([a]of[[1], [2]]) seen.push(a); for await ({a}of[{a:3}]) seen.push(a); return seen', [1, 2, 3]],
])('preserves JavaScript token boundaries: %s', async (_label, source, expected) => {
  const h = harness()
  try {
    expect(await h.run(source)).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(output => output.value)).toEqual([expected])
  } finally { h.runtime.dispose() }
})

test('exporting notebook functions preserves authored source and executing them still tracks writes', async () => {
  const h = harness()
  const change = 'function change(value) { /* view */ current = JSON.parse(value) }'
  const step = '() => ++current'
  const render = 'async function render() {\n  await Promise.resolve()\n  return typeof current\n}'
  try {
    expect(await h.run('let current = 0')).toMatchObject({ status: 'ok' })
    expect(await h.run(`output(change.toString()); ${change}
const step = (${step}), renderPage = ${render};`)).toMatchObject({ status: 'ok' })
    expect(await h.run(`const saved = step
output([String(step), step.name, step(), Object.getPrototypeOf(step).toString.call(renderPage), await renderPage()])`)).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(o => o.value)).toEqual([change, [step, 'step', 1, render, 'number']])
    expect(await h.run('const step = () => 10; output([saved.toString(), step(), Object.hasOwn(saved, "toString")])')).toMatchObject({ status: 'ok' })
    expect(h.outputs.at(-1)?.value).toEqual([step, 10, false])
    expect((await h.run('change("invalid")')).status).toBe('error')
    expect((await h.run('output(current)')).error).toContain('Unfinished assignment to current')
    expect((await h.run('change("7"); output(current)')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toBe(7)
  } finally { h.runtime.dispose() }
})

test('exporting a page builder preserves nested writes, line numbers and native toString behavior', async () => {
  const h = harness()
  const builder = '() => {\n  const label = "__cmWrites"\u2028  return () => view = label\n}'
  try {
    expect(await h.run(`let view = "original"; const build = ${builder}
const asSource = Object.getPrototypeOf(build).toString
let rejected = false
try { asSource.call({}) } catch (error) { rejected = error instanceof TypeError }
output([asSource.call(build), rejected, asSource.call(Math.max).includes("[native code]")])
build.toString = () => "custom"
output([String(build), asSource.call(build), build()(), view])`)).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(o => o.value)).toEqual([
      [builder, true, true],
      ['custom', builder, '__cmWrites', '__cmWrites'],
    ])
    expect(h.outputs.map(o => o.line)).toEqual([8, 10])
  } finally { h.runtime.dispose() }
})

test('redeclared functions are available from the start of a cell, including to retained helpers', async () => {
  const h = harness()
  try {
    expect((await h.run('function helper(){ return "old"; } function retained(){ return helper(); }')).status).toBe('ok')
    expect((await h.run(`output(await retained());
async function helper(){
  return tools.call({name: helper.name});
}`, 'b')).status).toBe('ok')
    expect(h.outputs.map(output => output.value)).toEqual([{ answer: 42 }])
    expect(h.requests[0]).toMatchObject({ line: 3, sourceCellId: 'b', payload: { name: 'helper' } })
  } finally { h.runtime.dispose() }
})
test('cell directives enable strict execution without shifting source lines', async () => {
  const h = harness()
  try {
    expect(await h.run(`"notebook";
'use strict' // no semicolon
output([this === undefined, helper() === undefined]);
const { answer: saved } = await tools.call({ strict: true });
function helper() { return this; }
var helper; output(saved);`, 'strict')).toMatchObject({ status: 'ok' })
    expect(h.requests[0]).toMatchObject({ line: 4, sourceCellId: 'strict', payload: { strict: true } })
    expect(await h.run('output([saved, helper() === undefined, this === globalThis]);', 'next')).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(({ value, line }) => [value, line])).toEqual([
      [[true, true], 3], [42, 6], [[42, true, true], 1],
    ])
    expect(await h.run("'use strict';\nundeclaredByScript = 1;", 'strict-error')).toMatchObject({
      status: 'error', error: expect.stringContaining('not defined'),
    })
  } finally { h.runtime.dispose() }
})
test('uninitialized var redeclarations preserve values within and across cells', async () => {
  const h = harness()
  try {
    expect(await h.run('var count = 42; var count; output(count);')).toMatchObject({ status: 'ok' })
    expect(await h.run('var count; output(count);', 'next')).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(output => output.value)).toEqual([42, 42])
  } finally { h.runtime.dispose() }
})
test('top-level var bindings are initially available and keep initializer order and lines', async () => {
  const h = harness()
  try {
    expect(await h.run(`output([empty === undefined, count === undefined, saved === undefined])
var empty, count = 42,
    { answer: saved } = await tools.call({ count }), count;
output([count, saved]);`)).toMatchObject({ status: 'ok' })
    expect(h.requests[0]).toMatchObject({ line: 3, payload: { count: 42 } })
    expect(await h.run('output([empty === undefined, count, saved]);', 'next')).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(({ value, line }) => [value, line])).toEqual([
      [[true, true, true], 1], [[42, 42], 4], [[true, 42, 42], 1],
    ])
  } finally { h.runtime.dispose() }
})
test('a syntax error evaluates no code and preserves state for the next cell', async () => {
  const h = harness()
  try {
    expect((await h.run('const saved = 17;')).status).toBe('ok')
    const failed = await h.run('output("unreachable"); let broken = ;', 'malformed')
    expect(failed.status).toBe('error')
    expect(failed.error).toContain('Unexpected token')
    expect((await h.run('output(saved);', 'later')).status).toBe('ok')
    expect(h.outputs.map(output => output.value)).toEqual([17])
  } finally { h.runtime.dispose() }
})
test('unfinished notebook assignments fail on access through retained closures and accept later repairs', async () => {
  const h = harness()
  try {
    expect((await h.run(`const dest = 'old'; const later = 'before'; const registry = [() => dest];`)).status).toBe('ok')
    expect((await h.run('const dest = ;', 'syntax')).status).toBe('error')
    expect((await h.run('if (registry[0]() !== "old") throw Error("changed")', 'unchanged')).status).toBe('ok')
    expect((await h.run(`const dest = JSON.parse('broken'); const later = 'after';`, 'rebind')).status).toBe('error')
    for (const [id, source, name] of [
      ['direct', 'output(dest)', 'dest'],
      ['later', 'output(later)', 'later'],
      ['indirect', 'await tools.call("earlier"); await tools.call(registry[0]())', 'dest'],
    ] as const) {
      expect(await h.run(source, id)).toMatchObject({ status: 'error', error: expect.stringContaining('Unfinished assignment to ' + name) })
    }
    expect(h.requests.map(request => request.payload)).toEqual(['earlier'])
    expect((await h.run(`dest = undefined; const later = 'repaired'; output([registry[0]() === undefined, later]);`, 'repair')).status).toBe('ok')
    expect(h.outputs.map(output => output.value)).toEqual([[true, 'repaired']])
    expect((await h.run(`later = JSON.parse('broken');`, 'plain-assignment')).status).toBe('error')
    expect((await h.run('output(later)', 'plain-access')).error).toContain('Unfinished assignment to later')
  } finally { h.runtime.dispose() }
})
test('provable stale reads stop earlier literal tool effects and list names left unset', async () => {
  const h = harness()
  try {
    expect((await h.run('const bad = "old"; const retainedType = () => typeof bad;')).status).toBe('ok')
    expect((await h.run('const bad = JSON.parse("broken"); const skipped = 7;')).error)
      .toContain('Not set by this script: bad, skipped.')
    expect((await h.run('const prior = await tools.call({name:"test", input:{}}); output(bad);')).error)
      .toContain('Nothing in this script ran')
    expect((await h.run('await tools.call("earlier"); return globalThis["skipped"];')).error)
      .toContain('Unfinished assignment to skipped. Nothing in this script ran')
    expect((await h.run('await tools.call("earlier"); { const bad = "shadow"; } { output(bad); }')).error)
      .toContain('Unfinished assignment to bad. Nothing in this script ran')
    expect((await h.run('{ const bad = "shadow"; output(bad); }')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toBe('shadow')
    expect(h.requests).toEqual([])
    expect((await h.run('output([typeof bad, retainedType()]);')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['undefined', 'undefined'])
    expect((await h.run('const bad = undefined; skipped = 8; output([retainedType(), skipped]);')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['undefined', 8])
  } finally { h.runtime.dispose() }
})
test('preflight leaves shadowed, conditional, caught and dynamically repaired reads to JavaScript', async () => {
  const h = harness()
  try {
    expect((await h.run('const repair = () => { stale = "repaired"; };')).status).toBe('ok')
    const poison = () => h.run('let stale = JSON.parse("broken");')
    expect((await poison()).status).toBe('error')
    expect((await h.run(`
      if (false) output(stale);
      { const stale = 'shadow'; output(stale); }
      try { output(stale); } catch { output('caught'); }
      repair(); output(stale);
    `)).status).toBe('ok')
    expect(h.outputs.map(output => output.value)).toEqual(['shadow', 'caught', 'repaired'])
    expect((await poison()).status).toBe('error')
    expect((await h.run(`Object.defineProperty(globalThis, 'repairHook', { configurable:true, set() { repair(); } });`)).status).toBe('ok')
    expect((await h.run('repairHook = 1; output(stale);')).status).toBe('ok')
    expect((await poison()).status).toBe('error')
    expect((await h.run(`Object.prototype.toJSON = function() { repair(); return this; };`)).status).toBe('ok')
    expect((await h.run('await tools.call({test: true}); output(stale);')).status).toBe('ok')
    expect(h.requests.map(request => request.payload)).toEqual([{ test: true }])
    expect((await h.run('globalThis.arguments = JSON.parse("broken");')).status).toBe('error')
    expect((await h.run('return arguments.length;')).status).toBe('ok')
    expect((await h.run('return globalThis.arguments;')).error).toContain('Unfinished assignment to arguments')
  } finally { h.runtime.dispose() }
})
test('partial nested destructuring keeps writes (including undefined) and invalidates remaining targets', async () => {
  const h = harness()
  try {
    expect((await h.run('let dest = "old", empty = 42, later = 99, rest = "old";')).status).toBe('ok')
    expect((await h.run(`'use strict'; const { path: [dest, empty, later = JSON.parse("broken")], ...rest } = { path: ["new"] };`, 'partial')).status).toBe('error')
    expect((await h.run('output([dest, empty === undefined]);', 'completed')).status).toBe('ok')
    for (const name of ['later', 'rest']) expect((await h.run(`output(${name})`, name)).error).toContain('Unfinished assignment to ' + name)
    expect((await h.run('({ later = 1, ...rest } = { extra: 2 }); output([later, rest.extra])', 'shorthand')).status).toBe('ok')
    expect((await h.run('const { cb = (() => 0), object: Thing = class { static label = this.name } } = {}; output([cb.name, Thing.label]);', 'anonymous-default')).status).toBe('ok')
    expect(h.outputs.map(output => output.value)).toEqual([['new', true], [1, 2], ['cb', 'Thing']])
  } finally { h.runtime.dispose() }
})
test('a failed conditional or chained write fences retained readers at the point of access', async () => {
  const h = harness()
  try {
    expect((await h.run('let dest = "old", selected = "old"; const get = () => dest;')).status).toBe('ok')
    for (const source of [
      'if (true) dest = JSON.parse("broken")',
      'false || (selected = dest = await Promise.reject(Error("read failed")))',
    ]) {
      expect((await h.run(source)).status).toBe('error')
      expect((await h.run('await tools.call(get())')).error).toContain('Unfinished assignment to dest')
      if (source.includes('selected')) {
        expect((await h.run('output(selected)')).error).toContain('Unfinished assignment to selected')
      }
      expect((await h.run('dest = "repaired"')).status).toBe('ok')
    }
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})
test('only entered writes are unfinished, and a completed replacement survives skipped assignments', async () => {
  const h = harness()
  try {
    expect((await h.run('let dest = "old", skipped = "unchanged", late = 0')).status).toBe('ok')
    expect((await h.run(`if (false) skipped = 1
dest = "new"
dest += ".txt"
skipped &&= "updated"
dest ||= JSON.parse("broken")
await Promise.reject(Error("stop"))
dest = "never"
skipped = "never"
let late = 1`)).status).toBe('error')
    expect((await h.run('output([dest, skipped])')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['new.txt', 'updated'])
    expect((await h.run('output(late)')).error).toContain('Unfinished assignment to late')
    expect((await h.run('let count = 1; output([count++, ++count, count += 4, (count, count *= 2)])')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual([1, 3, 7, 14])
  } finally { h.runtime.dispose() }
})
test('retained writers operate on the calling cell, including caught failures and repairs', async () => {
  const h = harness()
  try {
    expect((await h.run(`let dest = "original"
const replace = fn => dest = fn()
const broken = () => { throw Error("bad replacement") }`)).status).toBe('ok')
    expect((await h.run('try { replace(broken) } catch {} output(dest)')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toBe('original')
    // No pending write from that successful cell leaks into this one.
    expect((await h.run('throw Error("other")')).status).toBe('error')
    expect((await h.run('output(dest)')).status).toBe('ok')
    expect((await h.run('try { replace(broken) } catch {} dest ??= "skipped"; throw Error("other")')).status).toBe('error')
    expect((await h.run('output(dest)')).error).toContain('Unfinished assignment to dest')
    expect((await h.run('try { replace(broken) } catch {} replace(() => "new"); throw Error("other")')).status).toBe('error')
    expect((await h.run('output(dest)')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toBe('new')
  } finally { h.runtime.dispose() }
})
test('parameters, nested declarations, catch bindings and loop locals cannot invalidate a notebook name', async () => {
  const h = harness()
  try {
    expect((await h.run('let dest = "notebook"; const broken = () => { throw Error("local") };')).status).toBe('ok')
    for (const source of [
      '((dest) => dest = broken())(0)',
      '(() => { dest = broken(); var dest })()',
      '(() => { if (true) { function dest() {} } dest = broken() })()',
      '{ dest = broken(); let dest }',
      'try { throw 0 } catch (dest) { dest = broken() }',
      'for (let dest of [0]) { [dest] = broken() }',
      'class Example { static { let dest; dest = broken() } }',
    ]) {
      expect((await h.run(source)).status).toBe('error')
      expect((await h.run('output(dest)')).status).toBe('ok')
      expect(h.outputs.at(-1)?.value).toBe('notebook')
    }
  } finally { h.runtime.dispose() }
})
test('nested destructuring retains completed global and local writes and preserves default function names', async () => {
  const h = harness()
  try {
    expect((await h.run('let dest = "old", late = 1, untouched = 2, cb;')).status).toBe('ok')
    expect((await h.run(`{
  let untouched
  if (true) ({ dest, untouched, late = JSON.parse("bad") } = { dest: "new", untouched: 3 })
}`)).status).toBe('error')
    expect((await h.run('output([dest, untouched])')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['new', 2])
    expect((await h.run('output(late)')).error).toContain('Unfinished assignment to late')
    expect((await h.run('({ cb = () => dest = "called" } = {}); output([cb.name, cb(), dest]);')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['cb', 'called', 'called'])
    expect((await h.run('if (true) (dest = "completed", late = JSON.parse("bad"), dest = "never")')).status).toBe('error')
    expect((await h.run('output(dest)')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toBe('completed')
  } finally { h.runtime.dispose() }
})
test('loop writes start per yielded value and close the iterator on a partial assignment', async () => {
  const h = harness()
  try {
    expect((await h.run(`let dest = "old", late = "old", closed = false
function* rows() { try { yield ["one", "two"]; yield ["last"] } finally { closed = true } }`)).status).toBe('ok')
    expect((await h.run('for ([dest, late = JSON.parse("bad")] of rows()) {}')).status).toBe('error')
    expect((await h.run('output([dest, closed])')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['last', true])
    expect((await h.run('output(late)')).error).toContain('Unfinished assignment to late')
    expect((await h.run('for (late of ["repaired"]) {} for ([dest,late] of []) {} throw Error("stop")')).status).toBe('error')
    expect((await h.run('output([dest,late])')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['last', 'repaired'])
    expect((await h.run('for ([dest, late] /* in */ in {ab: 0}) {} output([dest, late])')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['a', 'b'])
  } finally { h.runtime.dispose() }
})
test('empty or non-Error throws report bounded useful diagnostics independently of status', async () => {
  const h = harness()
  try {
    for (const [id, source, expected] of [
      ['empty', 'throw Error("")', 'without a message'],
      ['whitespace', 'throw Error("  ")', 'without a message'],
      ['reject', 'await Promise.reject(Error())', 'without a message'],
      ['string', 'throw "string diagnostic"', 'string diagnostic'],
      ['null', 'throw null', 'null'],
      ['undefined', 'throw undefined', 'undefined'],
      ['object', 'throw {message: "object diagnostic"}', 'object diagnostic'],
      ['accessor', 'throw {get message() { output("unexpected"); }}', 'without a message'],
      ['long', 'throw "x".repeat(10000) + "end"', 'end'],
    ] as const) {
      const outcome = await h.run(source, id)
      expect(outcome.status).toBe('error')
      expect(outcome.error).toContain(expected)
      expect(outcome.error!.length).toBeLessThanOrEqual(2048)
    }
    expect(h.outputs).toEqual([])
  } finally { h.runtime.dispose() }
})

test('notebook global targets preserve key order, coercion and lexical shadowing', async () => {
  const h = harness()
  try {
    expect((await h.run(`let dest = 1, events = [];
      const key = { [Symbol.toPrimitive]() { events.push('coerce'); return 'dest'; } };
      globalThis[(events.push('select'), key)] += (events.push('rhs'), 2);
      globalThis.dest ||= (events.push('skipped'), 4);
      globalThis[(dest = 4, 'other')] = 5;
      output([dest, other, events]);`)).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual([4, 5, ['select', 'coerce', 'rhs']])
    expect((await h.run('((globalThis) => { globalThis.dest = JSON.parse("bad"); })({});', 'shadow')).status).toBe('error')
    expect((await h.run('output(dest)', 'after-shadow')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toBe(4)
    expect((await h.run('globalThis.dest ||= JSON.parse("unused"); throw Error("independent");', 'skipped')).status).toBe('error')
    expect((await h.run('output(dest)', 'after-skip')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toBe(4)
  } finally { h.runtime.dispose() }
})

test('an object key that would only be coerced after a failed RHS leaves no selected spelling', async () => {
  const h = harness()
  try {
    expect((await h.run(`let dest = 'kept', calls = 0;
      const key = { [Symbol.toPrimitive]() { calls++; return 'dest'; } };
      globalThis[key] = JSON.parse('bad');`)).status).toBe('error')
    expect((await h.run('output([dest, calls]);', 'after-abort')).status).toBe('ok')
    expect(h.outputs.at(-1)?.value).toEqual(['kept', 0])
  } finally { h.runtime.dispose() }
})
test('the failure notification precedes drain and prevents requests from later guest jobs', async () => {
  const runtime = createRuntime({ limits: { wallTimeMs: 2000 } })
  const events: string[] = []
  let release: (() => void) | undefined
  try {
    const outcome = await runtime.run({
      cellId: 'failed-drain', signal: new AbortController().signal,
      source: `tools.call('before').then(() => tools.call('after'));
        await Promise.resolve();
        Promise.resolve().then(() => tools.call('same-batch'));
        throw Error('stopped');`,
      dispatch: async (request, signal) => {
        events.push(String(request.payload))
        await new Promise<void>(resolve => { release = resolve })
        events.push(signal.aborted ? 'aborted' : 'settled')
        return null
      },
      onFailure() { events.push('failure'); release?.() },
    })
    expect(outcome).toMatchObject({ status: 'error', error: 'stopped' })
    expect(events).toEqual(['before', 'failure', 'settled'])
    const recovery = await runtime.run({
      cellId: 'caught', signal: new AbortController().signal,
      source: `try { await Promise.reject(Error('recoverable')); } catch { await tools.call('recovered'); }`,
      dispatch: async request => { events.push(String(request.payload)); return null },
      onFailure() { events.push('unexpected failure') },
    })
    expect(recovery.status).toBe('ok')
    expect(events.at(-1)).toBe('recovered')
  } finally { runtime.dispose() }
})
test('caught refusals and omitted final values report their stage without extra selected output', async () => {
  const runtime = createRuntime({ limits: { pendingRequests: 1, totalRequests: 3, messageBytes: 512 } })
  const refusals: [number, string][] = []
  const omissions: string[] = []
  const run = (cellId: string, source: string) => runtime.run({
    cellId, source, signal: new AbortController().signal, dispatch: async () => null,
    onRefusal(count, reason) { refusals.push([count, reason]) },
    onOmission(reason) { omissions.push(reason) },
  })
  try {
    expect((await run('burst', `const first = tools.call(1); try { tools.call(2) } catch {} await first; await tools.call(3); try { tools.call(4) } catch {}`)).status).toBe('ok')
    expect((await run('oversize', `try { tools.call("x".repeat(600)) } catch(e) { if (!e.message.includes("602 serialized bytes")) throw e; }`)).status).toBe('ok')
    expect(refusals).toEqual([[1, expect.stringContaining('1 pending')], [1, expect.stringContaining('3 request attempts')], [1, expect.stringContaining('512-byte bridge')]])
    expect((await run('accessor', '({ get message() { throw Error("getter ran"); } })')).status).toBe('ok')
    expect((await run('non-plain', '/expression/')).status).toBe('ok')
    expect((await run('explicit', 'output("complete"); new Map()')).status).toBe('ok')
    expect((await run('silent', 'void 0')).status).toBe('ok')
    expect(omissions).toEqual([expect.stringContaining('Accessor properties'), expect.stringContaining('Non-plain data')])
    expect((await run('fenced', 'try { tools.call(undefined) } catch {} Promise.race([]);')).status).toBe('limit')
    expect(refusals.at(-1)).toEqual([1, expect.stringContaining('could not be serialized')])
  } finally { runtime.dispose() }
})
test('the default window drains bursts without losing work and still caps total attempts', async () => {
  const runtime = createRuntime()
  let admitted = 0
  const refusals: [number, string][] = []
  const run = (cellId: string, source: string) => runtime.run({
    cellId, source, signal: new AbortController().signal, hasBash: true,
    dispatch: async () => { admitted++; return { isError: false, content: 'ok' } },
    onRefusal(count, reason) { refusals.push([count, reason]) },
  })
  try {
    for (const n of [16, 17]) {
      admitted = 0
      expect((await run('burst-' + n, `await Promise.all(Array.from({length: ${n}}, () => sh\`pwd\`));`)).status).toBe('ok')
      expect(admitted).toBe(n)
    }
    admitted = 0
    expect((await run('sequential', 'for (let i=0; i<257; i++) await sh`pwd`;')).status).toBe('ok')
    expect(admitted).toBe(256)
    expect(refusals).toEqual([[1, expect.stringContaining('256 request attempts')]])
  } finally { runtime.dispose() }
})

test('queued requests preserve order, the 16-call window and fail-closed settlement', async () => {
  const runtime = createRuntime()
  try {
    for (const fail of [false, true]) {
      const admitted: number[] = []
      const release = Promise.withResolvers<void>()
      const refusals: number[] = []
      let active = 0, peak = 0
      const outcome = await runtime.run({
        cellId: fail ? 'fail-queued' : 'drain-queued', signal: new AbortController().signal,
        source: 'await Promise.all(Array.from({length: 43}, (_, i) => tools.call(i)))',
        dispatch: async request => {
          const index = request.payload as number
          admitted.push(index)
          peak = Math.max(peak, ++active)
          if (index === 15) release.resolve()
          await release.promise
          if (fail && index === 0) throw new RuntimeRequestError('stop at first failure')
          active--
          return index
        },
        onRefusal: count => refusals.push(count),
      })
      expect(outcome.status).toBe(fail ? 'error' : 'ok')
      expect(peak).toBe(16)
      expect(admitted).toEqual(Array.from({ length: fail ? 16 : 43 }, (_, i) => i))
      expect(refusals.reduce((n, count) => n + count, 0)).toBe(fail ? 27 : 0)
    }
  } finally { runtime.dispose() }
})
test('caught output budget errors report one omission, and empty authored host errors stay rejected', async () => {
  const runtime = createRuntime({ limits: { outputBytes: 128 } })
  const omissions: string[] = []
  try {
    const result = await runtime.run({
      cellId: 'budget', source: 'for (let i=0; i<5; i++) try { output(0) } catch {} await tools.call({})',
      signal: new AbortController().signal, dispatch: async () => { throw new RuntimeRequestError('') },
      onOmission(reason) { omissions.push(reason) },
    })
    expect(result).toMatchObject({ status: 'error', error: expect.stringContaining('without a message') })
    expect(omissions).toEqual([expect.stringContaining('192 bytes against the 128-byte')])
  } finally { runtime.dispose() }
})
test('no ambient host access or modules', async () => {
  const h = harness()
  try {
    expect((await h.run('output([typeof process, typeof Bun, typeof require, typeof fetch, typeof Worker]);')).status).toBe('ok')
    expect(h.outputs[0]?.value).toEqual(['undefined', 'undefined', 'undefined', 'undefined', 'undefined'])
    expect((await h.run('await import("node:fs")', 'b')).status).toBe('error')
  } finally { h.runtime.dispose() }
})
test('unexpected host exceptions stay private in guest catch and cell errors', async () => {
  const runtime = createRuntime()
  const outputs: RuntimeOutput[] = []
  const run = (cellId: string, source: string) => runtime.run({
    cellId, source, signal: new AbortController().signal, onOutput: value => outputs.push(value),
    dispatch: async () => { throw new Error('private host detail') },
  })
  try {
    expect((await run('catch', 'try { await tools.call({}); } catch (error) { output(error.message); }')).status).toBe('ok')
    expect(outputs.map(output => output.value)).toEqual(['Host request failed'])
    expect(await run('throw', 'await tools.call({});')).toMatchObject({ status: 'error', error: 'Host request failed' })
  } finally { runtime.dispose() }
})
test('a retained sh tag cannot dispatch from a cell without Bash', async () => {
  const runtime = createRuntime()
  const outputs: RuntimeOutput[] = []
  const requests: RuntimeRequest[] = []
  const run = (cellId: string, hasBash: boolean, source: string) => runtime.run({
    cellId, hasBash, source, signal: new AbortController().signal,
    onOutput: value => outputs.push(value),
    dispatch: async request => { requests.push(request); return null },
  })
  try {
    expect((await run('granted', true, 'const retainedTag = sh; output(typeof sh);')).status).toBe('ok')
    expect((await run('revoked', false, 'const result = await retainedTag`printf inert`; output([typeof sh, result]);')).status).toBe('ok')
    expect(requests).toEqual([])
    expect(outputs.map(output => output.value)).toEqual(['function', ['undefined', { isError: true, content: expect.stringContaining('requires a granted Bash tool') }]])
  } finally { runtime.dispose() }
})
test('unawaited requests drain before next admission', async () => {
  const h = harness()
  try {
    expect((await h.run('tools.call({first: true}).then(() => tools.call({second: true}));')).status).toBe('ok')
    expect(h.requests.map(r => r.cellId)).toEqual(['cell-1', 'cell-1'])
    expect((await h.run('output(1)', 'b')).status).toBe('ok')
  } finally { h.runtime.dispose() }
})
test('the final top-level expression selects its value once, including multiline await', async () => {
  const h = harness()
  try {
    expect((await h.run(`let calls = 0;
(
  ++calls,
  await tools.call({ calls })
) // trailing comment
`)).status).toBe('ok')
    expect(h.requests.map(request => request.payload)).toEqual([{ calls: 1 }])
    expect((await h.run('calls', 'count')).status).toBe('ok')
    expect((await h.run('"hello";;', 'literal')).status).toBe('ok')
    expect(h.outputs.map(({ kind, value }) => [kind, value])).toEqual([
      ['selected', { answer: 42 }], ['selected', 1], ['selected', 'hello'],
    ])
  } finally { h.runtime.dispose() }
})
test('explicit output takes precedence, and selected logs and the final result can both be delivered', async () => {
  const h = harness()
  try {
    expect((await h.run('output("manual"); 42;')).status).toBe('ok')
    expect((await h.run('tools.call({}).then(() => console.warn("late")); log("selected log"); self.log("self log"); 42;', 'late')).status).toBe('ok')
    expect((await h.run('return [console.tail(1), console.buffer(), console.dropped()];', 'console')).status).toBe('ok')
    expect((await h.run('tools.call({});', 'promise')).status).toBe('ok')
    expect((await h.run('void 0;', 'undefined')).status).toBe('ok')
    expect((await h.run('let silent = 42;', 'declaration')).status).toBe('ok')
    expect(h.outputs.map(({ kind, value }) => [kind, value])).toEqual([
      ['selected', 'manual'], ['console', 'selected log'], ['console', 'self log'], ['selected', 42],
      ['selected', ['late', 'late', 0]], ['selected', { answer: 42 }],
    ])
  } finally { h.runtime.dispose() }
})
test('private console bounds retained lines and reports dropped entries', async () => {
  const h = harness()
  try {
    expect((await h.run('for (let i = 0; i < 260; i++) console.debug(i);')).status).toBe('ok')
    expect(h.outputs).toEqual([])
    expect((await h.run('return [console.tail(2), console.buffer().split("\\n").length, console.dropped()];', 'buffer')).status).toBe('ok')
    expect(h.outputs.map(output => output.value)).toEqual([['258\n259', 256, 4]])
  } finally { h.runtime.dispose() }
})
test('implicit selection uses bounded serialization and skips non-JSON values', async () => {
  const h = harness({ messageBytes: 128, outputBytes: 128 })
  try {
    expect((await h.run('({ get x() { throw Error("getter ran"); } });')).status).toBe('ok')
    expect((await h.run(`new Proxy({ x: 1 }, { get: (target, key) => {
      if (key === 'toJSON') return () => tools.call({ unexpected: true });
      return target[key];
    } });`, 'proxy')).status).toBe('ok')
    expect((await h.run('"x".repeat(1000);', 'large')).status).toBe('error')
    expect(h.requests).toEqual([])
    expect(h.outputs).toEqual([])
    expect((await h.run('null;', 'next')).status).toBe('ok')
    expect(h.outputs.map(output => output.value)).toEqual([null])
  } finally { h.runtime.dispose() }
})
for (const source of ['while(true){}', 'await new Promise(()=>{});', 'await Promise.resolve().then(function again(){ return Promise.resolve().then(again) });', 'var junk=[]; while(true) junk.push(new Array(10000).fill(1));']) {
  test(`bounded runaway: ${source.slice(0, 45)}`, async () => {
    const h = harness({ wallTimeMs: 500, memoryBytes: 4 * 1024 * 1024 })
    const start = Date.now()
    try {
      expect(['limit', 'error']).toContain((await h.run(source)).status)
      expect(Date.now() - start).toBeLessThan(2500)
    } finally { h.runtime.dispose() }
  })
}
test('cancel during callback aborts host signal and kills retained state', async () => {
  const runtime = createRuntime()
  const controller = new AbortController()
  let hostSignal: AbortSignal | undefined
  const result = runtime.run({ cellId: 'a', source: 'await tools.call({});', signal: controller.signal, dispatch: async (_, signal) => {
    hostSignal = signal
    controller.abort()
    return new Promise(() => {})
  } })
  expect((await result).status).toBe('cancelled')
  expect(hostSignal?.aborted).toBe(true)
  expect((await runtime.run({ cellId: 'b', source: '', signal: new AbortController().signal, dispatch: async () => null })).status).toBe('disposed')
})
test('safe serialization rejects getters, cycles, special keys, and non-JSON', () => {
  const cyclic: unknown[] = []; cyclic.push(cyclic)
  for (const value of [cyclic, undefined, NaN, () => {}, JSON.parse('{"__proto__":1}'), { get x() { throw new Error('getter invoked') } }]) expect(() => encode(value, 100)).toThrow()
})
test('display retains optional array positions while omitting undefined object fields', async () => {
  const h = harness()
  try {
    expect(await h.run("const optional = [1, undefined, 'ok', { absent: undefined, nested: [, undefined, null, ''] }]; output(optional)"))
      .toMatchObject({ status: 'ok' })
    expect(await h.run(`
      if (optional[1] !== undefined || 0 in optional[3].nested || !Object.hasOwn(optional[3], 'absent')) {
        throw Error('display changed the notebook value');
      }
      return optional;
    `)).toMatchObject({ status: 'ok' })
    expect(await h.run('return [Promise.resolve(undefined), 7]')).toMatchObject({ status: 'ok' })
    const expected = [1, null, 'ok', { nested: [null, null, null, ''] }]
    expect(h.outputs.map(event => event.value)).toEqual([expected, expected, [null, 7]])
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('only display converts BigInt values and leaves unsupported inputs strict', async () => {
  const h = harness()
  try {
    expect(await h.run("output({ big: [9007199254740993n] }); output(-2n); console.log({ absent: undefined });"))
      .toMatchObject({ status: 'ok' })
    expect(await h.run('return { big: [9007199254740993n] }')).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(event => event.value)).toEqual([{ big: ['9007199254740993n'] }, '-2n', { big: ['9007199254740993n'] }])
    for (const [index, source] of [
      'await tools.call({ nested: { absent: undefined } });',
      'await tools.call({ nested: [undefined] });',
      'await tools.call({ nested: [9007199254740993n] });',
      'output(undefined);',
      'output({ invalid: () => {} });',
      'output({ get invalid() { return undefined; } });',
      'output({ constructor: undefined });',
    ].entries()) {
      expect((await h.run(source, `invalid-${index}`)).status).toBe('error')
    }
    expect(h.requests).toEqual([])
    expect(h.outputs).toHaveLength(3)
  } finally { h.runtime.dispose() }
})

test('explicit and implicit display render symbol values and nonfinite numbers without changing the notebook', async () => {
  const h = harness()
  try {
    expect(await h.run(`
      const label = Symbol('label'), hidden = Symbol('hidden');
      const saved = { values: [label, NaN, Infinity, -Infinity, 4, null],
        get [hidden]() { throw Error('symbol getter ran'); } };
      output(saved);
    `)).toMatchObject({ status: 'ok' })
    expect(await h.run(`
      const [key, nan, pos, neg] = saved.values;
      if (key !== label || !Number.isNaN(nan) || pos !== Infinity || neg !== -Infinity || !Object.hasOwn(saved, hidden)) {
        throw Error('display changed the notebook value');
      }
      return saved;
    `)).toMatchObject({ status: 'ok' })
    const expected = { values: ['Symbol(label)', 'NaN', 'Infinity', '-Infinity', 4, null] }
    expect(h.outputs.map(event => event.value)).toEqual([expected, expected])
    for (const [source, value] of [
      ["Symbol('a)b')", 'Symbol(a)b)'], ['Symbol()', 'Symbol()'],
      ['NaN', 'NaN'], ['Infinity', 'Infinity'], ['-Infinity', '-Infinity'],
    ] as const) {
      expect(await h.run(`output(${source})`)).toMatchObject({ status: 'ok' })
      expect(await h.run(source)).toMatchObject({ status: 'ok' })
      expect(h.outputs.slice(-2).map(event => event.value)).toEqual([value, value])
    }
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('requests reject symbol values, symbol keys, and nonfinite numbers rather than converting them', async () => {
  const h = harness()
  try {
    for (const value of ["Symbol('raw')", 'NaN', 'Infinity', '-Infinity']) {
      expect(await h.run(`await tools.call({ nested: [${value}] })`)).toMatchObject({
        status: 'error', error: 'Non-JSON data at 0',
      })
    }
    expect(await h.run("await tools.call({ [Symbol('raw')]: 'hidden' })")).toMatchObject({
      status: 'error', error: expect.stringContaining('Unsafe JSON key'),
    })
    expect(h.outputs).toEqual([])
    expect(h.requests).toEqual([])
    expect(await h.run('await tools.call({ nested: [0, "NaN", null] });')).toMatchObject({ status: 'ok' })
    expect(h.requests.map(request => request.payload)).toEqual([{ nested: [0, 'NaN', null] }])
  } finally { h.runtime.dispose() }
})

test('explicit display snapshots data without running getters or proxy traps', async () => {
  const h = harness()
  try {
    expect(await h.run(`
      const sparse = [, undefined, 'ok'];
      Object.setPrototypeOf(sparse, { get 0() { throw Error('inherited index ran'); } });
      Object.prototype.toJSON = () => { throw Error('object toJSON ran'); };
      Array.prototype.toJSON = () => { throw Error('array toJSON ran'); };
      output({ sparse, list: [undefined] });
      if (Object.hasOwn(globalThis, '__bridge')) throw Error('raw bridge exposed');
    `)).toMatchObject({ status: 'ok' })
    expect(await h.run(`output([{ get value() { throw Error('own getter ran'); } }]);`, 'getter'))
      .toMatchObject({ status: 'error', error: 'Non-data property at value' })
    expect(await h.run(`output([new Proxy({}, { ownKeys() { throw Error('ownKeys ran'); },
      getPrototypeOf() { throw Error('getPrototypeOf ran'); } })]);`, 'proxy'))
      .toMatchObject({ status: 'error', error: expect.stringMatching(/proxy/i) })
    expect(await h.run('const cycle = []; cycle[0] = cycle; output(cycle);', 'cycle'))
      .toMatchObject({ status: 'error', error: expect.stringContaining('Non-JSON data') })
    expect(h.outputs.map(event => event.value)).toEqual([{ sparse: [null, null, 'ok'], list: [null] }])
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test.each([
  ['shared', 108, 'Array(150_000).fill([])'],
  ['distinct', 88, 'Array.from({ length: 150_000 }, () => [])'],
] as const)('a large %s array display does not exhaust a busy notebook heap', async (_kind, heldMiB, expression) => {
  const h = harness()
  try {
    const retainedBytes = heldMiB * 1024 * 1024
    expect(await h.run(`let held = 'x'.repeat(${retainedBytes}); output(held.length);`)).toMatchObject({ status: 'ok' })
    expect(await h.run(`output(${expression});`)).toMatchObject({ status: 'ok' })
    expect(await h.run('output(held.length);')).toMatchObject({ status: 'ok' })
    const [before, repeated, after] = h.outputs.map(event => event.value)
    expect(before).toBe(retainedBytes)
    expect(JSON.stringify(repeated)).toBe('[' + '[],'.repeat(149_999) + '[]]')
    expect(after).toBe(before)
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
}, 15_000)

test('incremental display preserves escaping, array order, and private array properties', async () => {
  const h = harness()
  try {
    expect(await h.run(String.raw`
      const text = 'x'.repeat(4095) + '\ud83d\ude00' + '\ud800"\n\u0000\\';
      const array = Array(7);
      array[4] = undefined;
      array[2] = text;
      array['02'] = { ignored: 'not selected' };
      array[Symbol('hidden')] = 'also not selected';
      JSON.stringify = () => { throw Error('guest stringify ran'); };
      Array.prototype.join = () => { throw Error('guest join ran'); };
      output({ ['key"\n']: array });
    `)).toMatchObject({ status: 'ok' })
    const text = 'x'.repeat(4095) + '\ud83d\ude00' + '\ud800"\n\u0000\\'
    expect(h.outputs.map(event => event.value)).toEqual([{ ['key"\n']: [null, null, text, null, null, null, null] }])
    expect(await h.run("Object.defineProperty(array, 'extra', { enumerable: true, get() { throw Error('extra getter ran'); } }); output(array);")).toMatchObject({
      status: 'error', error: 'Non-data property at extra',
    })
    expect(h.outputs).toHaveLength(1)
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('shared display charges each expansion and reflects mutations between calls', async () => {
  const h = harness({ outputBytes: 1024 })
  try {
    expect(await h.run(`
      const shared = { text: 'x'.repeat(60) };
      const group = [shared, shared];
      let oversized = group;
      for (let i = 0; i < 25; i++) oversized = [oversized, oversized];
      try { output(oversized); }
      catch (error) {
        if (!error.message.includes('Selected output exceeds the 1024-byte output limit')) throw error;
      }
      shared.text = 'before';
      output(group);
      shared.text = 'after';
      output(group);
    `)).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(event => event.value)).toEqual([
      [{ text: 'before' }, { text: 'before' }], [{ text: 'after' }, { text: 'after' }],
    ])
    expect(await h.run(`
      let shallow = [shared];
      let deep = shallow;
      for (let i = 0; i < 63; i++) deep = [deep];
      output([shallow, deep]);
    `)).toMatchObject({ status: 'error', error: 'JSON nesting limit' })
    expect(h.outputs).toHaveLength(2)
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('unsafe output keys leave saved data available without weakening tool inputs', async () => {
  const h = harness()
  try {
    const failed = await h.run(`const saved = JSON.parse('{"reasons":{"__proto__":["seed"]}}'); output(saved)`)
    expect(failed.error).toContain('Unsafe JSON key at reasons: __proto__')
    expect(failed.error).toContain('Inspect saved values locally')
    const omitted: string[] = []
    const implicit = await h.runtime.run({
      source: 'saved', cellId: 'implicit', signal: new AbortController().signal,
      onOutput: value => h.outputs.push(value),
      dispatch: async () => null, onOmission: reason => omitted.push(reason),
    })
    expect(implicit.status).toBe('ok')
    expect(h.outputs).toHaveLength(0)
    expect(omitted).toEqual([expect.stringContaining('Inspect saved values locally')])
    expect((await h.run('output(saved.reasons["__proto__"].length)')).status).toBe('ok')
    expect(h.outputs.map(o => o.value)).toEqual([1])
    const rejected = await h.run('await tools.call(saved)')
    expect(rejected.error).toContain('Unsafe JSON key')
    expect(rejected.error).not.toContain('Inspect saved values locally')
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})

test('output and bridge payload caps', async () => {
  const h = harness({ messageBytes: 128, outputBytes: 128 })
  try {
    expect((await h.run('output("x".repeat(1000))')).status).toBe('error')
    expect(await h.run('output(Symbol("x".repeat(1000)))')).toMatchObject({
      status: 'error', error: expect.stringContaining('Selected output exceeds the 128-byte output limit'),
    })
    expect(await h.run('return Symbol("x".repeat(1000))')).toMatchObject({
      status: 'error', error: expect.stringContaining('128-byte implicit output limit'),
    })
    expect((await h.run('await tools.call({bad: undefined})', 'b')).status).toBe('error')
    expect(await h.run('output(Array(0xffffffff))', 'sparse-limit')).toMatchObject({
      status: 'error', error: expect.stringContaining('selected output limit'),
    })
    expect(await h.run('output(Array(30).fill(undefined))', 'serialized-limit')).toMatchObject({
      status: 'error', error: expect.stringContaining('Selected output exceeds the 128-byte output limit'),
    })
    expect(await h.run('output([undefined, "recovered"])', 'after-limits')).toMatchObject({ status: 'ok' })
    expect(h.outputs.map(event => event.value)).toEqual([[null, 'recovered']])
  } finally { h.runtime.dispose() }
})
test('old manually-resumed continuations never borrow newer admission', async () => {
  const h = harness()
  try {
    const first = await h.run('var release; var p = new Promise(r => release = r); p.then(() => tools.call({old: true})).catch(() => {});')
    expect(first.status).toBe('limit')
    expect(first.error).toContain('Unresolved guest continuation')
    expect((await h.run('release(); await tools.call({fresh: true});', 'b')).status).toBe('disposed')
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})
test('shared newer bridge cannot grant authority to the coordinator stale-callback repro', async () => {
  const h = harness()
  try {
    expect((await h.run('let release; let gate = new Promise(resolve => { release = resolve }); gate.then(() => globalThis.shared.call({stale:true})); output("saved");', 'first')).status).toBe('limit')
    expect((await h.run('globalThis.shared = tools; release(); await tools.call({current:true});', 'second')).status).toBe('disposed')
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})
for (const source of [
  'var release; (async () => { await {then(resolve){release=resolve}}; globalThis.shared.call({stale:true}); })();',
  'var release; async function old(){return {then(resolve){release=resolve}}}; old().then(()=>globalThis.shared.call({stale:true}));',
  'var release; const old = async () => ({then(resolve){release=resolve}}); old();',
  'var release; async function old(){return 1, {then(resolve){release=resolve}}}; old();',
  'var release; Promise.resolve().then(()=>({then(resolve){release=resolve}})).then(()=>globalThis.shared.call({stale:true}));',
  'var p = Promise.race([]);',
  'var p = new (Promise.resolve().constructor)(() => {});',
]) {
  test(`fence unresolved native/thenable continuation: ${source.slice(0, 55)}`, async () => {
    const h = harness()
    try {
      expect((await h.run(source)).status).toBe('limit')
      expect((await h.run('globalThis.shared=tools; if(typeof release==="function") release();', 'later')).status).toBe('disposed')
      expect(h.requests).toEqual([])
    } finally { h.runtime.dispose() }
  })
}
test('eval, constructor escape routes and stack manipulation cannot bypass fencing', async () => {
  const h = harness()
  try {
    const outcome = await h.run(`const constructors = [Function, (()=>{}).constructor, (async()=>{}).constructor, (function*(){}).constructor];
      for (const make of constructors) { let denied=false; try { make("return 1") } catch { denied=true } if(!denied) throw Error("escape"); }
      let denied=false; try { eval("1") } catch { denied=true } if(!denied) throw Error("eval escape");
      Error.prototype.stack = "cell-later.js:1"; Error.prepareStackTrace = () => "cell-later.js:1";
      let release; new Promise(resolve=>release=resolve).then(()=>globalThis.shared.call({stale:true}));`)
    expect(outcome.status).toBe('limit')
    expect(outcome.error).toContain('Unresolved guest continuation')
    expect((await h.run('globalThis.shared=tools; release();', 'later')).status).toBe('disposed')
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})
test('dynamic scope cannot shadow inserted promise tracking through computed keys', async () => {
  const h = harness()
  try {
    const result = await h.run('var release; with ({["__cmAdopt"]: value => value}) { (async () => { await {then(resolve){release=resolve}}; globalThis.shared.call({stale:true}); })(); }')
    expect(result.status).toBe('error')
    expect(result.error).toContain('Dynamic scope')
    expect(h.requests).toEqual([])
  } finally { h.runtime.dispose() }
})
test('drained manual promises and retained helpers remain persistent', async () => {
  const h = harness()
  try {
    expect((await h.run('const saved=17; const done=await new Promise(resolve=>resolve(saved)); async function helper(){await Promise.resolve(); return await tools.call({saved});} output(done);')).status).toBe('ok')
    expect((await h.run('await helper(); output(saved);', 'later')).status).toBe('ok')
    expect(h.requests.map(r => r.cellId)).toEqual(['later'])
  } finally { h.runtime.dispose() }
})
test('bridge values carry no admission; retained nested/class helpers use current drained owner', async () => {
  const h = harness()
  try {
    expect((await h.run(`globalThis.shared = tools;
      class Helper { async call(){ await Promise.resolve(); return tools.call({class:true}); } }
      const instance = new Helper();
      function factory(){ return async () => { await Promise.resolve(); return tools.call({nested:true}); }; }
      const nested = factory();`)).status).toBe('ok')
    expect((await h.run('await instance.call(); await nested(); await shared.call({shared:true});', 'later')).status).toBe('ok')
    expect(h.requests.map(r => r.cellId)).toEqual(['later', 'later', 'later'])
  } finally { h.runtime.dispose() }
})
test('host wall-time profiles allow bounded long-running background ownership', async () => {
  const runtime = createRuntime({ limits: { wallTimeMs: 2 * 60 * 60_000 } })
  try {
    expect((await runtime.run({ cellId: 'long-profile', source: 'await Promise.resolve();', signal: new AbortController().signal, dispatch: async () => null })).status).toBe('ok')
    expect(() => createRuntime({ limits: { wallTimeMs: 2 * 60 * 60_000 + 1 } })).toThrow('Invalid runtime limit')
  } finally { runtime.dispose() }
})
test('retained async and arrow helpers bind new invocation across awaits', async () => {
  const h = harness()
  try {
    expect((await h.run('async function helper(){ await Promise.resolve(); return tools.call({async: true}); } const arrow = async () => { await Promise.resolve(); return tools.call({arrow: true}); };')).status).toBe('ok')
    expect((await h.run('await helper(); await arrow();', 'b')).status).toBe('ok')
    expect(h.requests.map(r => r.cellId)).toEqual(['b', 'b'])
  } finally { h.runtime.dispose() }
})
test('parenthesized multiline declaration source attribution is preserved', async () => {
  const h = harness()
  try {
    expect((await h.run('const\n result = (\n await tools.call({})\n );\noutput(result);')).status).toBe('ok')
    expect(h.requests[0]?.line).toBe(3)
    expect(h.outputs[0]?.line).toBe(5)
    expect(h.outputs[0]?.value).toEqual({ answer: 42 })
  } finally { h.runtime.dispose() }
})
test('request and pending caps, retained heap cap, and session isolation', async () => {
  const h = harness({ totalRequests: 2, pendingRequests: 1, memoryBytes: 4 * 1024 * 1024 })
  const other = harness()
  try {
    expect((await h.run('await tools.call({}); await tools.call({}); await tools.call({});')).status).toBe('error')
    expect(h.requests).toHaveLength(2)
    expect((await h.run('await Promise.all([tools.call({}), tools.call({})]);', 'pending')).status).toBe('error')
    expect((await h.run('var retained = [];', 'allocate')).status).toBe('ok')
    let failed = false
    for (let i = 0; i < 20; i++) {
      const outcome = await h.run('retained.push(new Array(50000).fill(1));', `heap${i}`)
      if (outcome.status !== 'ok') { failed = true; break }
    }
    expect(failed).toBe(true)
    expect((await other.run('output(typeof retained);')).status).toBe('ok')
    expect(other.outputs[0]?.value).toBe('undefined')
  } finally { h.runtime.dispose(); other.runtime.dispose() }
})
test('engine timers remain responsive during guest synchronous runaway', async () => {
  const h = harness({ wallTimeMs: 500 })
  try {
    const outcome = h.run('while(true){}')
    const start = Date.now()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(Date.now() - start).toBeLessThan(250)
    expect((await outcome).status).toBe('limit')
  } finally { h.runtime.dispose() }
})

test('the in-flight window has a bounded serialized backlog and recovers cleanly', async () => {
  const runtime = createRuntime()
  const refusals: Array<[number, string]> = []
  try {
    const admitted: number[] = []
    const result = await runtime.run({
      cellId: 'queue-bytes', signal: new AbortController().signal,
      source: `
        const data = '🐈'.repeat(240 * 1024)
        const settled = await Promise.allSettled(Array.from({length:26}, async (_, i) => tools.call({i, data})))
        if (settled.filter(r => r.status === 'rejected').length !== 2) throw Error('wrong receipt count')
      `,
      dispatch: async request => {
        const { i, data } = request.payload as { i: number; data: string }
        if (data === '🐈'.repeat(240 * 1024)) admitted.push(i)
        return null
      },
      onRefusal: (count, reason) => refusals.push([count, reason]),
    })
    expect(result.status).toBe('ok')
    expect(admitted).toEqual(Array.from({ length: 24 }, (_, i) => i))
    expect(refusals).toEqual([[2, expect.stringContaining('queue is full')]])
    expect((await runtime.run({
      cellId: 'queue-after', signal: new AbortController().signal,
      source: 'return await tools.call(42)', dispatch: async req => req.payload,
    })).status).toBe('ok')
  } finally { runtime.dispose() }
})

const longLine = '/* ' + 'x'.repeat(220) + ' */ '
test.each([
  ['a short line', 'const a = [1]\nawait tools.call({})\na.mapp(x => x)', 'not a function\nLine 3: a.mapp(x => x)'],
  ['an async function', 'async function later() {\n  await 0\n  null.x\n}\nawait later()', "cannot read property 'x' of null\nLine 3: null.x"],
  ['a long one-line Script', longLine + '[1].map(x => x); const s = "a"; s.splitt(","); s.trim()', 'not a function\nLine 1 calls: .map, s.splitt, s.trim'],
  ['a long line without a call error', longLine + 'missing + 1', "'missing' is not defined"],
  ['a long line in a longer Script', longLine + '\n' + longLine + 'missing + 1', "'missing' is not defined\nLine 2"],
  ['a one-line function', 'const lines = text => text.splitt(",")\nconst text = "a,b"\nlines(text)', 'not a function\nIn lines, reached from:\nLine 3: lines(text)'],
  ['a syntax error', 'const a = 1\n  const b = call(;', 'SyntaxError: Unexpected token (2:17)\nconst b = call(;\n               ^'],
  ['an authored error', 'throw new Error("stopped")', 'stopped'],
])('an uncaught error points at its source: %s', async (_label, source, error) => {
  const h = harness()
  try {
    expect(await h.run(source)).toMatchObject({ status: 'error', error })
  } finally { h.runtime.dispose() }
})

test('an error in a function kept from an earlier Script does not quote the current source', async () => {
  const h = harness()
  try {
    expect(await h.run('function pick(value) {\n  return value.first.second\n}')).toMatchObject({ status: 'ok' })
    expect((await h.run('const one = 1\nconst two = 2\npick({})')).error)
      .toContain("cannot read property 'second' of undefined\nIn a function from an earlier Script, line 2")
    // The failing callback is in this Script, although a kept helper called it.
    expect(await h.run('function each(items, use) {\n  for (const item of items) use(item)\n}')).toMatchObject({ status: 'ok' })
    expect((await h.run('const one = 1\neach([one], item => item.nope())')).error)
      .toBe('not a function\nIn an unnamed function, reached from:\nLine 2: each([one], item => item.nope())')
  } finally { h.runtime.dispose() }
})

test('a named batch keeps the results that finished before one call failed', async () => {
  const runtime = createRuntime()
  const outputs: RuntimeOutput[] = []
  const run = (source: string, cellId: string) => runtime.run({
    source, cellId, signal: new AbortController().signal, onOutput: value => outputs.push(value),
    dispatch: async request => {
      if (JSON.stringify(request.payload).includes('bad')) { await Bun.sleep(20); throw new RuntimeRequestError('refused') }
      return { answer: 42 }
    },
  })
  try {
    expect((await run('const jobs = [tools.call({n: "good"}), tools.call({n: "bad"})]; await Promise.all(jobs)', 'batch')).status).toBe('error')
    expect((await run('output(await jobs[0])', 'later')).status).toBe('ok')
    expect(outputs.at(-1)?.value).toEqual({ answer: 42 })
  } finally { runtime.dispose() }
})
