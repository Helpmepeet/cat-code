import { expect, test } from 'bun:test'
import { createRuntime } from './index'
import type { JsonValue, RuntimeCell, RuntimeRequest } from './protocol'

function harness(respond: (request: RuntimeRequest) => JsonValue) {
  const runtime = createRuntime()
  const requests: RuntimeRequest[] = []
  const output: JsonValue[] = []
  return {
    requests,
    output,
    dispose: () => runtime.dispose(),
    run: (cellId: string, source: string, grants: Pick<RuntimeCell, 'hasBash' | 'hasRead' | 'hasEdit'> = {}) =>
      runtime.run({
        cellId,
        source,
        signal: new AbortController().signal,
        ...grants,
        onOutput: event => { output.push(event.value) },
        dispatch: async request => {
          requests.push(request)
          return respond(request)
        },
      }),
  }
}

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
