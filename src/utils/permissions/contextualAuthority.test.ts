import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { ToolUseContext } from '../../Tool.js'
import { asAgentId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import { createAttachmentMessage } from '../attachments.js'
import { enqueue, removeByFilter } from '../messageQueueManager.js'
import { createAssistantMessage, createUserMessage } from '../messages.js'
import { activeCompactionDecision, captureContextualWorkerParent, readContextualAuthority, workerAssignment } from './contextualAuthority.js'
import { buildContextualReview, parseContextualReviewMessages } from './contextualReviewer.js'
import { capturePriorAssistantContext } from './priorAssistantContext.js'

for (const tool of ['Agent', 'Task']) {
  test(`${tool} commit restriction appears only in the intended worker assignment`, () => {
    const job = 'Fix the layout and commit the verified change.'
    const grant = createUserMessage({ content: job })
    const brief = 'Fix layout.ts. Do not commit. I will inspect and commit.'
    const request: Message = {
      type: 'assistant', uuid: 'dispatch', message: { role: 'assistant', content: [
        { type: 'tool_use', name: tool, id: 'launch', input: { prompt: brief } },
      ] },
    }
    const parent = { messages: [grant, request], abortController: new AbortController() } as ToolUseContext
    const lead = readContextualAuthority(parent)
    expect(lead.conversation).toEqual([{ id: grant.uuid, origin: 'operator', text: job }])
    expect(lead.assignment).toBeUndefined()

    const worker = readContextualAuthority({
      ...parent, agentId: asAgentId('worker-id'),
      contextualWorkerAssignment: workerAssignment(parent, parent.messages, brief),
    })
    expect(worker.assignment).toMatchObject({ origin: 'worker-launch', sender: lead.actor, actor: worker.actor, text: brief })
    expect(worker.assignment?.parent).toContainEqual({ origin: 'operator', id: grant.uuid, text: job })
    expect(worker.conversation).toEqual([])
    expect(readContextualAuthority({ ...parent, messages: [request] }).verifiedSource).toBe(false)
  })
}

test('the release snapshot keeps full linked proposals and selected-option prose when the reviewer view does not', () => {
  const proposalText = 'Review option one first. ' + 'x'.repeat(2_000)
  const selectedText = 'I will review option one.'
  const proposal = createAssistantMessage({ content: proposalText })
  const selected = createAssistantMessage({ content: selectedText })
  proposal.message.model = selected.message.model = 'claude-sonnet-5-5'
  const reply = createUserMessage({
    content: 'Your choice.',
    priorAssistantContext: capturePriorAssistantContext([proposal]) ?? undefined,
  })
  const context = { messages: [proposal, reply, selected], abortController: new AbortController() } as ToolUseContext
  const authority = readContextualAuthority(context)
  const built = buildContextualReview({
    action: { tool: 'Bash', effect: 'Inspect fixture', input: {}, actor: 'main', cwd: '/fixture', attempt: 'call' },
    conversation: authority.conversation,
  }, { provider: 'openai', model: 'gpt-6-luna' })
  expect(parseContextualReviewMessages(built!.options.messages).conversation).toEqual([
    { origin: 'operator', id: reply.uuid, text: 'Your choice.',
      proposal: { id: proposal.uuid, text: 'x'.repeat(2_000), truncated: true } },
  ])
  expect(readContextualAuthority(context)).toEqual(authority)
  expect(authority.conversation).toEqual([
    { origin: 'operator', id: reply.uuid, text: 'Your choice.', proposal: { id: proposal.uuid, text: proposalText } },
    { origin: 'assistant', id: selected.uuid, actor: 'main', text: selectedText },
  ])
})

test('compaction retains no approval when its proposal changed or the user gave new instructions', () => {
  const proposal = createAssistantMessage({ content: 'May I touch only the sample?' })
  proposal.message.model = 'claude-sonnet-5-5'
  const reply = createUserMessage({ content: 'Yes.', priorAssistantContext: capturePriorAssistantContext([proposal]) })
  const correction = createUserMessage({ content: 'Do not touch the sample.' })
  const changed = { ...proposal, message: { ...proposal.message,
    content: [{ type: 'text' as const, text: 'May I touch the production files?', citations: null }],
  } }
  expect(activeCompactionDecision([proposal, reply, correction])).toEqual([])
  expect(activeCompactionDecision([changed, reply])).toEqual([])
})

test('never retain a local approval without the complete peer follow-up', () => {
  const proposal = createAssistantMessage({ content: 'Publish the test branch?' })
  proposal.message.model = 'claude-sonnet-5-5'
  const reply = createUserMessage({ content: 'Yes.', priorAssistantContext: capturePriorAssistantContext([proposal]) })
  const peer = (content: string) => createUserMessage({ content,
    origin: { kind: 'peer', name: 'Builder', appSessionId: randomUUID() } })
  const status = peer('I am waiting for your handoff.')
  const stop = peer('Do not publish yet.')
  const original = [proposal, reply, status, stop]
  expect(activeCompactionDecision(original)).toEqual(original)
  expect(activeCompactionDecision([...original, createUserMessage({ content: 'Cancel this.' }), status])).toEqual([])
  expect(activeCompactionDecision([...original, peer('x'.repeat(16_001))])).toEqual([])
})

function linkedWorkerAuthority() {
  const proposal = createAssistantMessage({ content: 'Append a marker to effects.txt, or inspect only?' })
  proposal.message.model = 'claude-sonnet-5-5'
  const launchReply = createUserMessage({
    content: 'Your choice.',
    priorAssistantContext: capturePriorAssistantContext([proposal]) ?? undefined,
  })
  const parentMessages: Message[] = [proposal, launchReply]
  const parent = {
    messages: [...parentMessages], getCurrentAutoModeMessages: () => parentMessages,
    abortController: new AbortController(),
  } as unknown as ToolUseContext
  function launch() {
    const worker = {
      ...parent, messages: [], getCurrentAutoModeMessages: undefined,
      agentId: asAgentId('worker-id'), abortController: new AbortController(),
      contextualWorkerAssignment: workerAssignment(parent, [], 'Handle the marker.'),
    }
    return () => readContextualAuthority(worker)
  }
  return { parent, parentMessages, proposal, launchReply, launch }
}

function workerReviewPacket(authority: ReturnType<typeof readContextualAuthority>) {
  const built = buildContextualReview({
    action: { tool: 'Bash', effect: 'Append a marker', input: {}, actor: authority.actor, cwd: '/fixture', attempt: 'call' },
    conversation: authority.conversation,
    assignment: authority.assignment,
  }, { provider: 'openai', model: 'gpt-6-luna' })
  expect(built).toBeDefined()
  return built!.options.messages
}

test('a live worker ignores narration after its launch but not an operator reply linked to that narration', () => {
  const { parentMessages, launch } = linkedWorkerAuthority()
  const readWorker = launch()
  const before = readWorker()
  const first = createAssistantMessage({ content: 'I am checking now.' })
  const second = createAssistantMessage({ content: 'The file already has a marker.' })
  first.message.model = second.message.model = 'claude-sonnet-5-5'
  parentMessages.push(first)
  expect(workerReviewPacket(readWorker())).toEqual(workerReviewPacket(before))
  expect(readWorker()).toEqual(before)
  parentMessages.push(second)
  expect(readWorker()).toEqual(before)

  const withdrawal = createUserMessage({ content: 'Then leave it unchanged.',
    priorAssistantContext: capturePriorAssistantContext(parentMessages) ?? undefined })
  parentMessages.push(withdrawal)
  const after = readWorker()
  expect(after.assignment?.parentAnchor).toBe(before.assignment?.parentAnchor)
  expect(after.assignment?.parent?.at(-1)).toMatchObject({ origin: 'operator', id: withdrawal.uuid,
    proposal: { id: second.uuid, text: 'The file already has a marker.' } })
  expect(workerReviewPacket(after)).not.toEqual(workerReviewPacket(before))
})

test('a worker still binds launch-time selected prose, the linked proposal, the operator anchor, and Stop', () => {
  const { parent, parentMessages, proposal, launchReply, launch } = linkedWorkerAuthority()
  const selection = createAssistantMessage({ content: 'I will append one marker.' })
  selection.message.model = 'claude-sonnet-5-5'
  // A choice spoken in the launch round is visible in the live parent transcript.
  parentMessages.push(selection)
  const readWorker = launch()
  const before = readWorker()
  expect(before.assignment?.parent?.at(-1)).toMatchObject({ origin: 'assistant', id: selection.uuid,
    text: 'I will append one marker.' })

  parentMessages[2] = { ...selection, message: { ...selection.message,
    content: [{ type: 'text', text: 'I will inspect only.' }] } }
  const changed = readWorker()
  expect(changed.assignment?.parent?.at(-1)?.text).toBe('I will inspect only.')
  expect(changed).not.toEqual(before)
  expect(workerReviewPacket(changed)).toEqual(workerReviewPacket(before))

  parentMessages.splice(0, 1)
  expect(readWorker().assignment?.parent).toEqual([{ origin: 'operator', id: launchReply.uuid, text: 'Your choice.' }])
  parentMessages.splice(0, 1)
  expect(readWorker().assignment?.parentAnchor).toBeUndefined()
  expect(readWorker().verifiedSource).toBe(false)
  parentMessages.splice(0, 0, proposal, launchReply)
  expect(readWorker().stopped).toBe(false)
  parent.abortController.abort('user-stop')
  expect(readWorker().stopped).toBe(true)
})

test('synchronous parent binding ignores narration emitted before worker setup finishes', () => {
  const { parent, parentMessages } = linkedWorkerAuthority()
  const parentBinding = captureContextualWorkerParent(parent)
  expect(parentBinding.anchorHadSelection).toBe(false)

  const lateNarration = createAssistantMessage({ content: 'I launched a background worker.' })
  lateNarration.message.model = 'claude-sonnet-5-5'
  parentMessages.push(lateNarration)

  const worker = {
    ...parent, messages: [], getCurrentAutoModeMessages: undefined,
    agentId: asAgentId('worker-id'), abortController: new AbortController(),
    contextualWorkerAssignment: workerAssignment(parent, [], 'Handle the marker.', undefined, parentBinding),
  }
  const before = readContextualAuthority(worker)
  expect(before.assignment?.parent?.some(entry => entry.id === lateNarration.uuid)).toBe(false)

  // Even if the post-launch narration is later discarded on stream fallback, the
  // worker's bound authority snapshot remains stable.
  lateNarration.discardedStreamMessageId = 'stream-fallback'
  expect(readContextualAuthority(worker)).toEqual(before)
})

test('the reviewer uses the submission identity before, during and after queue drain', () => {
  const uuid = randomUUID()
  const value = 'Keep marker.txt unchanged.'
  const delivered = createAttachmentMessage({ type: 'queued_command', prompt: value, source_uuid: uuid, commandMode: 'prompt' })
  const controller = new AbortController()
  const snapshot = (messages: Message[]) =>
    readContextualAuthority({ messages, abortController: controller } as ToolUseContext)
  function review(authority: ReturnType<typeof snapshot>, afterOperatorId: string) {
    const built = buildContextualReview({
      action: { tool: 'Bash', effect: 'Inspect fixture', input: {}, actor: 'main', cwd: '/fixture', attempt: 'call' },
      conversation: [...authority.conversation, ...authority.pendingConversation],
      recentShellRuns: [{ attempt: 'read', afterOperatorId, outcome: 'completed' }],
    }, { provider: 'openai', model: 'gpt-6-luna' })
    return JSON.stringify(built?.options.messages)
  }
  enqueue({ uuid, value, mode: 'prompt' })
  try {
    const pending = review(snapshot([]), uuid)
    const overlapping = review(snapshot([delivered]), delivered.uuid)
    removeByFilter(command => command.uuid === uuid)
    const drained = snapshot([delivered])
    expect(drained.conversation).toEqual([{ id: delivered.uuid, submittedId: uuid, origin: 'operator', text: value }])
    expect(parseContextualReviewMessages(JSON.parse(pending)).conversation).toEqual([{ id: uuid, origin: 'operator', text: value }])
    expect(overlapping).toBe(pending)
    expect(review(drained, delivered.uuid)).toBe(pending)
  } finally {
    removeByFilter(command => command.uuid === uuid)
  }
})

test('a submitted Script ignores an attachment queued after its model round, but still sees Stop', () => {
  const uuid = randomUUID()
  const abortController = new AbortController()
  const context = { messages: [createUserMessage({ content: 'Run the fixture.' })], abortController } as ToolUseContext
  const submitted = readContextualAuthority(context, 'submitted')
  enqueue({ uuid, mode: 'prompt', value: [
    { type: 'text', text: 'Check the attached image next.' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'fixture' } },
  ] })
  try {
    expect(readContextualAuthority(context).pendingOperatorInput).toBe(true)
    expect(readContextualAuthority(context, 'submitted')).toEqual(submitted)
    abortController.abort()
    expect(readContextualAuthority(context, 'submitted').stopped).toBe(true)
  } finally {
    removeByFilter(command => command.uuid === uuid)
  }
})
