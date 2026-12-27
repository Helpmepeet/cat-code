import { expect, spyOn, test } from 'bun:test'
import { activeDeadline } from './activeDeadline'

function withClock(run: (clock: {
  advance: (ms: number) => void
  timers: Array<{ delay: number; deliver: () => void }>
}) => void) {
  let now = 0
  const timers: Array<{ delay: number; deliver: () => void }> = []
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const scheduler: { setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout> } = globalThis
  const schedule = spyOn(scheduler, 'setTimeout').mockImplementation((callback, delay) => {
    const timer = { delay, deliver: callback }
    timers.push(timer)
    return timer as unknown as ReturnType<typeof setTimeout>
  })
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(() => {})
  try {
    run({ advance: ms => { now += ms }, timers })
  } finally {
    clear.mockRestore()
    schedule.mockRestore()
    clock.mockRestore()
  }
}

test('timer delivery before the runnable budget elapses waits only for the remainder', () => {
  withClock(({ advance, timers }) => {
    let expiries = 0
    const deadline = activeDeadline(600_000, () => { expiries++ })
    deadline.resume()
    expect(timers[0]?.delay).toBe(600_000)

    advance(15_403)
    timers[0]!.deliver()
    expect(expiries).toBe(0)
    expect(timers[1]?.delay).toBe(584_597)

    advance(584_596.75)
    timers[1]!.deliver()
    expect(expiries).toBe(0)
    expect(timers[2]?.delay).toBe(1)

    advance(1)
    timers[2]!.deliver()
    expect(expiries).toBe(1)
    expect(timers).toHaveLength(3)
  })
})

test('a normally delivered timer expires the deadline once', () => {
  withClock(({ advance, timers }) => {
    let expiries = 0
    const deadline = activeDeadline(100, () => { expiries++ })
    deadline.resume()
    advance(100)
    timers[0]!.deliver()
    timers[0]!.deliver()
    expect(expiries).toBe(1)
    expect(timers).toHaveLength(1)
  })
})

test('pause and resume retain the remaining budget', () => {
  withClock(({ advance, timers }) => {
    let expiries = 0
    const deadline = activeDeadline(100, () => { expiries++ })
    deadline.resume()
    advance(40)
    expect(deadline.pause()).toBe(true)
    advance(1_000)
    timers[0]!.deliver()
    expect(expiries).toBe(0)

    deadline.resume()
    expect(timers[1]?.delay).toBe(60)
    advance(60)
    timers[1]!.deliver()
    expect(expiries).toBe(1)
  })
})

test('retired timers cannot expire or replace a resumed or disposed deadline', () => {
  withClock(({ advance, timers }) => {
    let expiries = 0
    const deadline = activeDeadline(100, () => { expiries++ })
    deadline.resume()
    advance(40)
    deadline.pause()
    deadline.resume()
    timers[0]!.deliver()
    expect(expiries).toBe(0)
    expect(timers).toHaveLength(2)

    deadline.dispose()
    advance(60)
    timers[1]!.deliver()
    expect(expiries).toBe(0)
    expect(timers).toHaveLength(2)
  })
})
