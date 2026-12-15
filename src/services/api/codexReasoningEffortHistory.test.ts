import { beforeEach, expect, test } from 'bun:test'
import { persistentProfile } from '../../utils/persistentMode.js'
import { mapEffortToCodex } from './codex-fetch-adapter.js'
import { clearCodexReasoningEffortHistory, prepareCodexReasoningEffort } from './codexReasoningEffortHistory.js'

const first = { role: 'user', content: 'First question.' }
const followUp = { role: 'user', content: 'Follow-up.' }
const update = (effort: string) => ({ type: 'configuration_update', reasoning: { effort } })
const request = (input: Array<Record<string, unknown>>, effort: string) => ({ input, reasoning: { effort } })

beforeEach(clearCodexReasoningEffortHistory)

test('a summary replays only matching Persistent changes and cannot supersede the parent request', () => {
  const key = 'main'
  const profile = persistentProfile('openai', 'gpt-6.3-astra')!
  const mode = { profile, step: { turnId: 'turn1', deadline: 500000, now: 10000 } }
  const later = { role: 'user', content: 'Later request' }
  const summarize = { role: 'user', content: 'Summarize' }
  prepareCodexReasoningEffort(key, request([first], 'low'), 'low')?.()
  prepareCodexReasoningEffort(key, request([first, followUp], 'disabled'), 'low', mode)?.()
  prepareCodexReasoningEffort(key, request([first, followUp, later], 'low'), 'low')?.()
  const completing = prepareCodexReasoningEffort(key, request([first, followUp, later], 'high'), 'low')
  const prefix = request([first, followUp, summarize], 'low')
  expect(prepareCodexReasoningEffort(key, prefix, 'low', undefined, 'compact')).toBeUndefined()
  const wire = JSON.stringify(prefix.input)
  expect(wire.match(/<current_time_reminder>/g)).toHaveLength(1)
  expect(wire.match(/no longer apply/g)).toHaveLength(1)
  expect(wire).not.toContain('Later request')
  expect(prefix.input.at(-1)).toEqual(update('low'))
  const beforeMode = request([first, summarize], 'low')
  prepareCodexReasoningEffort(key, beforeMode, 'low', undefined, 'compact')
  expect(beforeMode).toEqual(request([first, summarize], 'low'))
  completing?.()
  const next = request([first, followUp, later, { role: 'user', content: 'Continue' }], 'high')
  prepareCodexReasoningEffort(key, next, 'low')
  expect(next.input.at(-2)).toEqual(update('high'))
  expect(next.input.at(-1)?.content).toBe('Continue')
})

test('persistent and disabled select the same Astra backend effort', () => {
  for (const effort of ['persistent', 'disabled']) {
    expect(mapEffortToCodex(effort, 'gpt-6.3-astra')).toBe('disabled')
    expect(mapEffortToCodex(effort, 'gpt-6.2-sol')).toBeUndefined()
  }
})

test('a completed effort update survives a full send at its original boundary', () => {
  prepareCodexReasoningEffort('conversation', request([first], 'low'), 'low')?.()
  const changing = request([first, followUp], 'disabled')
  prepareCodexReasoningEffort('conversation', changing, 'low')?.()
  expect(changing).toEqual(request([first, followUp, update('disabled')], 'low'))

  const answer = { role: 'assistant', content: 'Answer.' }
  const replay = request([first, followUp, answer], 'high')
  prepareCodexReasoningEffort('conversation', replay, 'low')?.()
  expect(replay).toEqual(request([first, followUp, update('disabled'), answer, update('high')], 'low'))

  const compacted = request([{ role: 'user', content: 'Compacted history.' }], 'high')
  prepareCodexReasoningEffort('conversation', compacted, 'low')?.()
  expect(compacted).toEqual(request([{ role: 'user', content: 'Compacted history.' }], 'high'))
})

test('failed or cleared requests do not commit a reasoning pin', () => {
  const abandoned = prepareCodexReasoningEffort('conversation', request([first], 'high'), 'low')
  clearCodexReasoningEffortHistory()
  abandoned?.()
  prepareCodexReasoningEffort('conversation', request([first], 'low'), 'low')?.()
  prepareCodexReasoningEffort('conversation', request([first, followUp], 'disabled'), 'low')
  const unchanged = request([first, followUp], 'low')
  prepareCodexReasoningEffort('conversation', unchanged, 'low')?.()
  expect(unchanged).toEqual(request([first, followUp], 'low'))
})

test('a newer unchanged request supersedes an older effort change', () => {
  prepareCodexReasoningEffort('same-session', request([first], 'low'), 'low')?.()
  const completeOlder = prepareCodexReasoningEffort('same-session', request([first, followUp], 'disabled'), 'low')
  prepareCodexReasoningEffort('same-session', request([first, followUp], 'low'), 'low')?.()
  completeOlder?.()

  const next = request([first, followUp, { role: 'user', content: 'Next question.' }], 'low')
  const expected = structuredClone(next)
  prepareCodexReasoningEffort('same-session', next, 'low')?.()
  expect(next).toEqual(expected)
})

test('a mode transition belongs to its conversation, account, and model', () => {
  const routedKey = (conversation: string, account: string, model: string) =>
    JSON.stringify([conversation, account, model])
  const key = routedKey('chat-a', 'account-a', 'astra')
  prepareCodexReasoningEffort(key, request([first], 'low'), 'low')?.()
  prepareCodexReasoningEffort(key, request([first, followUp], 'disabled'), 'low')?.()
  for (const other of [
    routedKey('chat-b', 'account-a', 'astra'),
    routedKey('chat-a', 'account-b', 'astra'),
    routedKey('chat-a', 'account-a', 'other-model'),
  ]) {
    const body = request([first, followUp], 'high')
    prepareCodexReasoningEffort(other, body, 'low')?.()
    expect(body).toEqual(request([first, followUp], 'high'))
  }
  const continued = request([first, followUp], 'high')
  prepareCodexReasoningEffort(key, continued, 'low')?.()
  expect(continued).toEqual(request([first, followUp, update('disabled'), update('high')], 'low'))
})
