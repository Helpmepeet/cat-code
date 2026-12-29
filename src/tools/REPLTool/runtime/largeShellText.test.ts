import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ShellSpillStore } from '../codeModeShellResult'
import { createRuntime } from './index'
import { HELPER_TEXT_BYTES, MAX_SHELL_FULL_TEXT_BYTES, MAX_SHELL_RANGE_BYTES, SHELL_TEXT_PREVIEW,
  shellRangeCharge, shellTextReaders, type JsonValue, type RuntimeRequest } from './protocol'

const MiB = 1024 * 1024

test('full requests charge the shell-only limit and leave the public range cap unchanged', () => {
  expect(shellRangeCharge('shell', { op: 'readRange', full: true, maxBytes: MAX_SHELL_FULL_TEXT_BYTES })).toBe(64 * MiB)
  expect(shellRangeCharge('shell', { op: 'readRange', maxBytes: MAX_SHELL_FULL_TEXT_BYTES })).toBe(MAX_SHELL_RANGE_BYTES)
  expect(HELPER_TEXT_BYTES).toBe(8 * MiB)
})

test('the private full reader still checks cell review, exact size, and current authorization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'script-shell-read-'))
  try {
    const path = join(root, 'capture')
    await writeFile(path, '🙂TAIL')
    const store = new ShellSpillStore()
    let allowed = true
    const signal = new AbortController().signal
    const spill = { path, stat: await lstat(path, { bigint: true }), complete: true }
    const token = store.remember(spill, 8, () => allowed, 'first')
    const read = (maxBytes: number, full = true) => store.readRange({ token, full, maxBytes }, 'later', signal, () => true)
    await expect(read(8)).rejects.toThrow('running Script')
    store.allowReuse('first')
    await expect(read(7)).rejects.toThrow('complete saved shell text is unavailable')
    await expect(read(MAX_SHELL_RANGE_BYTES + 1, false)).rejects.toThrow('range size')
    expect(await read(4, false)).toEqual({ text: '🙂', nextOffset: 4 })
    const reply = await read(8) as object
    const reader = shellTextReaders.get(reply)!
    expect(reply).toEqual({ nextOffset: 8 })
    expect(await reader.read(signal)).toBe('🙂TAIL')
    const prefix = store.remember({ ...spill, complete: false }, 8, () => true, 'later')
    await expect(store.readRange({ token: prefix, full: true, maxBytes: 8 }, 'later', signal, () => true))
      .rejects.toThrow('complete saved shell text is unavailable')
    allowed = false
    await expect(reader.read(signal)).rejects.toThrow('no longer available')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the raw shell reply keeps the public preview and releases the large transfer slot', async () => {
  const runtime = createRuntime()
  const data = '"'.repeat(9 * MiB) + '🙂TAIL'
  const selected: JsonValue[] = []
  const omissions: string[] = []
  let readings = 0
  try {
    const outcome = await runtime.run({
      cellId: 'large', signal: new AbortController().signal, hasBash: true,
      source:
        'const eager = $("eager"); const first = await eager.text(); const info = await eager;' +
        'const after = $("after"); const second = await after.text();' +
        'output([first.length, first.at(0), first.slice(-6), eager.whole, info.whole, info.text(), second === first, after.whole]);',
      dispatch: async () => {
        const reply = { whole: false, truncated: true, exitCode: 0, stdout: 'preview', stderr: '' }
        shellTextReaders.set(reply, { key: 'fullText', bytes: Buffer.byteLength(data), read: async () => { readings++; return data } })
        return reply
      },
      onOmission: note => omissions.push(note),
      onOutput: event => selected.push(event.value),
    })
    expect(outcome).toMatchObject({ status: 'ok' })
    expect(selected).toEqual([[data.length, '"', '🙂TAIL', true, false, 'preview', true, true]])
    expect(readings).toBe(2)
    expect(omissions).toEqual([])
  } finally { runtime.dispose() }
}, 15_000)

test('an explicit logical message limit declines an extended reply before reading it', async () => {
  const runtime = createRuntime({ limits: { messageBytes: 1024 } })
  const selected: JsonValue[] = []
  const omissions: string[] = []
  let readings = 0
  try {
    const outcome = await runtime.run({
      cellId: 'explicit-limit', signal: new AbortController().signal, hasBash: true,
      source: 'const run = $("cat log"); output([await run.text(), run.whole]);',
      dispatch: async () => {
        const reply = { whole: false, truncated: true, exitCode: 0, stdout: 'preview', stderr: '' }
        shellTextReaders.set(reply, { key: 'fullText', bytes: 9 * MiB, read: async () => { readings++; return '' } })
        return reply
      },
      onOmission: note => omissions.push(note),
      onOutput: event => selected.push(event.value),
    })
    expect(outcome).toMatchObject({ status: 'ok' })
    expect(selected).toEqual([['preview', false]])
    expect(readings).toBe(0)
    expect(omissions).toEqual([SHELL_TEXT_PREVIEW])
  } finally { runtime.dispose() }
})


