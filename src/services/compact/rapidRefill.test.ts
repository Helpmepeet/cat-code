import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { AssistantMessage } from '../../types/message.js'
import { createCompactBoundaryMessage, createUserMessage, SYNTHETIC_MODEL } from '../../utils/messages.js'
import { annotateBoundaryWithPreservedSegment, buildPostCompactMessages } from './compact.js'
import { getRapidRefillDecision, recordRapidRefillCompaction } from './rapidRefill.js'

function response(id: string): AssistantMessage {
  return {
    type: 'assistant',
    uuid: `message-${id}`,
    message: {
      id,
      model: 'gpt-6.2-sol',
      content: [{ type: 'text', text: id }],
      stop_reason: 'end_turn',
    },
  }
}

function compact(consecutiveRefills: number, agentId?: string) {
  const summaryUuid = randomUUID()
  const summary = createUserMessage({ uuid: summaryUuid, content: 'Summary of previous work' })
  const retained = [response('retained-one'), response('retained-two'), response('retained-three')]
  return recordRapidRefillCompaction({
    boundaryMarker: annotateBoundaryWithPreservedSegment(
      createCompactBoundaryMessage('auto', 450_000),
      summaryUuid,
      retained,
    ),
    summaryMessages: [summary],
    messagesToKeep: retained,
    attachments: [],
    hookResults: [],
  }, consecutiveRefills, agentId)
}

test.each([0, 1, 2, 3, 4])(
  'counts %i completed response rounds after the preserved tail',
  rounds => {
    const messages = buildPostCompactMessages(compact(2))
    for (let i = 0; i < rounds; i++) {
      messages.push(createUserMessage({ content: 'Follow-up' }), response(String(i)))
    }
    const isRapid = rounds < 3
    expect(getRapidRefillDecision(messages)).toEqual({
      consecutiveRefills: isRapid ? 3 : 0,
      blocked: isRapid,
    })
  },
)

test('does not count duplicate blocks, missing retained tail, errors, or interrupted rounds', () => {
  const messages = buildPostCompactMessages(compact(2))
  messages.pop()
  const first = response('first')
  const synthetic = response('synthetic')
  synthetic.message.model = SYNTHETIC_MODEL
  const interrupted = response('interrupted')
  interrupted.message.stop_reason = null
  messages.push(
    first,
    { ...first, uuid: 'second-block-of-first' },
    response('second'),
    synthetic,
    interrupted,
    { ...response('api-error'), isApiErrorMessage: true },
    { ...response('virtual'), isVirtual: true },
  )
  expect(getRapidRefillDecision(messages).blocked).toBe(true)
  messages.push(response('third'))
  expect(getRapidRefillDecision(messages).blocked).toBe(false)
})

test('isolates worker progress and resets on a manual replacement', () => {
  const messages = buildPostCompactMessages(compact(2, 'worker-a'))
  expect(getRapidRefillDecision(messages).blocked).toBe(false)
  expect(getRapidRefillDecision(messages, 'worker-b').blocked).toBe(false)
  expect(getRapidRefillDecision(messages, 'worker-a').blocked).toBe(true)
  messages.push(createCompactBoundaryMessage('manual', 450_000))
  expect(getRapidRefillDecision(messages, 'worker-a').consecutiveRefills).toBe(0)
})

test('does not advance the active streak when a replacement is prepared but unused', () => {
  const active = buildPostCompactMessages(compact(1))
  const decision = getRapidRefillDecision(active)
  const unused = compact(decision.consecutiveRefills)
  expect(getRapidRefillDecision(active)).toEqual({ consecutiveRefills: 2, blocked: false })
  expect(getRapidRefillDecision(buildPostCompactMessages(unused)).blocked).toBe(true)
})
