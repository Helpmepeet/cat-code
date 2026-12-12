import { expect, test } from 'bun:test'
import { createRuntime } from './index.js'
import type { JsonValue, RuntimeCell, RuntimeRequest } from './protocol.js'
import { RuntimeRequestError } from './protocol.js'

function harness(respond: (request: RuntimeRequest) => JsonValue) {
  const runtime = createRuntime()
  const requests: RuntimeRequest[] = []
  const output: JsonValue[] = []
  return {
    requests, output,
    dispose: () => runtime.dispose(),
    run: (cellId: string, source: string, namedTools: RuntimeCell['namedTools']) => runtime.run({
      cellId, source, namedTools, signal: new AbortController().signal,
      onOutput: event => { output.push(event.value) },
      dispatch: async request => {
        requests.push(request)
        return respond(request)
      },
    }),
  }
}

test('tool shortcuts use current grants and preserve notebook assignments and bridge methods', async () => {
  let readGranted = true
  const h = harness(request => {
    if (!readGranted && request.kind === 'tool') throw new RuntimeRequestError('Tool grant ended.')
    return { isError: false, dataComplete: true, data: { path: 'fixture.txt' } }
  })
  try {
    const names = [
      ...['Read', 'list', '__proto__', 'then', 'Object', '$'].map(name => ({ name, mcp: false })),
      { name: 'mcp__fixture__read', mcp: true },
    ]
    expect(await h.run('granted', `
      const saved = tools.Read;
      const savedList = tools.list;
      const savedMcp = tools.mcp__fixture__read;
      const list = tools.list();
      list.push('invented');
      output([tools.list(), typeof tools.__proto__, typeof tools.then, typeof Object.keys, typeof tools.call]);
      output([await Read(), await tools.Read({file_path: 'fixture.txt'})]);
      const Read = 'a notebook shadow';
    `, names)).toMatchObject({ status: 'ok' })
    readGranted = false
    expect(await h.run('revoked', `
      const stale = await savedMcp().catch(error => error.message);
      output([Read, typeof tools.Read, tools.list(), savedList(), await saved(), stale]);
    `, [{ name: 'mcp__fixture__read', mcp: true }])).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([
      [names.map(tool => tool.name), 'undefined', 'undefined', 'function', 'function'],
      [{ path: 'fixture.txt' }, { path: 'fixture.txt' }],
      ['a notebook shadow', 'undefined', ['mcp__fixture__read'], ['mcp__fixture__read'],
        { error: 'Tool grant ended.' }, expect.stringContaining('grant or server')],
    ])
    expect(h.requests.map(request => request.payload)).toEqual([
      { name: 'Read', input: {}, nothrow: true },
      { name: 'Read', input: { file_path: 'fixture.txt' }, nothrow: true },
      { name: 'Read', input: {}, nothrow: true },
    ])
  } finally {
    h.dispose()
  }
})

test('retained MCP functions follow the current schema but never rebind after revocation or a principal change', async () => {
  const h = harness(() => ({ isError: false, structuredContentComplete: true, structuredContent: { ready: true } }))
  const original = { name: 'mcp__test__read', mcp: true, principal: 'engine-private-original' }
  const changed = { ...original, principal: 'engine-private-replacement' }
  try {
    expect(await h.run('first', 'const saved = tools.mcp__test__read;', [original])).toMatchObject({ status: 'ok' })
    expect(await h.run('next', 'await saved()', [{ ...original }])).toMatchObject({ status: 'ok' })
    expect(await h.run('other', 'await saved()', [changed])).toMatchObject({ status: 'error', error: expect.stringContaining('server') })
    expect(await h.run('revoked', 'void 0', [])).toMatchObject({ status: 'ok' })
    expect(await h.run('regranted', 'await saved()', [original])).toMatchObject({ status: 'error', error: expect.stringContaining('grant') })
    expect(h.output).toEqual([{ ready: true }])
    expect(h.requests).toHaveLength(1)
    expect(JSON.stringify(h.requests)).not.toContain('engine-private')
  } finally { h.dispose() }
})

test('late discovery updates an immutable tool view and retires revoked bindings', async () => {
  const runtime = createRuntime()
  const output: JsonValue[] = []
  const name = 'mcp__test__late'
  const entries = [{ name, mcp: true, principal: 'engine-private-only' }, { name: 'then', mcp: false }]
  let nativeCalls = 0
  try {
    expect(await runtime.run({
      cellId: 'late', signal: new AbortController().signal,
      source: `
        const view = tools;
        const listed = tools.list;
        await searchTools('late');
        const saved = view.mcp__test__late;
        output([await mcp__test__late(), listed(), typeof view.then, Reflect.set(view, 'fake', saved)]);
        await describeTool('removed');
        output([typeof mcp__test__late, typeof view.mcp__test__late, listed()]);
        await searchTools('late');
        output(await saved().catch(error => error.message));
        output(await view.mcp__test__late());
      `,
      onOutput: event => output.push(event.value),
      dispatch: async (request, _signal, publish) => {
        if (request.kind === 'tool') {
          return { isError: false, structuredContentComplete: true, structuredContent: { n: ++nativeCalls } }
        }
        const removed = (request.payload as { name?: string }).name === 'removed'
        publish(removed ? { add: [], remove: [name] } : { add: entries, remove: [] })
        return removed ? { error: 'Removed.' } : [{ name, about: 'Late tool', input: '{}' }]
      },
    })).toMatchObject({ status: 'ok' })
    expect(output).toEqual([
      [{ n: 1 }, [name, 'then'], 'undefined', false],
      ['undefined', 'undefined', ['then']],
      expect.stringContaining('grant or server'),
      { n: 2 },
    ])
    expect(nativeCalls).toBe(2)
    expect(JSON.stringify(output)).not.toContain('engine-private')
  } finally { runtime.dispose() }
})