test('a retained notebook value can decline raw shell text without resetting the worker', async () => {
  const runtime = createRuntime()
  const data = 'x'.repeat(16 * MiB)
  const selected: JsonValue[] = []
  const omissions: string[] = []
  const dispatch = async (request: RuntimeRequest): Promise<JsonValue> => {
    if ((request.payload as { op?: string }).op === 'readRange') {
      const reply = { nextOffset: data.length }
      shellTextReaders.set(reply, { key: 'text', bytes: data.length, read: async () => data })
      return reply
    }
    return { whole: false, truncated: true, exitCode: 0, stdout: 'preview', stderr: '',
      spillToken: 'test-token', savedBytes: data.length, spillComplete: true }
  }
  const run = (cellId: string, source: string) => runtime.run({
    cellId, source, signal: new AbortController().signal, hasBash: true, dispatch,
    onOmission: note => omissions.push(note), onOutput: event => selected.push(event.value),
  })
  try {
    expect(await run('full-heap', 'let ballast = "z".repeat(100 * 1024 * 1024); const a = $("first"); await a; output([await a.text(), a.whole]);'))
      .toMatchObject({ status: 'ok' })
    expect(await run('available-heap', 'const retained = ballast.length; ballast = ""; output([retained, (await a.text()).length, a.whole]);'))
      .toMatchObject({ status: 'ok' })
    expect(selected).toEqual([['preview', false], [100 * MiB, data.length, true]])
    expect(omissions).toEqual([SHELL_TEXT_PREVIEW])
  } finally { runtime.dispose() }
}, 15_000)

test('a busy eager reader can retry after the only extended transfer slot becomes free', async () => {
  const runtime = createRuntime()
  const data = 'x'.repeat(9 * MiB)
  const selected: JsonValue[] = []
  const omissions: string[] = []
  let reads = 0
  const { promise, resolve } = Promise.withResolvers<void>()
  try {
    const outcome = await runtime.run({
      cellId: 'overlap', signal: new AbortController().signal, hasBash: true,
      source: 'const a = $("first"), b = $("second");' +
        'const first = a.text(), second = b.text();' +
        'output([(await first).length, await second, a.whole, b.whole]);',
      dispatch: async request => {
        const reply = { whole: false, truncated: true, exitCode: 0, stdout: 'preview', stderr: '',
          spillToken: 'verified', savedBytes: data.length, spillComplete: true }
        // Let the first reader claim its transfer slot before the second
        // dispatch returns, and hold it until the second arrives.
        if ((request.payload as { command?: string }).command === 'second') setTimeout(resolve, 0)
        shellTextReaders.set(reply, { key: 'fullText', bytes: data.length, read: async () => { reads++; await promise; return data } })
        return reply
      },
      onOmission: note => omissions.push(note), onOutput: event => selected.push(event.value),
    })
    expect(outcome).toMatchObject({ status: 'ok' })
    expect(selected).toEqual([[data.length, 'preview', true, false]])
    expect(reads).toBe(1)
    expect(omissions).toEqual([SHELL_TEXT_PREVIEW])
    const again = await runtime.run({
      cellId: 'retry', signal: new AbortController().signal, hasBash: true,
      source: 'const texts=await Promise.all([b.text(),b.text()]); output([texts[0].length,texts[0]===texts[1],b.whole,(await b).whole]);',
      dispatch: async request => {
        expect(request.payload).toEqual({ op: 'readRange', token: 'verified', full: true, maxBytes: data.length })
        const reply = { nextOffset: data.length }
        shellTextReaders.set(reply, { key: 'text', bytes: data.length, read: async () => { reads++; return data } })
        return reply
      },
      onOutput: event => selected.push(event.value),
    })
    expect(again).toMatchObject({ status: 'ok' })
    expect(selected[1]).toEqual([data.length, true, true, false])
    expect(reads).toBe(2)
  } finally { runtime.dispose() }
}, 15_000)

test('NUL escaping cannot queue an extended reply behind an active transfer', async () => {
  const runtime = createRuntime()
  const selected: JsonValue[] = []
  const hold = Promise.withResolvers<void>()
  const raw = 'x'.repeat(9 * MiB)
  const escaped = '\0'.repeat(4 * MiB)
  try {
    const outcome = await runtime.run({
      cellId: 'encoded-overlap', signal: new AbortController().signal, hasBash: true,
      source: 'const a = $("raw"), b = $("escaped");' +
        'const x = a.text(), y = b.text(); output([(await x).length, (await y).length, a.whole, b.whole]);',
      dispatch: async request => {
        const first = (request.payload as { command: string }).command === 'raw'
        const reply = { whole: false, truncated: true, exitCode: 0, stdout: 'preview', stderr: '' }
        shellTextReaders.set(reply, { key: 'fullText', bytes: first ? raw.length : escaped.length, read: async () => {
          if (first) { await hold.promise; return raw }
          setTimeout(hold.resolve, 0)
          return escaped
        } })
        return reply
      },
      onOutput: event => selected.push(event.value),
    })
    expect(outcome).toMatchObject({ status: 'ok' })
    expect(selected).toEqual([[raw.length, 'preview'.length, true, false]])
  } finally { hold.resolve(); runtime.dispose() }
}, 15_000)
