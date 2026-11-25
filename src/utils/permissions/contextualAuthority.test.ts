import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { ToolUseContext } from '../../Tool.js'
import { asAgentId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import { createAttachmentMessage } from '../attachments.js'
import { enqueue, removeByFilter } from '../messageQueueManager.js'
import { createAssistantMessage, createUserMessage } from '../messages.js'
import { readContextualAuthority, workerAssignment } from './contextualAuthority.js'
import { buildContextualReview } from './contextualReviewer.js'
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
  expect(JSON.parse(String(built?.options.messages[0]?.content)).conversation).toEqual([
    { origin: 'operator', id: reply.uuid, text: 'Your choice.',
      proposal: { id: proposal.uuid, text: 'x'.repeat(2_000), truncated: true } },
  ])
  expect(readContextualAuthority(context)).toEqual(authority)
  expect(authority.conversation).toEqual([
    { origin: 'operator', id: reply.uuid, text: 'Your choice.', proposal: { id: proposal.uuid, text: proposalText } },
    { origin: 'assistant', id: selected.uuid, actor: 'main', text: selectedText },
  ])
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
    return String(built?.options.messages[0]?.content)
  }
  enqueue({ uuid, value, mode: 'prompt' })
  try {
    const pending = review(snapshot([]), uuid)
    const overlapping = review(snapshot([delivered]), delivered.uuid)
    removeByFilter(command => command.uuid === uuid)
    const drained = snapshot([delivered])
    expect(drained.conversation).toEqual([{ id: delivered.uuid, submittedId: uuid, origin: 'operator', text: value }])
    expect(JSON.parse(pending).conversation).toEqual([{ id: uuid, origin: 'operator', text: value }])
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
