import { expect, spyOn, test } from 'bun:test'
import { createCodeModeTaskSettlement } from './codeModeTaskWait.js'

test('settlement wakes current and later waiters', async () => {
  const run = createCodeModeTaskSettlement()
  const controller = new AbortController()
  const subscribed = spyOn(controller.signal, 'addEventListener')
  const unsubscribed = spyOn(controller.signal, 'removeEventListener')
  const pending = run.wait(600_000, controller.signal)
  expect(subscribed).toHaveBeenCalledTimes(1)
  run.settle()
  await pending
  await run.wait(600_000, controller.signal)
  expect(subscribed).toHaveBeenCalledTimes(1)
  expect(unsubscribed).toHaveBeenCalledTimes(1)
})

test('abort and timeout release the signal listener without settling the run', async () => {
  const run = createCodeModeTaskSettlement()
  const controller = new AbortController()
  const unsubscribed = spyOn(controller.signal, 'removeEventListener')
  await run.wait(1, controller.signal)
  const pending = run.wait(600_000, controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow()
  await expect(run.wait(600_000, controller.signal)).rejects.toThrow()
  expect(unsubscribed).toHaveBeenCalledTimes(2)
  const remaining = run.wait(600_000, new AbortController().signal)
  run.settle()
  await remaining
})
