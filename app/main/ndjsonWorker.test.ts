import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { spawn } from 'node:child_process'
import { runNdjsonWorker, type NdjsonWorkerOptions } from './ndjsonWorker.js'
import { createSingleFlightDriver } from './singleFlightDriver.js'

function fake(killThrows = false) {
  const child = Object.assign(new EventEmitter(), {
    pid: 987654, exitCode: null, signalCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill(signal: string) { signals.push(signal); if (killThrows) throw new Error('kill denied'); return true },
  })
  const signals: string[] = []
  return { child, signals, spawnWorker: (() => child) as unknown as typeof spawn }
}
function options(extra: Partial<NdjsonWorkerOptions> = {}): NdjsonWorkerOptions {
  return { command: process.execPath, args: [], cwd: process.cwd(), timeoutMs: 10,
    escalateKillAfterMs: 10, finalCloseWaitMs: 10, maxRecordBytes: 100,
    onRecord: () => 'continue', onOversizeRecord: () => {}, ...extra }
}

test('stdout frames split UTF-8 and coalesced records with a per-line byte cap', async () => {
  const fixture = fake()
  const lines: Buffer[] = []
  const task = runNdjsonWorker(options({
    ...fixture, maxRecordBytes: 5,
    onRecord: line => { lines.push(line); return 'continue' },
    onOversizeRecord: () => { throw new Error('unexpected oversized record') },
  }))
  for (const byte of Buffer.from('"界"')) fixture.child.stdout.write(Buffer.from([byte]))
  fixture.child.stdout.write('\n\nnull\ntrue\n"')
  fixture.child.stdout.write('x"\n界')
  fixture.child.emit('close', 0, null)
  expect((await task).trailingBytes).toBe(3)
  expect(lines.map(line => line.toString())).toEqual(['"界"', 'null', 'true', '"x"'])
  expect(fixture.signals).toEqual([])
})

test.each([
  { name: 'oversized line', end: '4\n1\n', expected: 'oversized', trailing: 2 },
  { name: 'oversized tail', end: '4', expected: 'oversized', trailing: 4 },
  { name: 'caller stop', end: '\n1\n', expected: '123', trailing: 2 },
])('stdout stops and counts remaining bytes on $name', async ({ end, expected, trailing }) => {
  const fixture = fake()
  const calls: string[] = []
  const task = runNdjsonWorker(options({
    ...fixture, maxRecordBytes: 3,
    onRecord: line => { calls.push(line.toString()); return 'stop' },
    onOversizeRecord: () => { calls.push('oversized') },
  }))
  fixture.child.stdout.write('123')
  fixture.child.stdout.write(end)
  fixture.child.stdout.write('2\n')
  fixture.child.emit('close', 0, null)
  expect((await task).trailingBytes).toBe(trailing)
  expect(calls).toEqual([expected])
  expect(fixture.signals).toEqual(['SIGTERM'])
})

test.each(['close', 'error'])('an old exit followed by delayed %s cannot release a replacement writer', async terminal => {
  const first = fake()
  const second = fake()
  const key = `delayed-${terminal}-generation`
  const a = runNdjsonWorker(options({ ...first, mutationKey: key, timeoutMs: 10_000 }))
  first.child.emit('exit', 0, null)
  const b = runNdjsonWorker(options({ ...second, mutationKey: key, timeoutMs: 10_000 }))
  if (terminal === 'close') {
    first.child.emit('close', 0, null)
    await a
  } else {
    first.child.emit('error', new Error('old worker error'))
    await expect(runNdjsonWorker(options({ ...fake(), mutationKey: key }))).rejects.toThrow('replacement is blocked')
    first.child.emit('close', 0, null)
    expect((await a).killError).toBeInstanceOf(Error)
  }
  try {
    await expect(runNdjsonWorker(options({ ...fake(), mutationKey: key }))).rejects.toThrow('replacement is blocked')
    first.child.emit('exit', 0, null)
    first.child.emit('close', 0, null)
    await expect(runNdjsonWorker(options({ ...fake(), mutationKey: key }))).rejects.toThrow('replacement is blocked')
  } finally {
    second.child.emit('close', 0, null)
    await b
  }
})
test('no-close settles with identity, signal order, cleanup and writer fence until confirmed exit', async () => {
  const fixture = fake()
  let disconnected = 0
  const input = options({ ...fixture, mutationKey: 'test-writer', connectInput: () => () => { disconnected++ } })
  const outcome = await runNdjsonWorker(input)
  expect(outcome.termination).toBe('unconfirmed')
  expect(outcome.pid).toBe(fixture.child.pid)
  expect(fixture.signals).toEqual(['SIGTERM', 'SIGKILL'])
  expect(disconnected).toBe(1)
  // Only the confirmation observer remains, not the settled close waiter.
  expect(fixture.child.listenerCount('close')).toBe(1)
  await expect(runNdjsonWorker(input)).rejects.toThrow('replacement is blocked')
  fixture.child.emit('exit', null, 'SIGKILL')
  expect(fixture.child.listenerCount('close')).toBe(0)
  const next = fake()
  const task = runNdjsonWorker(options({ ...next, mutationKey: 'test-writer' }))
  next.child.emit('close', 0, null)
  expect((await task).termination).toBe('confirmed')
})
test('kill errors still settle; abort and invalid records use bounded teardown', async () => {
  const fixture = fake(true)
  const controller = new AbortController()
  const task = runNdjsonWorker(options({ ...fixture, signal: controller.signal }))
  controller.abort()
  const outcome = await task
  expect(outcome.aborted).toBe(true)
  expect(outcome.killError).toBeInstanceOf(Error)
  expect(outcome.termination).toBe('unconfirmed')
  const invalid = fake()
  const invalidTask = runNdjsonWorker(options({ ...invalid, timeoutMs: 1000, onRecord: () => 'stop' }))
  invalid.child.stdout.write('invalid\n')
  expect((await invalidTask).timedOut).toBe(false)
  expect(invalid.signals).toEqual(['SIGTERM', 'SIGKILL'])
})
test('owned real TERM-ignoring process is killed and reaped on timeout and abort', async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController()
    const outcome = await runNdjsonWorker(options({
      args: ['-e', 'process.on("SIGTERM",()=>{}); console.log("ready"); setInterval(()=>{},1000)'],
      timeoutMs: 250, signal: controller.signal,
      onRecord: () => { if (abort) controller.abort(); return 'continue' },
    }))
    expect(outcome.termination).toBe('confirmed')
    expect(outcome.signal).toBe('SIGKILL')
    expect(abort ? outcome.aborted : outcome.timedOut).toBe(true)
  }
})
test('cooperative owned process closes on TERM', async () => {
  const outcome = await runNdjsonWorker(options({ args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 100, finalCloseWaitMs: 100 }))
  expect(outcome.termination).toBe('confirmed')
  expect(outcome.signal).toBe('SIGTERM')
})
test('default escalation bounds a stuck request and releases the caller single-flight slot', async () => {
  let runs = 0
  let finished!: () => void
  const done = new Promise<void>(resolve => { finished = resolve })
  const driver = createSingleFlightDriver({
    intervalMs: 60_000, logLabel: 'fixture',
    run: async () => {
      runs++
      if (runs === 2) { driver.stop(); finished(); return }
      const fixture = fake()
      const outcome = await runNdjsonWorker(options({ ...fixture, escalateKillAfterMs: undefined }))
      expect(outcome.timedOut).toBe(true)
      expect(outcome.termination).toBe('unconfirmed')
      expect(fixture.signals).toEqual(['SIGTERM', 'SIGKILL'])
    },
  })
  driver.start()
  driver.refreshNow()
  await done
  expect(runs).toBe(2)
})

