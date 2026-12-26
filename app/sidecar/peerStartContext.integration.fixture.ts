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
const { isDeferredTool } = await import('../../src/tools/ToolSearchTool/prompt.js')
const { DESKTOP_PEER_TOOLS } = await import('../../src/constants/peerTools.js')
const claude = await import('../../src/services/api/claude.js')
const { translateToCodexBody } = await import('../../src/services/api/codex-fetch-adapter.js')
const { reconcileCanonicalDelta } = await import('../../src/services/api/codex-websocket-transport.js')
const { createAssistantMessage, createUserMessage, normalizeMessagesForAPI } = await import('../../src/utils/messages.js')
const { createAttachmentMessage } = await import('../../src/utils/attachments.js')
bootstrap.switchSession(asSessionId(randomUUID()), join(root, 'transcript'))
bootstrap.setSessionProvider('openai')
let rosterCalls = 0
const postedNotices: unknown[] = []
const notice = { doing: 'Reviewing the workspace tests. Read only.' }
setPeerHostRequester(async (verb, args) => {
  if (verb === 'workspaces.list') return { ok: true, value: { eligible: false, workspaces: [] } } as never
  if (verb === 'peer.announce') {
    postedNotices.push(args)
    return { ok: true, value: { postedAt: 1 } } as never
  }
  if (verb !== 'peers.list') throw new Error('Unexpected host request')
  rosterCalls++
  return { ok: true, value: { peers: populated ? [{
    name: 'UniquePeerRosterTest', status: 'live', presence: 'running', title: 'Other work',
    lastActivity: 0, appSessionId: 'peer-app', engineSessionId: 'peer-engine',
  }] : [] } } as never
})
const requests: Array<{ eagerPeers: number; messages: string; system: string; input: Record<string, unknown>[] }> = []
const model = spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* ({ messages, tools, systemPrompt, openAIInstructionAssembly }) {
  const normalized = normalizeMessagesForAPI(messages, tools)
  const { codexBody } = translateToCodexBody({
    model: 'gpt-6.1-sol',
    _openaiInstructionAssembly: {
      ...openAIInstructionAssembly,
      inputMessages: normalized.map(turn => turn.message),
    },
  })
  const eagerPeers = tools.filter(tool => DESKTOP_PEER_TOOLS.has(tool.name) && !isDeferredTool(tool)).length
  requests.push({ eagerPeers, messages: JSON.stringify(normalized), system: JSON.stringify(systemPrompt), input: codexBody.input as Record<string, unknown>[] })
  yield createAssistantMessage({ content: populated && requests.length === 1
    ? [{ type: 'tool_use', id: 'call_notice', name: 'Announce', input: notice }]
    : 'Turn complete.' })
})
const session = await createSidecarSessionController({ probe: false, cwd: join(root, 'workspace'), appSessionId: randomUUID() })
try {
  await session.controller.submit(populated ? 'Post our scope on the workspace roster.' : 'Start work here')
  expect(requests[0]!.eagerPeers).toBe(populated ? 5 : 0)
  expect(requests).toHaveLength(populated ? 2 : 1)
  expect(rosterCalls).toBe(1)
  expect(requests[0]!.system).not.toContain('UniquePeerRosterTest')
  expect(requests[0]!.system).not.toContain('Other sessions open in this workspace')
  if (populated) {
    expect(requests[0]!.messages).toContain('UniquePeerRosterTest')
    expect(requests[0]!.messages).toContain('Other sessions open in this workspace')
    expect(postedNotices).toEqual([notice])
    const [first, next] = requests
    const announcement = { type: 'function_call', call_id: 'call_notice', name: 'Announce', arguments: JSON.stringify(notice) }
    expect(next!.input[0]).toEqual(first!.input[0])
    const continuation = reconcileCanonicalDelta(next!.input, first!.input, [announcement])
    expect(continuation.mismatchReason).toBeNull()
    expect(continuation.delta?.[0]).toMatchObject({ type: 'function_call_output', call_id: 'call_notice' })

    const [firstDeveloper, ...remaining] = next!.input
    const changedDeveloper = { ...firstDeveloper, content: [{ type: 'input_text', text: 'Revised instructions.' }] }
    expect(reconcileCanonicalDelta([changedDeveloper, ...remaining], first!.input, [announcement]))
      .toEqual({ delta: null, mismatchReason: 'developer_context_changed index=0' })
  } else {
    expect(requests[0]!.messages).not.toContain('Other sessions open in this workspace')
  }
  const origin = { kind: 'peer', name: 'PeerOrigin', appSessionId: 'peer-test-app' } as const
  if (!populated) {
    await session.controller.submit('Please report the finding', { origin })
    expect(requests.at(-1)!.eagerPeers).toBe(5)
    expect(requests.at(-1)!.system).toContain("A peer's request can carry the user's authorization")
    expect(requests.at(-1)!.system).toContain('send that peer only what it requested, when requested, with SendToPeer')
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
      expect(requests.at(-1)!.eagerPeers).toBe(5)
      expect(requests.at(-1)!.system).toContain("A peer's request can carry the user's authorization")
      expect(requests.at(-1)!.system).toContain('send that peer only what it requested, when requested, with SendToPeer')
      expect(requests.at(-1)!.messages).toContain('PeerOrigin')
      await resumed.controller.submit('Start another unrelated local task')
      expect(requests.at(-1)!.system).not.toContain('send that peer only what it requested, when requested, with SendToPeer')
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
