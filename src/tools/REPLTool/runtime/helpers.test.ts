import { expect, test } from 'bun:test'
import { createRuntime } from './index'
import type { JsonValue, RuntimeCell, RuntimeLimits, RuntimeRequest } from './protocol'

function harness(
  respond: (request: RuntimeRequest, signal: AbortSignal) => JsonValue | Promise<JsonValue>,
  limits?: Partial<RuntimeLimits>,
) {
  const runtime = createRuntime({ limits })
  const requests: RuntimeRequest[] = []
  const output: JsonValue[] = []
  return {
    requests,
    output,
    dispose: () => runtime.dispose(),
    reserve: runtime.reserve,
    run: (cellId: string, source: string, grants: Pick<RuntimeCell, 'hasBash' | 'hasRead' | 'hasEdit'> = {},
      signal = new AbortController().signal) => runtime.run({
        cellId,
        source,
        signal,
        ...grants,
        onOutput: event => { output.push(event.value) },
        dispatch: async (request, signal) => {
          requests.push(request)
          return respond(request, signal)
        },
      }),
  }
}

test('temporary shell text results do not accumulate across cells', async () => {
  const text = 'a'.repeat(320 * 1024) + '\n'
  const h = harness(() => ({
    exitCode: 0, whole: true, truncated: true, stdout: 'preview', stderr: '', fullText: text,
  }), { memoryBytes: 4 * 1024 * 1024 })
  try {
    for (let i = 0; i < 16; i++) {
      expect(await h.run(`probe-${i}`, "output((await $('probe').text()).length)", { hasBash: true }))
        .toMatchObject({ status: 'ok' })
    }
    expect(h.output).toEqual(Array(16).fill(text.length))
    expect(h.requests).toHaveLength(16)
  } finally {
    h.dispose()
  }
})

test('saved shell text results still count toward the memory limit', async () => {
  const text = 'a'.repeat(320 * 1024) + '\n'
  const h = harness(() => ({
    exitCode: 0, whole: true, truncated: true, stdout: 'preview', stderr: '', fullText: text,
  }), { memoryBytes: 4 * 1024 * 1024 })
  try {
    const source = "const saved = []; for (let i = 0; i < 20; i++) saved.push(await $('probe').text());"
    expect(await h.run('saved', source, { hasBash: true }))
      .toMatchObject({ status: 'limit' })
  } finally {
    h.dispose()
  }
})