test('an oversized discovery declaration leaves the usable public result intact', async () => {
  const runtime = createRuntime({ limits: { messageBytes: 256 } })
  const omissions: string[] = []
  const output: JsonValue[] = []
  try {
    expect(await runtime.run({
      cellId: 'bounded', signal: new AbortController().signal,
      source: `const found = await searchTools('late'); output([found[0].name, tools.list(), typeof tools.Tiny]);`,
      onOutput: event => output.push(event.value),
      onOmission: note => omissions.push(note),
      dispatch: async (_request, _signal, publish) => {
        publish({ add: [{ name: 'x'.repeat(260), mcp: true, principal: 'hidden' }, { name: 'Tiny', mcp: false }], remove: [] })
        return [{ name: 'Tiny', about: 'A short declaration', input: '{}' }]
      },
    })).toMatchObject({ status: 'ok' })
    expect(output).toEqual([['Tiny', ['Tiny'], 'function']])
    expect(omissions).toEqual([expect.stringContaining('discovery bridge limit')])
  } finally { runtime.dispose() }
})

test('revocation reaches the guest when the public reply fills the frame', async () => {
  const runtime = createRuntime({ limits: { messageBytes: 256 } })
  const output: JsonValue[] = []
  try {
    expect(await runtime.run({
      cellId: 'revoked-while-full', signal: new AbortController().signal,
      namedTools: [{ name: 'Gone', mcp: true, principal: 'opaque' }],
      source: `const report = await describeTool('Gone'); output([report.description.length, typeof Gone, tools.list()]);`,
      onOutput: event => output.push(event.value),
      dispatch: async (_request, _signal, publish) => {
        publish({ add: [], remove: ['Gone'] })
        return { description: 'x'.repeat(238) }
      },
    })).toMatchObject({ status: 'ok' })
    expect(output).toEqual([[238, 'undefined', []]])
  } finally { runtime.dispose() }
})

test('named methods deliver bounded tool values and parse only complete MCP failures', async () => {
  const h = harness(request => {
    const payload = request.payload as { name?: string; op?: string }
    if (payload.op === 'namedSearch') return [{ name: 'Read', about: 'Read a file', input: '{ file_path: string }' }]
    if (payload.op === 'namedDescribe') return { name: 'Read', description: 'Read a file', inputSchema: { type: 'object' } }
    switch (payload.name) {
      case 'mcp__test__structured': return { isError: false, structuredContentComplete: true, structuredContent: { result: 17 } }
      case 'mcp__test__failure': return { isError: true, contentComplete: true, content: '{"code":"closed"}' }
      case 'mcp__test__partial': return { isError: true, contentComplete: false, content: '{"code":"unverified"}' }
      case 'Read': return { isError: true, contentComplete: true, content: 'Read input required.' }
      default: return { isError: false, data: { secret: 'unverified preview' } }
    }
  })
  try {
    const names = ['Read', 'Incomplete', 'mcp__test__structured', 'mcp__test__failure', 'mcp__test__partial']
      .map(name => ({ name, mcp: name.startsWith('mcp__') }))
    expect(await h.run('results', `
      Object.prototype.dataComplete = true;
      const fail = async name => {
        try { await tools[name](); }
        catch (error) { return [error.message, error.detail ?? null]; }
      };
      output([
        await searchTools('Read', 1), await describeTool('Read'),
        await Read(), await Incomplete(), await mcp__test__structured(),
        await fail('mcp__test__failure'), await fail('mcp__test__partial'),
      ]);
    `, names)).toMatchObject({ status: 'ok' })
    expect(h.output).toEqual([[
      [{ name: 'Read', about: 'Read a file', input: '{ file_path: string }' }],
      { name: 'Read', description: 'Read a file', inputSchema: { type: 'object' } },
      { error: 'Read input required.' },
      { error: 'Complete structured tool data is unavailable. Use tools.call for the tool receipt.' },
      { result: 17 },
      ['{"code":"closed"}', { code: 'closed' }],
      ['{"code":"unverified"}', null],
    ]])
    expect(h.requests.slice(0, 2).map(request => request.payload)).toEqual([
      { op: 'namedSearch', query: 'Read', max: 1 }, { op: 'namedDescribe', name: 'Read' },
    ])
  } finally {
    h.dispose()
  }
})
