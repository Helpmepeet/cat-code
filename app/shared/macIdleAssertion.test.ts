import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { hasMacIdleAssertion, ownsMacIdleAssertion } from './macIdleAssertion'

const header = 'Listed by owning process:'
const row = '   pid 42(caffeinate): [0x00058c610001a224] 00:00:00 PreventUserIdleSystemSleep named: "caffeinate command-line tool"'
const summary = 'Assertion status system-wide:\n   PreventUserIdleSystemSleep      1'

test('reads the assertion type from the exact caffeinate owner row', () => {
  const output = [summary, header, row.replace('42(', '142('), row, 'Kernel Assertions: 0x4=USB'].join('\r\n')
  expect(ownsMacIdleAssertion(output, 42)).toBe(true)
  expect(ownsMacIdleAssertion(output, 142)).toBe(true)
  expect(ownsMacIdleAssertion(output, 2)).toBe(false)
})

test('rejects aggregate, out-of-section, malformed, and mismatched evidence', () => {
  for (const output of [
    '', summary, row, `${row}\n${header}`, `${header}\nKernel Assertions:\n${row}`,
    `${summary}\n${header}\n${row.replace('42(', '420(')}`,
    `${header}\n${row.replace('(caffeinate)', '(not-caffeinate)')}`,
    `${header}\n${row.replace('Sleep named', 'SleepProxy named')}`,
    `${header}\n${row.replace('00:00:00 ', '')}`,
    `${header}\n${row.replace('[0x00058c610001a224]', '[]')}`,
    `${header}\n${row.replace('PreventUserIdleSystemSleep', 'UserIsActive').replace('caffeinate command-line tool', 'PreventUserIdleSystemSleep')}`,
    `${header}\n${row.replace('PreventUserIdleSystemSleep', 'PreventUserIdleDisplaySleep')}\n${row.replace('42(', '421(')}`,
    `${header}\n   note: ${row}`,
  ]) expect(ownsMacIdleAssertion(output, 42)).toBe(false)
})

test('invalid PID and cancelled observations return false', async () => {
  const controller = new AbortController()
  for (const pid of [0, -1, NaN, 42.1, Infinity]) {
    expect(await hasMacIdleAssertion(pid, controller.signal)).toBe(false)
  }
  controller.abort()
  expect(await hasMacIdleAssertion(process.pid, controller.signal)).toBe(false)
})

async function startHelper() {
  const child = spawn('/usr/bin/caffeinate', ['-i', '-t', '8'], { stdio: 'ignore' })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  await once(child, 'spawn')
  return {
    pid: child.pid!,
    stop: async () => { child.kill('SIGKILL'); await closed },
  }
}

// Registration and release can lag spawn and exit respectively.
async function waitForAssertion(pid: number, expected: boolean, signal: AbortSignal) {
  while (true) {
    const present = await hasMacIdleAssertion(pid, signal)
    signal.throwIfAborted()
    if (present === expected) return
    await delay(25, undefined, { signal })
  }
}

test.skipIf(process.platform !== 'darwin')('both helpers hold idle assertions before the old helper retires', async () => {
  const deadline = AbortSignal.timeout(4_000)
  const old = await startHelper()
  let next: Awaited<ReturnType<typeof startHelper>> | undefined
  try {
    await waitForAssertion(old.pid, true, deadline)
    const cancelled = new AbortController()
    const pending = hasMacIdleAssertion(old.pid, cancelled.signal)
    cancelled.abort()
    expect(await pending).toBe(false)

    next = await startHelper()
    await waitForAssertion(next.pid, true, deadline)
    expect(await hasMacIdleAssertion(old.pid, deadline)).toBe(true)
    await old.stop()
    await waitForAssertion(old.pid, false, deadline)
    expect(await hasMacIdleAssertion(next.pid, deadline)).toBe(true)
  } finally {
    await Promise.all([old.stop(), next?.stop()])
  }
}, 10_000)
