import { expect, test } from 'bun:test'
import { createRuntime } from './index'
import { DEFAULT_LIMITS, type JsonValue } from './protocol'

test('a notebook can retain and reuse five parsed tables with lookup indexes', async () => {
  const runtime = createRuntime()
  const selected: JsonValue[] = []
  const run = (cellId: string, source: string) => runtime.run({
    source, cellId, signal: new AbortController().signal,
    dispatch: async () => { throw Error('Unexpected tool call') },
    onOutput: ({ value }) => selected.push(value),
  })
  try {
    expect(await run('seed', `
      const text = JSON.stringify(Array.from({length:95000}, (_, id) => ({id,ok:1})))
      const data = JSON.parse(text)
      return data.length
    `)).toMatchObject({ status: 'ok' })
    for (let i = 2; i <= 5; i++) {
      expect(await run('table' + i, `
        const data${i} = JSON.parse(text)
        const byId${i} = new Map(data${i}.map(row => [row.id,row]))
        return byId${i}.size
      `)).toMatchObject({ status: 'ok' })
    }
    expect(await run('reuse', 'return [data[10].id, byId2.get(20).id, byId3.get(30).id, byId4.get(40).id, byId5.get(50).id]'))
      .toMatchObject({ status: 'ok' })
    expect(selected).toEqual([95000, 95000, 95000, 95000, 95000, [10, 20, 30, 40, 50]])
  } finally { runtime.dispose() }
}, 30_000)

test('small saved ranges cannot bypass accounting or prevent a real tool call', async () => {
  const runtime = createRuntime({ limits: { totalRequests: 2 } })
  let reads = 0
  const commands: string[] = []
  try {
    const result = await runtime.run({
      cellId: 'tiny', hasBash: true, signal: new AbortController().signal,
      source: `
        const out = await $("first")
        for (let i = 0; i < 4096; i++) await out.readRange(0, 4)
        let message
        try { await out.readRange(0, 4) } catch (error) { message = error.message }
        if (!message?.includes("Saved shell range budget exceeded")) throw Error("missing read limit")
        await $("second")
        let limit
        try { await $("third") } catch (error) { limit = error.message }
        if (!limit?.includes("2 request attempts")) throw Error("missing request limit")
      `,
      dispatch: async ({ payload }) => {
        const request = payload as { op?: string; command: string }
        if (request.op === 'readRange') {
          reads++
          return { text: 'head', nextOffset: 4 }
        }
        commands.push(request.command)
        return { exitCode: 0, stdout: '', spillToken: 'fixture', truncated: true }
      },
    })
    expect(result).toMatchObject({ status: 'ok' })
    expect(commands).toEqual(['first', 'second'])
    expect(reads).toBe(4096)
  } finally { runtime.dispose() }
}, 30_000)

test('log and explicit output share one serialized budget across frames and retain the earlier values', async () => {
  const runtime = createRuntime()
  const values: JsonValue[] = []
  const omissions: string[] = []
  try {
    const result = await runtime.run({
      cellId: 'mixed', signal: new AbortController().signal,
      source: `
        log({data:"x".repeat(300000)})
        output("b".repeat(1500000))
        try { output("c".repeat(600000)) } catch {}
        "suppressed"
      `,
      dispatch: async () => null, onOutput: ({ value }) => values.push(value),
      onOmission: reason => omissions.push(reason),
    })
    expect(result).toMatchObject({ status: 'ok' })
    expect(values).toEqual([JSON.stringify({ data: 'x'.repeat(300_000) }), 'b'.repeat(1_500_000)])
    expect(omissions).toEqual([expect.stringContaining(DEFAULT_LIMITS.outputBytes + '-byte combined')])
  } finally { runtime.dispose() }
})

test('an embedder can bound individual messages independently of the total output', async () => {
  const runtime = createRuntime({ limits: { messageBytes: 512, outputBytes: 1024 } })
  const values: JsonValue[] = []
  let calls = 0
  try {
    const result = await runtime.run({
      cellId: 'custom', signal: new AbortController().signal,
      source: `
        output("a".repeat(400))
        output("b".repeat(400))
        try { output("c".repeat(520)) } catch {}
        try { await tools.call("d".repeat(520)) } catch {}
      `,
      onOutput: ({ value }) => values.push(value),
      dispatch: async () => { calls++; return null },
    })
    expect(result).toMatchObject({ status: 'ok' })
    expect(calls).toBe(0)
    expect(values).toEqual(['a'.repeat(400), 'b'.repeat(400)])
  } finally { runtime.dispose() }
})
