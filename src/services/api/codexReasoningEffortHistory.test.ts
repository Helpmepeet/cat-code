import { beforeEach, expect, test } from 'bun:test'
import { mapEffortToCodex } from './codex-fetch-adapter.js'
import { clearCodexReasoningEffortHistory, prepareCodexReasoningEffort } from './codexReasoningEffortHistory.js'

const first = { role: 'user', content: 'First question.' }
const followUp = { role: 'user', content: 'Follow-up.' }
const update = (effort: string) => ({ type: 'configuration_update', reasoning: { effort } })
const request = (input: Array<Record<string, unknown>>, effort: string) => ({ input, reasoning: { effort } })

beforeEach(clearCodexReasoningEffortHistory)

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
