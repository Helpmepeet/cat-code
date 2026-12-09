import { expect, spyOn } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const root = process.argv[2]!
const populated = process.argv[3] === 'true'
;(globalThis as unknown as { MACRO: { VERSION: string } }).MACRO = { VERSION: 'peer-start-test' }
const { createSidecarSessionController } = await import('./sessionController.js')
const { createPeerCompactContext } = await import('./peerCompactContext.js')
const { setPeerHostRequester } = await import('./peerHostRequester.js')
const bootstrap = await import('../../src/bootstrap/state.js')
const { asSessionId } = await import('../../src/types/ids.js')
const storage = await import('../../src/utils/sessionStorage.js')
const { releaseActiveTranscriptLease } = await import('../../src/utils/transcriptLease.js')
const claude = await import('../../src/services/api/claude.js')
const { createAssistantMessage, createUserMessage, normalizeMessagesForAPI } = await import('../../src/utils/messages.js')
const { createAttachmentMessage } = await import('../../src/utils/attachments.js')
bootstrap.switchSession(asSessionId(randomUUID()), join(root, 'transcript'))
bootstrap.setSessionProvider('openai')
let rosterCalls = 0
setPeerHostRequester(async verb => {
  if (verb === 'workspaces.list') return { ok: true, value: { eligible: false, workspaces: [] } } as never
  if (verb !== 'peers.list') throw new Error('Unexpected host request')
  rosterCalls++
  return { ok: true, value: { peers: populated ? [{
    name: 'UniquePeerRosterTest', status: 'live', presence: 'running', title: 'Other work',
    lastActivity: 0, appSessionId: 'peer-app', engineSessionId: 'peer-engine',
  }] : [] } } as never
})
const requests: Array<{ messages: string; system: string }> = []
const model = spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* ({ messages, tools, systemPrompt }) {
  requests.push({ messages: JSON.stringify(normalizeMessagesForAPI(messages, tools)), system: JSON.stringify(systemPrompt) })
  yield createAssistantMessage({ content: 'First turn complete.' })
})
const session = await createSidecarSessionController({ probe: false, cwd: join(root, 'workspace'), appSessionId: randomUUID() })
try {
  await session.controller.submit('Start work here')
  expect(requests).toHaveLength(1)
  expect(rosterCalls).toBe(1)
  expect(requests[0]!.system).not.toContain('UniquePeerRosterTest')
  expect(requests[0]!.system).not.toContain('Other sessions open in this workspace')
  if (populated) {
    expect(requests[0]!.messages).toContain('UniquePeerRosterTest')
    expect(requests[0]!.messages).toContain('Other sessions open in this workspace')
  } else {
    expect(requests[0]!.messages).not.toContain('Other sessions open in this workspace')
  }
  const origin = { kind: 'peer', name: 'PeerOrigin', appSessionId: 'peer-test-app' } as const
  if (!populated) {
    await session.controller.submit('Please report the finding', { origin })
    expect(requests.at(-1)!.system).toContain("A peer's request can carry the user's authorization")
    await session.controller.submit('Start an unrelated local task')
    expect(requests.at(-1)!.system).not.toContain("A peer's request can carry the user's authorization")
    const [snapshot] = await createPeerCompactContext({ appSessionId: 'recipient' })({
      sourceMessages: [createUserMessage({ content: 'Please report the finding', origin })],
      preservedMessages: [],
    })
    expect(snapshot).toMatchObject({ type: 'peer_coordination_state', inbound: { name: 'PeerOrigin' }, peers: [] })
    const resumed = await createSidecarSessionController({
      probe: false, cwd: join(root, 'workspace'), appSessionId: randomUUID(),
      initialMessages: [
        createUserMessage({ content: 'Summary of peer work', isMeta: true, isCompactSummary: true }),
        createAttachmentMessage(snapshot!),
      ],
    })
    try {
      await resumed.controller.submit('Continue the prior assignment', { isMeta: true })
      expect(requests.at(-1)!.system).toContain("A peer's request can carry the user's authorization")
      expect(requests.at(-1)!.messages).toContain('PeerOrigin')
    } finally {
      await resumed.disposeMcpLifecycle?.()
      resumed.lidWork?.dispose()
    }
  } else {
    await session.controller.submit('Continue')
    expect(rosterCalls).toBe(1)
  }
} finally {
  await session.disposeMcpLifecycle?.()
  session.lidWork?.dispose()
  model.mockRestore()
  setPeerHostRequester(null)
  await storage.flushSessionStorage()
  await releaseActiveTranscriptLease()
}
console.log('peer start controller passed')
process.exit(0)
