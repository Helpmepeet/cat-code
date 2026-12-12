import { expect, test } from 'bun:test'
import { prepareCodexReasoningEffort } from '../services/api/codexReasoningEffortHistory.js'
import { createPersistentTurn, persistentProfile, validUtc } from './persistentMode.js'

const HOUR = 3_600_000
const profile = persistentProfile('openai', 'gpt-6.3-astra')!

test('the turn renews once from the current UTC reading', () => {
  let now = 0
  const turn = createPersistentTurn({ sessionId: 'session', turnId: 'turn-1', started: now }, () => now)
  expect(turn.step(profile).deadline).toBe(24 * HOUR)
  now = 12 * HOUR - 1000
  expect(turn.step(profile).deadline).toBe(24 * HOUR)
  now += 1000
  expect(turn.step(profile).deadline).toBe(36 * HOUR)
  now = -1
  expect(turn.step(profile).deadline).toBe(36 * HOUR)
  now = Number.NaN
  expect(turn.step(profile)).toEqual({ turnId: 'turn-1', now: undefined, deadline: 36 * HOUR })
  expect(validUtc(now)).toBe(false)
  now = 17 * HOUR
  expect(createPersistentTurn({ sessionId: 'session', turnId: 'late', started: 0 }, () => now).step(profile).deadline).toBe(41 * HOUR)
})

test('same-second turns and compacted context get full budget while ordinary steps clear it', () => {
  let now = 0
  const first = { role: 'user', content: 'First request' }
  const second = { role: 'user', content: 'Second request' }
  const turns = [createPersistentTurn({ sessionId: 'session', turnId: 'one', started: 0 }, () => now), createPersistentTurn({ sessionId: 'session', turnId: 'two', started: 0 }, () => now)]
  const key = crypto.randomUUID()
  function send(input: Array<Record<string, unknown>>, turn?: typeof turns[number]) {
    const body = { input, reasoning: { effort: turn ? 'disabled' : 'high' } }
    const mode = turn ? { step: turn.step(profile), profile } : undefined
    prepareCodexReasoningEffort(key, body, 'low', mode)?.()
    return JSON.stringify(body.input)
  }
  const sent = send([first], turns[0])
  expect(sent).toContain('<current_time_reminder>')
  expect(sent).toContain(profile.budgetInstructions)
  expect(send([first], turns[0])).toBe(sent)
  expect(send([first, second], turns[1]).split(profile.budgetInstructions)).toHaveLength(3)
  now = 12 * HOUR
  const renewed = send([first, second], turns[1])
  expect(renewed).toContain('1970-01-02 12:00:00 UTC')
  expect(renewed).toContain('replaces the previous task deadline')
  const compacted = send([second], turns[1])
  expect(compacted).toContain('1970-01-02 12:00:00 UTC')
  expect(compacted.split(profile.budgetInstructions)).toHaveLength(2)
  expect(send([second])).toContain('instructions and deadline no longer apply')
})
