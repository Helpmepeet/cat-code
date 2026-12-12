import { expect, test } from 'bun:test'
import { createSignal } from '../../utils/signal.js'
import { MAX_CLOCK_SLEEP_MS, PersistentSleepTool, waitForPersistentActivity } from './PersistentClockTool.js'

test('clock bounds are exact and reject non-integer durations', () => {
  for (const duration_ms of [0, -1, 0.5, MAX_CLOCK_SLEEP_MS + 1]) {
    expect(PersistentSleepTool.inputSchema.safeParse({ duration_ms }).success).toBe(false)
  }
  for (const duration_ms of [1, MAX_CLOCK_SLEEP_MS]) {
    expect(PersistentSleepTool.inputSchema.safeParse({ duration_ms }).success).toBe(true)
  }
})

test('sleep subscribes before inspecting activity, wakes once and releases its subscriber', async () => {
  const activity = createSignal()
  const abort = new AbortController()
  let now = 0
  let pending = false
  let activeSubscribers = 0
  const sleeping = waitForPersistentActivity(MAX_CLOCK_SLEEP_MS, abort.signal, () => pending, listener => {
    activeSubscribers++
    const unsubscribe = activity.subscribe(listener)
    return () => { activeSubscribers--; unsubscribe() }
  }, undefined, () => now)
  expect(activeSubscribers).toBe(1)
  activity.emit()
  expect(activeSubscribers).toBe(1)
  pending = true
  now = 10_000
  activity.emit()
  activity.emit()
  await expect(sleeping).resolves.toEqual({ interrupted: true, elapsed_ms: 10_000 })
  expect(activeSubscribers).toBe(0)
  await expect(waitForPersistentActivity(1, abort.signal, () => pending, activity.subscribe))
    .resolves.toMatchObject({ interrupted: true })
})

test('cancellation releases the wait and its timer', async () => {
  const abort = new AbortController()
  let subscribed = true
  const sleeping = waitForPersistentActivity(MAX_CLOCK_SLEEP_MS, abort.signal, () => false, () => () => { subscribed = false })
  abort.abort(new Error('Stop'))
  await expect(sleeping).rejects.toThrow('Stop')
  expect(subscribed).toBe(false)
})