test.each([undefined, '0', '37'])('worker allocator policy restores the supplied delay %s before bootstrap', async delay => {
  const entry = join(import.meta.dir, '../sidecar/workerRuntime.ts')
  const script = `
    const before = process.env.MIMALLOC_PURGE_DELAY
    await import(${JSON.stringify(entry)})
    console.log(JSON.stringify([
      before, process.env.MIMALLOC_PURGE_DELAY, process.env.CATCODE_SIDECAR_PURGE_DEFAULT,
    ]))
  `
  let observed: unknown
  const result = await runNdjsonWorker(options({
    timeoutMs: 5000,
    env: { MIMALLOC_PURGE_DELAY: delay, CATCODE_SIDECAR_PURGE_DEFAULT: '1' },
    args: ['-e', script],
    onRecord: line => { observed = JSON.parse(line.toString()); return 'continue' },
  }))
  expect(result.code).toBe(0)
  const initial = delay ?? (process.platform === 'darwin' ? '0' : null)
  expect(observed).toEqual([initial, delay ?? null, null])
})

test('an isolated worker receives only its explicit environment and cannot exceed an unmonitored RSS budget', async () => {
  const previous = process.env.PREVIEW_DOCUMENT_TEST_SECRET
  process.env.PREVIEW_DOCUMENT_TEST_SECRET = 'must-not-reach-parser'
  try {
    let observed: unknown = null
    const isolated = await runNdjsonWorker(options({
      timeoutMs: 1000, inheritEnv: false, env: { PREVIEW_ALLOWED: 'yes' },
      args: ['-e', `console.log(JSON.stringify({
        secret: process.env.PREVIEW_DOCUMENT_TEST_SECRET,
        allowed: process.env.PREVIEW_ALLOWED,
        delay: process.env.MIMALLOC_PURGE_DELAY,
        marker: process.env.CATCODE_SIDECAR_PURGE_DEFAULT,
      }))`],
      onRecord: line => { observed = JSON.parse(line.toString()); return 'continue' },
    }))
    expect(isolated.code).toBe(0)
    expect(observed).toEqual({ allowed: 'yes' })
    const limit = await runNdjsonWorker(options({
      timeoutMs: 5_000, maxRssBytes: 64 * 1024 * 1024,
      args: ['-e', 'const retained=Buffer.alloc(128*1024*1024,1);setInterval(()=>console.log(retained[0]),500)'],
    }))
    expect(limit.memoryExceeded || limit.memoryCheckFailed).toBe(true)
    expect(limit.timedOut).toBe(false)
    expect(limit.signal).toBe('SIGKILL')
    expect(limit.termination).toBe('confirmed')
    expect(() => process.kill(limit.pid!,0)).toThrow()
  } finally {
    if(previous === undefined) delete process.env.PREVIEW_DOCUMENT_TEST_SECRET
    else process.env.PREVIEW_DOCUMENT_TEST_SECRET=previous
  }
})