test('saved shell methods retain their result across cells', async () => {
  const h = harness(() => ({
    exitCode: 0, whole: true, truncated: true, stdout: 'preview', stderr: '', fullText: 'original',
  }))
  try {
    expect(await h.run('save', [
      'const pending = $("cmd");',
      'const read = pending.text;',
      'const quiet = pending.quiet;',
      'output(quiet() === pending);',
      'output(await read());',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(await h.run('reuse', `
      output([
        quiet() === pending, pending.quiet() === pending, await read(),
        await pending.text(), (await pending).stdout, pending.whole,
      ])
    `, { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.requests).toHaveLength(1)
    expect(h.output).toEqual([true, 'original', [true, true, 'original', 'original', 'preview', true]])
  } finally {
    h.dispose()
  }
})

test('readers attached after a failed shell job reject with the same error', async () => {
  const h = harness(() => ({
    exitCode: 2, stdout: 'out', stderr: 'err', whole: false,
  }))
  try {
    expect(await h.run('failure', [
      'const job = $("fail");',
      'let failure;',
      'try { await job; } catch (error) { failure = error; }',
      'try { await job.text(); } catch (error) { output([error === failure, error.exitCode]); }',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([[true, 2]])
    expect(h.requests).toHaveLength(1)
  } finally {
    h.dispose()
  }
})

test('sh.text reuses the eager Bash call and accepts empty command output', async () => {
  const h = harness(() => ({ isError: false, dataComplete: true, data: { stdout: '' } }))
  try {
    expect(await h.run('shell', [
      'const pending = sh`printf %s ${""}`;',
      'const full = await pending;',
      'output([full.isError, await pending.text(), await pending.text()]);',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([[false, '', '']])
    expect(h.requests).toHaveLength(1)
    expect(h.requests[0]).toMatchObject({ kind: 'shell', payload: { literals: ['printf %s ', ''], values: [''] } })
  } finally {
    h.dispose()
  }
})

test('shell tags accept synchronous batch options and flush in order before an explicit tool call', async () => {
  const h = harness(request => request.kind === 'tool' ? 'barrier' : {
    isError: true, exitCode: 2, stdout: '', stderr: 'fixture failure', whole: false,
  })
  try {
    expect(await h.run('batch', [
      'const args = ["first"];',
      'const jobs = [$`probe ${args}`, sh`probe second`];',
      'args[0] = "wrong";',
      'const env = { PROBE: "original" };',
      'const options = jobs.map((job, i) => job.cwd("/fixture/" + i).env(env).nothrow());',
      'env.PROBE = "wrong";',
      'const marker = tools.call("barrier");',
      'try { jobs[1].cwd("/too-late"); } catch (error) { output(error.message); }',
      'const last = $("probe last").cwd("/fixture/last").nothrow();',
      'const [a, b, c, d] = await Promise.all([...options, marker, last]);',
      'output([a.exitCode, b.isError, c, d.exitCode]);',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([expect.stringContaining('before awaiting'), [2, true, 'barrier', 2]])
    expect(h.requests.map(({ kind, line, payload }) => ({ kind, line, payload }))).toEqual([
      { kind: 'shell', line: 2, payload: { dollar: true, literals: ['probe ', ''], values: [['first']], cwd: '/fixture/0', env: { PROBE: 'original' } } },
      { kind: 'shell', line: 2, payload: { literals: ['probe second'], values: [], cwd: '/fixture/1', env: { PROBE: 'original' } } },
      { kind: 'tool', line: 7, payload: 'barrier' },
      { kind: 'shell', line: 9, payload: { dollar: true, command: 'probe last', cwd: '/fixture/last' } },
    ])
  } finally { h.dispose() }
})

test('unawaited shell tags start eagerly across a microtask and can overlap', async () => {
  const first = Promise.withResolvers<JsonValue>()
  const ok = { exitCode: 0, stdout: 'probe', whole: true }
  const h = harness(request => {
    const { command } = request.payload as { command: string }
    if (command === 'first') return first.promise
    first.resolve(ok)
    return ok
  })
  try {
    expect(await h.run('eager', [
      'const first = $("first");',
      'const second = $("second");',
      'first.cwd("/fixture/one");',
      'second.cwd("/fixture/two");',
      'await 0;',
      'try { second.env({ LATE: "yes" }); } catch (error) { output(error.message); }',
      'return "without awaiting the commands";',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([expect.stringContaining('before awaiting')])
    expect(h.requests.map(({ payload }) => payload)).toEqual([
      { dollar: true, command: 'first', cwd: '/fixture/one' },
      { dollar: true, command: 'second', cwd: '/fixture/two' },
    ])
  } finally { h.dispose() }
})

test('a failed synchronous shell batch does not submit pending commands or replay them', async () => {
  const h = harness(() => ({ exitCode: 0, stdout: 'fresh', whole: true }))
  try {
    expect(await h.run('failed', '$("never first"); $("never second"); throw Error("fixture failed");', { hasBash: true }))
      .toMatchObject({ status: 'error', error: expect.stringContaining('fixture failed') })
    expect(h.requests).toHaveLength(0)
    expect(await h.run('fresh', 'output(await $("fresh").text())', { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual(['fresh'])
    expect(h.requests.map(({ payload }) => payload)).toEqual([{ dollar: true, command: 'fresh', readFull: true }])
  } finally { h.dispose() }
})

test('cancelling a dispatched shell batch aborts both children without replaying them', async () => {
  const bothStarted = Promise.withResolvers<void>()
  const keeperStarted = Promise.withResolvers<void>()
  const finishKeeper = Promise.withResolvers<JsonValue>()
  const signals: AbortSignal[] = []
  const h = harness((request, signal) => {
    if (request.cellId === 'fresh') return { exitCode: 0, stdout: 'fresh', whole: true }
    if (request.cellId === 'keeper') {
      keeperStarted.resolve()
      return finishKeeper.promise
    }
    signals.push(signal)
    if (signals.length === 2) bothStarted.resolve()
    return new Promise<JsonValue>(resolve => {
      signal.addEventListener('abort', () => resolve({ exitCode: null }), { once: true })
    })
  })
  const controller = new AbortController()
  try {
    const done = h.run('cancelled', 'const jobs = [$("first"), $("second")]; await Promise.all(jobs); $("never");',
      { hasBash: true }, controller.signal)
    await bothStarted.promise
    const keeperSource = 'output(await tools.call("keep"));'
    const keeperSignal = new AbortController().signal
    const release = await h.reserve('keeper', keeperSource, keeperSignal)
    expect(release).toBeDefined()
    const keeper = h.run('keeper', keeperSource, {}, keeperSignal)
    release?.()
    await keeperStarted.promise
    controller.abort()
    expect(await done).toMatchObject({ status: 'cancelled', retained: true })
    expect(signals.every(signal => signal.aborted)).toBe(true)
    finishKeeper.resolve('kept')
    expect(await keeper).toMatchObject({ status: 'ok' })
    expect(await h.run('fresh', 'output(await $("fresh").text())', { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual(['kept', 'fresh'])
    expect(h.requests.filter(({ kind }) => kind === 'shell').map(({ payload }) => (payload as { command: string }).command))
      .toEqual(['first', 'second', 'fresh'])
  } finally { controller.abort(); h.dispose() }
})

test('only the automatic display of an unchanged dollar result folds its derived output', async () => {
  const h = harness(() => ({ stdout: 'captured', stderr: 'notice', exitCode: 0, whole: true, truncated: false }))
  try {
    const run = (id: string, code: string) => h.run(id, code, { hasBash: true })
    expect(await run('display', `const result = await $("echo value"); return {result, nested: [Promise.resolve(result)]}`)).toMatchObject({ status: 'ok' })
    const fields = { stdout: 'captured', stderr: 'notice', exitCode: 0, whole: true, truncated: false }
    const printable = 'captured\n[stderr] notice'
    const exact = { ...fields, output: printable }
    expect(h.output[0]).toEqual({ result: fields, nested: [fields] })
    expect(await run('explicit', 'output(result)')).toMatchObject({ status: 'ok' })
    expect(h.output[1]).toEqual(exact)
    expect(await run('project', 'return [{...result}, result.output, String(result), {output: "custom"}]')).toMatchObject({ status: 'ok' })
    expect(h.output[2]).toEqual([exact, printable, printable, {output: 'custom'}])
    expect(await run('edit', 'result.stdout = "different"; return result')).toMatchObject({ status: 'ok' })
    expect(h.output[3]).toEqual({ ...exact, stdout: 'different' })
    expect(await run('replace', 'result.stdout = "captured"; result.output = "changed"; return result')).toMatchObject({ status: 'ok' })
    expect(h.output[4]).toEqual({ ...fields, output: 'changed' })
    expect(h.requests).toHaveLength(1)
  } finally {
    h.dispose()
  }
})

test('sh.text refuses incomplete output even when the full result object is modified', async () => {
  const h = harness(() => ({
    isError: false,
    dataComplete: false,
    data: { stdout: 'partial' },
    textUnavailable: 'Full output saved to fixture.log (50000 bytes).',
  }))
  try {
    expect(await h.run('shell', [
      'const pending = sh`printf example`;',
      'const full = await pending;',
      'full.dataComplete = true;',
      'try { await pending.text(); } catch (error) { output(error.message); }',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual(['Full output saved to fixture.log (50000 bytes).'])
    expect(h.requests).toHaveLength(1)
  } finally {
    h.dispose()
  }
})

test('retained file and edit helpers respect the current cell grants', async () => {
  const h = harness(request => request.kind === 'file' ? 'from file\n' : { isError: false })
  try {
    expect(await h.run('granted', [
      'const handle = file("fixture.txt");',
      'const savedEdit = edit;',
      'output(await handle.text());',
      'await savedEdit("fixture.txt", "from", "to");',
    ].join('\n'), { hasRead: true, hasEdit: true })).toMatchObject({ status: 'ok' })
    expect(await h.run('ungranted', [
      'output([typeof file, typeof edit]);',
      'try { await handle.text(); } catch (error) { output(error.message); }',
      'try { await savedEdit("fixture.txt", "to", "from"); } catch (error) { output(error.message); }',
    ].join('\n'))).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([
      'from file\n',
      ['undefined', 'undefined'],
      expect.stringContaining('granted Read'),
      expect.stringContaining('granted Edit'),
    ])
    expect(h.requests).toEqual([
      expect.objectContaining({ kind: 'file', payload: { path: 'fixture.txt' } }),
      expect.objectContaining({ kind: 'edit', payload: { path: 'fixture.txt', oldString: 'from', newString: 'to' } }),
    ])
  } finally {
    h.dispose()
  }
})

test('notebook assignments to shortcut names still persist', async () => {
  const h = harness(() => 'unused')
  try {
    expect(await h.run('record', 'const file = "fixture.txt"; function edit() { return file; }', {
      hasRead: true, hasEdit: true,
    })).toMatchObject({ status: 'ok' })
    expect(await h.run('reuse', 'output([file, edit()]);')).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([['fixture.txt', 'fixture.txt']])
    expect(h.requests).toHaveLength(0)
  } finally {
    h.dispose()
  }
})

test('file text preserves literal characters across large response frames', async () => {
  const head = '\uFEFF\r\n"\'\\/; output("not executed"); {"value":false}\n'
  const boundary = 87381
  const tail = '\n}</script>\r\n\\\\"'
  const literal = head + 'a'.repeat(boundary - 1 - head.length) + '😀' + 'b'.repeat(300000) + tail
  const h = harness(request => {
    expect(request.kind).toBe('file')
    return literal
  })
  try {
    const result = await h.run('large-literal-file', `
      const text = await file("x").text()
      output([text.length, text.slice(0, ${head.length}), text.slice(-${tail.length}), text.slice(${boundary - 3}, ${boundary + 3})])
    `, { hasRead: true })
    expect(result.status).toBe('ok')
    expect(h.output).toEqual([[
      literal.length, head, tail, literal.slice(boundary - 3, boundary + 3),
    ]])
  } finally {
    h.dispose()
  }
})

test('distinct file text values survive sequential requests', async () => {
  const values = ['', 'false', 'a\0b', '\ud800']
  let next = 0
  const h = harness(request => {
    expect(request.kind).toBe('file')
    return values[next++]!
  })
  try {
    const result = await h.run('distinct-literal-files', `
      output(await file("empty").text())
      output(await file("false").text())
      output(await file("nul").text())
      output((await file("surrogate").text()).charCodeAt(0))
    `, { hasRead: true })
    expect(result.status).toBe('ok')
    expect(h.output).toEqual(['', 'false', 'a\0b', 0xd800])
    expect(next).toBe(values.length)
  } finally {
    h.dispose()
  }
})

test('a file response is charged for escaped JSON bytes before delivery', async () => {
  // The literal fits in the default helper budget. The JSON representation does not.
  const h = harness(() => '"'.repeat(5 * 1024 * 1024))
  try {
    const result = await h.run('file-escaped-limit', `
      try { output((await file("quoted").text()).length) }
      catch (error) { output(error.message) }
    `, { hasRead: true })
    expect(result.status).toBe('ok')
    expect(h.output).toEqual(['Host request failed'])
  } finally {
    h.dispose()
  }
})

test('eager shell text preserves large text independently of its preview receipt', async () => {
  const prefix = '\ufeff"quoted"\r\nconst fixture = 42;\n'
  const literal = prefix + 'a'.repeat(87380 - prefix.length) + '😀' + 'b'.repeat(300000) + '😺\n'
  const h = harness(request => {
    expect(request.kind).toBe('shell')
    return { exitCode: 0, whole: true, truncated: true, stdout: 'preview', stderr: '', fullText: literal }
  })
  try {
    expect(await h.run('large-shell', [
      'JSON.parse = () => { throw Error("guest parse"); };',
      'Object.defineProperty(Object.prototype, "fullText", { set() { throw Error("guest setter"); } });',
      'const job = $("probe");',
      'const textPromise = job.text();',
      'const receipt = await job;',
      'const text = await textPromise;',
      `output([text.length, text.slice(0, ${prefix.length}), text.slice(87379, 87383), text.slice(-3),`,
      '  receipt.stdout, receipt.whole, Object.prototype.hasOwnProperty.call(receipt, "fullText")]);',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([[literal.length, prefix, literal.slice(87379, 87383), '😺\n', 'preview', false, false]])
    expect(h.requests).toHaveLength(1)
  } finally { h.dispose() }
})

test('large shell text with NUL or a lone surrogate retains its exact code units', async () => {
  const literals = ['a'.repeat(300000) + '\0z', 'b'.repeat(300000) + '\ud800z']
  let calls = 0
  const h = harness(() => ({
    exitCode: 0, whole: true, truncated: true, stdout: 'preview', stderr: '', fullText: literals[calls++]!,
  }))
  try {
    expect(await h.run('large-fallback', [
      'for (let i = 0; i < 2; i++) {',
      '  const text = await $("probe").text();',
      '  output([text.length, text.charCodeAt(0), text.charCodeAt(300000), text.charCodeAt(300001)]);',
      '}',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([[300002, 97, 0, 122], [300002, 98, 0xd800, 122]])
    expect(h.requests.map(request => request.kind)).toEqual(['shell', 'shell'])
  } finally { h.dispose() }
})

test('large shell text still obeys the original JSON byte budget', async () => {
  const h = harness(() => ({
    exitCode: 0, whole: true, truncated: true, stdout: 'preview', stderr: '', fullText: '"'.repeat(5 * 1024 * 1024),
  }))
  try {
    expect(await h.run('shell-budget', [
      'try { await $("probe").text(); } catch (error) { output(error.message); }',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual(['Host request failed'])
    expect(h.requests).toHaveLength(1)
  } finally { h.dispose() }
})

test('late shell text reads saved output through the range request', async () => {
  let reads = 0
  const h = harness((): JsonValue => reads++ === 0 ? {
    exitCode: 0, whole: false, truncated: true, stdout: 'preview', stderr: '',
    spillToken: 'saved', spillComplete: true, savedBytes: 350000,
  } : { text: 'b'.repeat(350000), eof: true, nextOffset: 350000 })
  try {
    expect(await h.run('late-shell', [
      'const job = $("probe");',
      'await job;',
      'const text = await job.text();',
      'output([text.length, text.slice(-1)]);',
    ].join('\n'), { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([[350000, 'b']])
    expect(h.requests).toHaveLength(2)
    expect(h.requests[0]).toMatchObject({ kind: 'shell', payload: { dollar: true, command: 'probe' } })
    expect(h.requests[1]).toMatchObject({ kind: 'shell', payload: { op: 'readRange' } })
  } finally { h.dispose() }
})

test('large shell readers keep overlapping replies and their metadata separate', async () => {
  const first = Promise.withResolvers<JsonValue>()
  const h = harness(request => {
    const { command } = request.payload as { command: string }
    if (command === 'first') return first.promise
    first.resolve({ exitCode: 0, whole: true, stdout: 'one', fullText: '1'.repeat(300000) })
    // An oversized envelope must still arrive through the regular JSON path.
    return { exitCode: 0, whole: true, stdout: 'two'.repeat(100000), fullText: '2'.repeat(330000) }
  })
  try {
    expect(await h.run('interleaved', `
      const a = $("first"), b = $("second")
      const [one, two] = await Promise.all([a.text(), b.text()])
      output([one.length, one.slice(-1), (await a).stdout, two.length, two.slice(-1), (await b).stdout.length])
    `, { hasBash: true })).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([[300000, '1', 'one', 330000, '2', 300000]])
    expect(h.requests).toHaveLength(2)
  } finally { h.dispose() }
})
