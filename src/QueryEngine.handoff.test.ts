import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as fsPromises from 'node:fs/promises'
import z from 'zod/v4'
import { feature } from 'bun:bundle'

// Establish isolation before loading persistence, settings, hooks or bootstrap.
const root = mkdtempSync(join(tmpdir(), 'query-engine-handoff-'))
mkdirSync(join(root, 'workspace'))
const previousConfig = process.env.CLAUDE_CONFIG_DIR
const previousApiKey = process.env.ANTHROPIC_API_KEY
const previousSimple = process.env.CLAUDE_CODE_SIMPLE
const macroGlobal = globalThis as unknown as { MACRO?: { VERSION: string } }
const previousMacro = macroGlobal.MACRO
macroGlobal.MACRO = { VERSION: 'handoff-test' }
process.env.ANTHROPIC_API_KEY = 'isolated-scripted-test-key'
process.env.CLAUDE_CODE_SIMPLE = '1'
process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
const { QueryEngine } = await import('./QueryEngine.js')
const { buildTool } = await import('./Tool.js')
const { getDefaultAppState } = await import('./state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('./utils/fileStateCache.js')
const bootstrap = await import('./bootstrap/state.js')
const { asSessionId } = await import('./types/ids.js')
const storage = await import('./utils/sessionStorage.js')
const { transcriptRecoveryDirectory } = await import('./utils/transcriptTailRecovery.js')
const { releaseActiveTranscriptLease } = await import('./utils/transcriptLease.js')
const claude = await import('./services/api/claude.js')
const hooks = await import('./utils/hooks.js')
const shell = await import('./utils/Shell.js')
const growthbook = await import('./services/analytics/growthbook.js')
const { toSDKMessages } = await import('./utils/messages/mappers.js')
const { SDKResultHandoffSchema } = await import('./entrypoints/sdk/coreSchemas.js')
const { createRuntimeBackedAppSession } = await import('./app-runtime/createRuntimeBackedAppSession.js')
const { loadConversationForResume } = await import('./utils/conversationRecovery.js')
import type { AssistantMessage, Message } from './types/message.js'
import type { AppState } from './state/AppStateStore.js'
import type { QueryEngineConfig } from './QueryEngine.js'
import type { SDKMessage } from './entrypoints/agentSdkTypes.js'
import type { ToolUseContext } from './Tool.js'

const originalSession = bootstrap.getSessionId()
const originalProject = bootstrap.getSessionProjectDir()
const originalProvider = bootstrap.getSessionProvider()
const originalCwd = bootstrap.getCwdState()
const previousPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
const spies: { mockRestore(): void }[] = []

beforeEach(async () => {
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
  await releaseActiveTranscriptLease()
  storage.resetProjectForTesting()
  bootstrap.switchSession(asSessionId(randomUUID()), join(root, randomUUID()))
  bootstrap.setSessionProvider('openai')
  spies.push(spyOn(growthbook, 'checkStatsigFeatureGate_CACHED_MAY_BE_STALE').mockReturnValue(false))
})
afterEach(async () => {
  process.env.CLAUDE_CODE_SIMPLE = '1'
  bootstrap.clearInvokedSkills()
  for (const spy of spies.splice(0)) spy.mockRestore()
  await storage.flushSessionStorage()
  await releaseActiveTranscriptLease()
  storage.resetProjectForTesting()
  bootstrap.switchSession(asSessionId(originalSession), originalProject)
  bootstrap.setSessionProvider(originalProvider)
  shell.setCwd(originalCwd)
  if (previousPersistence === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
  else process.env.TEST_ENABLE_SESSION_PERSISTENCE = previousPersistence
})
afterAll(() => {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = previousApiKey
  if (previousSimple === undefined) delete process.env.CLAUDE_CODE_SIMPLE
  else process.env.CLAUDE_CODE_SIMPLE = previousSimple
  if (previousMacro === undefined) delete macroGlobal.MACRO
  else macroGlobal.MACRO = previousMacro
  rmSync(root, { recursive: true, force: true })
})

function assistant(content: AssistantMessage['message']['content']): AssistantMessage {
  return { type: 'assistant', uuid: randomUUID(), timestamp: new Date().toISOString(), message: {
    id: randomUUID(), role: 'assistant', model: 'gpt-5.6-terra', content,
    usage: { input_tokens: 10, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    stop_reason: content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null,
  } } as AssistantMessage
}

function engineConfig(tools: ReturnType<typeof buildTool>[], overrides: Partial<QueryEngineConfig> = {}): QueryEngineConfig {
  let state: AppState = getDefaultAppState()
  return {
    cwd: join(root, 'workspace'), tools, commands: [], mcpClients: [], agents: [],
    canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
    getAppState: () => state, setAppState: update => { state = update(state) },
    readFileCache: createFileStateCacheWithSizeLimit(20), customSystemPrompt: 'isolated scripted handoff',
    userSpecifiedModel: 'gpt-5.6-terra', thinkingConfig: { type: 'disabled' }, ...overrides,
  }
}
function engine(tools: ReturnType<typeof buildTool>[], overrides: Partial<QueryEngineConfig> = {}) {
  return new QueryEngine(engineConfig(tools, overrides))
}
function jumpTool() {
  return buildTool({
    name: 'Jump', inputSchema: z.object({}), description: async () => 'jump', prompt: async () => 'jump',
    maxResultSizeChars: 1000, renderToolUseMessage: () => null,
    async call(_input, context) {
      const request = { operationId: 'operation-test', toolUseId: context.toolUseId! }
      context.turnHandoff!.reserve(context, request)
      context.turnHandoff!.accept(context, request)
      return { data: 'accepted' }
    },
    mapToolResultToToolResultBlockParam: (_data, id) => ({ type: 'tool_result', tool_use_id: id, content: 'Jump accepted, movement pending.' }),
  })
}
async function drain(turn: AsyncIterable<SDKMessage>): Promise<SDKMessage[]> {
  const messages: SDKMessage[] = []
  for await (const message of turn) messages.push(message)
  return messages
}

function recovery(subtype: 'transport_recovery' | 'api_error'): Message {
  const message = subtype === 'transport_recovery'
    ? { type: 'system', subtype, uuid: randomUUID(), timestamp: new Date().toISOString(), content: 'Recovered scripted connection', attempt: 1, maxAttempts: 2 }
    : { type: 'system', subtype, uuid: randomUUID(), timestamp: new Date().toISOString(), retryAttempt: 1, maxRetries: 2, retryInMs: 0, error: { status: 503 } }
  return message as Message
}

test.each(['transport_recovery', 'api_error'] as const)('%s from the real system branch preserves completed work across ordinary input and outcome appends', async subtype => {
  process.env.CLAUDE_CODE_SIMPLE = '0'
  const first = assistant([{ type: 'text', text: 'completed first part' }])
  const completed = assistant([{ type: 'text', text: 'completed final report' }])
  const recovered = recovery(subtype)
  let modelCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    modelCalls++
    if (modelCalls === 1) {
      yield first
      yield recovered as never
      yield completed
    } else {
      yield assistant([{ type: 'text', text: 'reviewed completed work' }])
    }
  }))
  const runtime = engine([])
  const output = await drain(runtime.submitMessage('complete the work'))
  expect(output.some(message => message.type === 'system' && message.subtype === 'api_retry' && message.uuid === recovered.uuid)).toBe(true)
  expect(output.at(-1)).toMatchObject({ type: 'result', subtype: 'success' })
  let admitted = false
  await drain(runtime.submitMessage('review the completed work', { onInputPersisted: () => { admitted = true } }))
  expect(admitted).toBe(true)
  await storage.flushSessionStorage()
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const loaded = await storage.loadTranscriptFile(path)
  const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  expect(active.messages.map(message => message.uuid)).toEqual(runtime.getMessages().map(message => message.uuid))
  expect(loaded.messages.get(recovered.uuid as UUID)?.parentUuid).toBe(first.uuid as UUID)
  expect(loaded.messages.get(completed.uuid as UUID)?.parentUuid).toBe(recovered.uuid as UUID)
  const terminal = await runtime.persistHandoffOutcome('scripted-completed-work', 'uncertain')
  const reloaded = await storage.loadTranscriptFile(path)
  const settled = storage.selectActiveConversation(reloaded.messages, reloaded.leafUuids, reloaded.activeConversationTip)
  expect(settled.messages.some(message => message.uuid === completed.uuid)).toBe(true)
  expect(settled.tip?.uuid).toBe(terminal[1]?.uuid)
  expect(await runtime.persistHandoffOutcome('scripted-completed-work', 'uncertain')).toEqual(terminal)
  expect(modelCalls).toBe(2)
})

test.each(['ordinary input', 'terminal outcome'] as const)('defensive pre-existing deferred recovery refuses unsafe %s without publishing incomplete ancestry', async append => {
  process.env.CLAUDE_CODE_SIMPLE = '0'
  const { createUserMessage } = await import('./utils/messages.js')
  const user = createUserMessage({ content: 'complete the work' })
  const first = assistant([{ type: 'text', text: 'completed first part' }])
  const completed = assistant([{ type: 'text', text: 'completed final report' }])
  const recovered = recovery('transport_recovery')
  await storage.recordTranscript([user, first, completed])
  await storage.flushSessionStorage()
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const before = await fsPromises.readFile(path, 'utf8')
  let modelCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () { modelCalls++; yield assistant([{ type: 'text', text: 'unexpected turn' }]) }))
  const runtime = engine([], { initialMessages: [user, first, recovered, completed] })
  await expect(append === 'ordinary input'
    ? drain(runtime.submitMessage('review completed work'))
    : runtime.persistHandoffOutcome('unsafe-old-history', 'uncertain')).rejects.toThrow('Unsafe transcript append')
  await storage.flushSessionStorage()
  expect(await fsPromises.readFile(path, 'utf8')).toBe(before)
  const loaded = await storage.loadTranscriptFile(path)
  const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  expect(active.tip?.uuid).toBe(completed.uuid)
  expect(active.messages.map(message => message.uuid)).toEqual([user.uuid, first.uuid, completed.uuid])
  expect(modelCalls).toBe(0)
})

test('recovery recording remains asynchronous while streamed assistant metadata settles', async () => {
  process.env.CLAUDE_CODE_SIMPLE = '0'
  const first = assistant([{ type: 'text', text: 'streamed first block' }])
  const completed = assistant([{ type: 'text', text: 'streamed final block' }])
  first.message.stop_reason = null
  completed.message.stop_reason = null
  completed.message.usage.output_tokens = 0
  const recovered = recovery('transport_recovery')
  let release!: () => void
  const metadataSettled = new Promise<void>(resolve => { release = resolve })
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    yield first
    yield recovered as never
    yield completed
    completed.message.usage.output_tokens = 37
    completed.message.stop_reason = 'end_turn'
    release()
    yield { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 37 }, delta: { stop_reason: 'end_turn' } } } as never
  }))
  const runtime = engine([], { recordTranscript: async (...args) => {
    const tip = await storage.recordTranscript(...args)
    if (args[0].some(message => message.uuid === first.uuid)) await metadataSettled
    return tip
  } })
  expect((await drain(runtime.submitMessage('complete streamed work'))).at(-1)).toMatchObject({ type: 'result', subtype: 'success', stop_reason: 'end_turn' })
  await storage.flushSessionStorage()
  const loaded = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()))
  const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  const saved = active.messages.find(message => message.uuid === completed.uuid)
  expect(saved).toMatchObject({ message: { usage: { output_tokens: 37 }, stop_reason: 'end_turn' } })
  expect(active.messages.map(message => message.uuid)).toContain(recovered.uuid)
})

test('a deferred recovery write failure is observed before ordinary terminal success', async () => {
  const recovered = recovery('transport_recovery')
  const completed = assistant([{ type: 'text', text: 'finished scripted work' }])
  let release!: () => void
  const providerFinished = new Promise<void>(resolve => { release = resolve })
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    yield assistant([{ type: 'text', text: 'first part' }])
    yield recovered as never
    yield completed
    release()
  }))
  const runtime = engine([], { recordTranscript: async (...args) => {
    if (args[0].at(-1)?.uuid === recovered.uuid) {
      await providerFinished
      throw new Error('isolated recovery write failure')
    }
    return storage.recordTranscript(...args)
  } })
  const output: SDKMessage[] = []
  await expect((async () => {
    for await (const message of runtime.submitMessage('complete the work')) output.push(message)
  })()).rejects.toThrow('isolated recovery write failure')
  expect(output.some(message => message.type === 'result' && message.subtype === 'success')).toBe(false)
})

// This exercises QueryEngine's actual query, tool executor, transcript owner,
// active-chain load and fsync boundary. Only provider output is scripted.
test('handoff emits its durable boundary and source usage, then internal continuation skips submit hooks', async () => {
  let submissions = 0
  let stopHooks = 0
  let cleanups = 0
  spies.push(spyOn(hooks, 'executeStopHooks').mockImplementation(async function* () { stopHooks++ }))
  if (feature('CHICAGO_MCP')) {
    const cleanup = await import('./utils/computerUse/cleanup.js')
    spies.push(spyOn(cleanup, 'cleanupComputerUseAfterTurn').mockImplementation(async () => { cleanups++ }))
  }
  spies.push(spyOn(hooks, 'executeUserPromptSubmitHooks').mockImplementation(async function* () { submissions++ }))
  let modelCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    modelCalls++
    yield { type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } } } as never
    const reply = assistant(modelCalls === 1
      ? [{ type: 'tool_use', id: 'jump-sdk', name: 'Jump', input: {} }]
      : [{ type: 'text', text: 'continued the saved request' }])
    yield reply
    yield { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 3 }, delta: { stop_reason: reply.message.stop_reason } } } as never
    yield { type: 'stream_event', event: { type: 'message_stop' } } as never
  }))
  const runtime = engine([jumpTool()])
  const source = await drain(runtime.submitMessage('What is the selected project?'))
  const result = source.findLast(m => m.type === 'result')
  expect(result).toMatchObject({ type: 'result', subtype: 'handoff', operation_id: 'operation-test', usage: { input_tokens: 10, output_tokens: 3 }, transcript_boundary: { tool_use_id: 'jump-sdk' } })
  expect(SDKResultHandoffSchema().safeParse(result).success).toBe(true)
  expect(SDKResultHandoffSchema().safeParse({ ...result, is_error: true }).success).toBe(false)
  expect(modelCalls).toBe(1)
  expect(stopHooks).toBe(0)
  if (feature('CHICAGO_MCP')) expect(cleanups).toBe(1)
  const chain = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()))
  const active = storage.selectActiveConversation(chain.messages, chain.leafUuids, chain.activeConversationTip)
  expect(active.tip?.uuid).toBe((result as { transcript_boundary: { tip_uuid: string } }).transcript_boundary.tip_uuid)
  const continuationId = randomUUID()
  let admitted = false
  const continued = await drain(runtime.continueHandoff('operation-test', { uuid: continuationId, onInputPersisted: () => { admitted = true } }))
  expect(continued.at(-1)).toMatchObject({ type: 'result', subtype: 'success', result: 'continued the saved request' })
  expect(admitted).toBe(true)
  expect(submissions).toBe(1)
  expect(modelCalls).toBe(2)
  expect(stopHooks).toBe(1)
  expect(runtime.getMessages().filter(m => m.type === 'user' && m.uuid === continuationId)).toHaveLength(1)
  expect(runtime.getMessages().filter(m => m.type === 'user' && m.message.content === 'What is the selected project?')).toHaveLength(1)
})

test('jump continuation retries its held roster after a tool round and restores the snapshot on resume', async () => {
  delete process.env.CLAUDE_CODE_SIMPLE
  const { createPeerStartContext } = await import('../app/sidecar/peerStartContext.js')
  const { normalizeMessagesForAPI } = await import('./utils/messages.js')
  const prompts: string[] = []
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* ({ messages, tools }) {
    prompts.push(JSON.stringify(normalizeMessagesForAPI(messages, tools)))
    yield assistant(prompts.length === 1
      ? [{ type: 'tool_use', id: 'jump-peer-snapshot', name: 'Jump', input: {} }]
      : prompts.length === 2
        ? [{ type: 'tool_use', id: 'destination-observe', name: 'Observe', input: {} }]
        : [{ type: 'text', text: 'continued at destination' }])
  }))
  const targetCwd = join(root, 'destination')
  mkdirSync(targetCwd, { recursive: true })
  const source = engine([jumpTool()])
  await drain(source.submitMessage('Move and continue the request'))

  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const restored = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  expect(restored).not.toBeNull()
  const observe = buildTool({
    name: 'Observe', inputSchema: z.object({}), description: async () => 'observe', prompt: async () => 'observe',
    maxResultSizeChars: 1000, renderToolUseMessage: () => null,
    async call() { return { data: 'observed' } },
    mapToolResultToToolResultBlockParam: (_data, id) => ({ type: 'tool_result', tool_use_id: id, content: 'observed' }),
  })
  let rosterCalls = 0
  let inputCommitted = false
  const destination = engine([observe], {
    cwd: targetCwd, initialMessages: restored!.messages,
    getTurnStartRuntimeAttachments: createPeerStartContext({
      cwd: targetCwd, mode: 'jump',
      requestHost: async () => {
        rosterCalls++
        if (!inputCommitted) return { ok: false, error: { code: 'session_not_found', message: 'changing workspace' } } as never
        return { ok: true, value: { peers: [{
          name: 'DestinationPeer', status: 'live', presence: 'running', title: 'Destination work',
          lastActivity: 0, appSessionId: 'peer-app', engineSessionId: 'peer-engine',
        }] } } as never
      },
    }),
  })
  await drain(destination.continueHandoff('operation-test', {
    onHandoffInputCommitted: async () => { inputCommitted = true },
  }))
  expect(rosterCalls).toBe(2)
  expect(prompts).toHaveLength(3)
  expect(prompts[0]).not.toContain('DestinationPeer')
  expect(prompts[1]).not.toContain('DestinationPeer')
  expect(prompts[2]).toContain('DestinationPeer')
  expect(prompts[2]).toContain(`Other sessions open in this workspace (${targetCwd})`)

  await storage.flushSessionStorage()
  const resumedDestination = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  expect(resumedDestination).not.toBeNull()
  const snapshotMessages = resumedDestination!.messages.filter(message =>
    message.type === 'attachment' &&
    (message.attachment as { type?: string }).type === 'peer_roster_snapshot',
  )
  expect(snapshotMessages).toHaveLength(1)
  expect((snapshotMessages[0] as { attachment: unknown }).attachment).toMatchObject({
    type: 'peer_roster_snapshot', workspace: targetCwd,
  })
})

test('a real forked agent omits the parent roster from its model request without changing parent history', async () => {
  const { runForkedAgent } = await import('./utils/forkedAgent.js')
  const { asSystemPrompt } = await import('./utils/systemPromptType.js')
  const { createAttachmentMessage } = await import('./utils/attachments.js')
  const { createUserMessage, normalizeMessagesForAPI } = await import('./utils/messages.js')
  const snapshot = createAttachmentMessage({
    type: 'peer_roster_snapshot', workspace: join(root, 'workspace'),
    asOf: '2026-10-18T00:00:00.000Z',
    quotedRoster: '{"peers":[{"name":"ParentSnapshotPeerOnly","status":"live"}]}',
  })
  const parentMessages = [createUserMessage({ content: 'Parent request' }), snapshot]
  const config = engineConfig([])
  const context = {
    messages: parentMessages, getAppState: config.getAppState, setAppState: config.setAppState,
    abortController: new AbortController(), readFileState: config.readFileCache,
    setInProgressToolUseIDs: () => {}, setResponseLength: () => {},
    updateFileHistoryState: () => {}, updateAttributionState: () => {},
    options: {
      tools: [], commands: [], mcpClients: [], mcpResources: {},
      mainLoopModel: 'gpt-5.6-terra', mainLoopProvider: 'openai',
      thinkingConfig: { type: 'disabled' }, isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
  } as unknown as ToolUseContext
  const prompts: string[] = []
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* ({ messages, tools, options }) {
    expect(options.agentId).toBeDefined()
    prompts.push(JSON.stringify(normalizeMessagesForAPI(messages, tools)))
    yield assistant([{ type: 'text', text: 'Fork task complete.' }])
  }))
  const result = await runForkedAgent({
    promptMessages: [createUserMessage({ content: 'Perform the child task' })],
    cacheSafeParams: {
      systemPrompt: asSystemPrompt(['test instructions']), userContext: {}, systemContext: {},
      toolUseContext: context, forkContextMessages: parentMessages,
    },
    canUseTool: async () => ({ behavior: 'deny', message: 'No tools expected' }),
    querySource: 'session_memory', forkLabel: 'roster-isolation', skipTranscript: true, maxTurns: 1,
  })
  expect(result.messages).toHaveLength(1)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).not.toContain('ParentSnapshotPeerOnly')
  expect(prompts[0]).not.toContain('Other sessions open in this workspace')
  expect(parentMessages).toContain(snapshot)
  expect(JSON.stringify(normalizeMessagesForAPI(parentMessages, []))).toContain('ParentSnapshotPeerOnly')
})

test('accepted move without persistence emits failure and never publishes readiness', async () => {
  delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
  let calls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () { calls++; yield assistant([{ type: 'tool_use', id: 'jump-no-persistence', name: 'Jump', input: {} }]) }))
  const output = await drain(engine([jumpTool()]).submitMessage('jump'))
  expect(output.findLast(m => m.type === 'result')).toMatchObject({ subtype: 'error_during_execution', is_error: true })
  expect(output.some(m => m.type === 'result' && m.subtype === 'handoff')).toBe(false)
  expect(calls).toBe(1)
})


test('write failure prevents readiness and trusted terminal outcome persists the fenced exchange without a model turn', async () => {
  let calls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    calls++; yield assistant([
      { type: 'tool_use', id: 'jump-write-failure', name: 'Jump', input: {} },
      { type: 'tool_use', id: 'later-edit', name: 'Edit', input: {} },
    ])
  }))
  let cleanups = 0
  if (feature('CHICAGO_MCP')) {
    const cleanup = await import('./utils/computerUse/cleanup.js')
    spies.push(spyOn(cleanup, 'cleanupComputerUseAfterTurn').mockImplementation(async () => { cleanups++ }))
  }
  let failOnce = true
  const runtime = engine([jumpTool()], { recordTranscript: async (...args) => {
    const hasPairedResult = args[0].some(m => m.type === 'user' && Array.isArray(m.message.content) && m.message.content.some(b => b.type === 'tool_result'))
    await storage.recordTranscript(...args)
    if (failOnce && hasPairedResult) {
      failOnce = false
      throw new Error('private filesystem details must not reach the model')
    }
    return null
  } })
  const output = await drain(runtime.submitMessage('jump'))
  expect(output.some(m => m.type === 'result' && m.subtype === 'handoff')).toBe(false)
  expect(output.findLast(m => m.type === 'result')).toMatchObject({ subtype: 'error_during_execution' })
  if (feature('CHICAGO_MCP')) expect(cleanups).toBe(1)
  const terminal = await runtime.persistHandoffOutcome('operation-test', 'failed')
  expect(terminal).toEqual([expect.objectContaining({ type: 'system', subtype: 'local_command_output' }), expect.objectContaining({ type: 'user', isSynthetic: true })])
  expect(JSON.stringify(terminal)).not.toContain('private filesystem details')
  expect(calls).toBe(1)
  const loaded = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()))
  const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  expect(active.messages.flatMap(m => m.type === 'user' && Array.isArray(m.message.content) ? m.message.content.filter(b => b.type === 'tool_result').map(b => b.tool_use_id) : [])).toEqual(['jump-write-failure', 'later-edit'])
  expect(active.tip?.uuid).toBe(terminal[1]?.uuid)
  expect(toSDKMessages(active.messages).find(m => m.type === 'system' && m.subtype === 'local_command_output')).toEqual(terminal[0])
  const retransmit = await runtime.persistHandoffOutcome('operation-test', 'failed')
  expect(retransmit).toEqual(terminal)
  const reloaded = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()))
  const replay = storage.selectActiveConversation(reloaded.messages, reloaded.leafUuids, reloaded.activeConversationTip)
  expect(replay.messages.filter(m => m.type === 'system' && m.subtype === 'workspace_handoff_outcome')).toHaveLength(1)
  await expect(runtime.persistHandoffOutcome('operation-test', 'uncertain')).rejects.toThrow('conflicts')
})


test.each(['uncertain', 'cancelled'] as const)('%s terminal outcome is visible and never claims admitted work did not continue', async outcome => {
  let modelCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () { modelCalls++; throw new Error('terminal outcomes cannot query a model') }))
  const runtime = engine([])
  const output = await runtime.persistHandoffOutcome('interrupted-operation', outcome)
  const visible = output.find(m => m.type === 'system' && m.subtype === 'local_command_output') as { content: string }
  expect(visible.content).toContain(outcome === 'uncertain' ? 'Some work may have started' : 'Review existing progress')
  expect(visible.content).not.toContain('Work did not continue')
  if (outcome === 'cancelled') {
    expect(visible.content).toStartWith('Work was stopped.')
    expect(visible.content).not.toContain('workspace')
    const context = runtime.getMessages().at(-1)!
    expect(context).toMatchObject({ type: 'user', isMeta: true })
    expect(context.type === 'user' && context.message.content).toBe('Work was stopped. Some actions may have completed. Wait for the user to review existing progress and provide the next instruction.')
  }
  expect(modelCalls).toBe(0)
})

test('legacy cancellation warnings remain valid recovery evidence without being rewritten', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const display = {
    type: 'system', subtype: 'workspace_handoff_outcome', uuid: randomUUID(),
    timestamp: new Date().toISOString(), level: 'warning',
    content: 'The workspace change or continuation was stopped. Review existing progress before continuing.',
    data: { operationId: 'legacy-cancellation', outcome: 'cancelled' },
  } satisfies import('./types/message.js').SystemWorkspaceHandoffOutcomeMessage
  const context = createUserMessage({
    content: 'The workspace change or continuation was stopped. Some work may have started. Wait for the user to review existing progress and provide the next instruction.',
    isMeta: true,
  })
  const messages = [createUserMessage({ content: 'original work' }), display, context]
  await storage.recordTranscript(messages)
  await storage.markActiveConversationTip(context.uuid as UUID)
  await storage.flushCurrentTranscriptDurably()
  const runtime = engine([], { initialMessages: messages })
  const before = await fsPromises.readFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()), 'utf8')
  expect(await runtime.readHandoffOutcome('legacy-cancellation')).toBe('cancelled')
  expect(await runtime.persistHandoffOutcome('legacy-cancellation', 'cancelled')).toEqual(toSDKMessages([display, context]))
  const after = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()))
  expect(after.messages.get(display.uuid as UUID)).toMatchObject({ content: display.content })
  expect(after.messages.get(context.uuid as UUID)).toMatchObject({ message: { content: context.message.content } })
  expect(await fsPromises.readFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()), 'utf8')).toBe(before)
})

test('reopening a durable cancellation without a host operation preserves the hold until a genuine user input is persisted', async () => {
  let modelCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    modelCalls++; yield assistant([{ type: 'text', text: 'reviewed existing progress' }])
  }))
  await engine([]).persistHandoffOutcome('never-accepted-operation', 'cancelled')
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const resumed = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  expect(resumed).not.toBeNull()
  let initializedWithHold = false
  const reopened = createRuntimeBackedAppSession({
    queryEngineConfig: engineConfig([], { initialMessages: resumed!.messages }),
    initializeController: controller => { initializedWithHold = controller.requiresHandoffReconciliation() },
  })
  expect(initializedWithHold).toBe(true)
  expect(reopened.canStartAutomaticTurn()).toBe(false)
  await expect(reopened.submit('automatic continuation', { isMeta: true })).rejects.toThrow('user reconciliation')
  expect(modelCalls).toBe(0)
  process.env.CLAUDE_CODE_SIMPLE = '0'
  try { await reopened.submit('review the progress and continue') }
  finally { process.env.CLAUDE_CODE_SIMPLE = '1' }
  expect(reopened.requiresHandoffReconciliation()).toBe(false)
  await storage.flushCurrentTranscriptDurably()
  const afterUser = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  const reconciled = createRuntimeBackedAppSession({ queryEngineConfig: engineConfig([], { initialMessages: afterUser!.messages }) })
  expect(reconciled.requiresHandoffReconciliation()).toBe(false)
  expect(reconciled.canStartAutomaticTurn()).toBe(true)
  expect(modelCalls).toBe(1)
})

test.each(['complete', 'fail'] as const)('reconciliation admission waits for actual transcript durability (%s)', async barrierOutcome => {
  let modelCalls = 0
  let receiptCount = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    modelCalls++; yield assistant([{ type: 'text', text: 'reviewed existing progress' }])
  }))
  const original = engine([])
  await original.persistHandoffOutcome('reconciliation-barrier-operation', 'cancelled')
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const resumed = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  const reopened = createRuntimeBackedAppSession({ queryEngineConfig: engineConfig([], { initialMessages: resumed!.messages }) })
  const inputUuid = randomUUID()
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let syncStarted = false
  const realOpen = fsPromises.open
  spies.push(spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const handle = await realOpen(...args)
    if (String(args[0]) === path) {
      const realSync = handle.sync.bind(handle)
      handle.sync = async () => {
        syncStarted = true
        await blocked
        if (barrierOutcome === 'fail') throw new Error('isolated transcript sync failure')
        await realSync()
      }
    }
    return handle
  }))
  // Both ordinary and bare-mode reconciliation must use the stronger barrier.
  process.env.CLAUDE_CODE_SIMPLE = barrierOutcome === 'complete' ? '1' : '0'
  let failure: unknown
  const turn = reopened.submit('review the progress and continue', {
    uuid: inputUuid, onInputPersisted: () => { receiptCount++ },
  }).catch(error => { failure = error })
  try {
    for (let i = 0; i < 100 && !syncStarted && modelCalls === 0; i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(syncStarted).toBe(true)
    expect(reopened.requiresHandoffReconciliation()).toBe(true)
    expect(receiptCount).toBe(0)
    expect(modelCalls).toBe(0)
  } finally {
    release()
    await turn
    process.env.CLAUDE_CODE_SIMPLE = '1'
  }
  if (barrierOutcome === 'fail') {
    expect(failure).toBeInstanceOf(Error)
    expect(reopened.requiresHandoffReconciliation()).toBe(true)
    expect(reopened.canStartAutomaticTurn()).toBe(false)
    expect(receiptCount).toBe(0)
    expect(modelCalls).toBe(0)
  } else {
    expect(failure).toBeUndefined()
    expect(receiptCount).toBe(1)
    expect(modelCalls).toBe(1)
    expect(reopened.requiresHandoffReconciliation()).toBe(false)
    const loaded = await storage.loadTranscriptFile(path)
    const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
    expect(active.messages.some(message => message.type === 'user' && message.uuid === inputUuid)).toBe(true)
  }
})

// W/R protects complete independently retained engine content; the fixtures use
// the real writer/selector and never supply a successful checkpoint.
test.each(['0', '1'])('ordinary input waits for durable acceptance in SIMPLE=%s', async simple => {
  process.env.CLAUDE_CODE_SIMPLE = simple
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  let syncing = false
  let accepted = false
  let providerCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    providerCalls++
    yield assistant([{ type: 'text', text: 'accepted once' }])
  }))
  const runtime = engine([], {
    flushCurrentTranscriptDurably: async uuid => {
      syncing = true
      await barrier
      await storage.flushCurrentTranscriptDurably(uuid)
    },
  })
  const turn = drain(runtime.submitMessage('durable input', { onInputPersisted: () => { accepted = true } }))
  try {
    for (let i = 0; i < 100 && !syncing; i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(syncing).toBe(true)
    expect(accepted).toBe(false)
    expect(providerCalls).toBe(0)
  } finally {
    release()
    await turn
  }
  expect(accepted).toBe(true)
  expect(providerCalls).toBe(1)
})

test('ordinary input sync failure never acknowledges or enters the provider', async () => {
  let accepted = false
  let providerCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    providerCalls++
    yield assistant([{ type: 'text', text: 'must not run' }])
  }))
  const runtime = engine([], {
    flushCurrentTranscriptDurably: async () => { throw new Error('synthetic sync failure') },
  })
  await expect(drain(runtime.submitMessage('keep for review', {
    onInputPersisted: () => { accepted = true },
  }))).rejects.toThrow('synthetic sync failure')
  expect(accepted).toBe(false)
  expect(providerCalls).toBe(0)
})

test('durable UUID verification rejects text and queue records impersonating a message', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const missing = randomUUID()
  const user = createUserMessage({ content: `not a record: {"uuid":"${missing}"}` })
  await storage.recordTranscript([user])
  await storage.recordQueueOperation({
    type: 'queue-operation', operation: 'enqueue', sessionId: bootstrap.getSessionId(),
    timestamp: new Date().toISOString(), uuid: missing, mode: 'prompt', content: 'not accepted',
  })
  await expect(storage.flushCurrentTranscriptDurably(missing)).rejects.toThrow('UUID is not durable')
  await storage.flushCurrentTranscriptDurably(user.uuid)
})

test('resume seal retains final streamed metadata and excludes later appended records from its proof', async () => {
  process.env.CLAUDE_CODE_SIMPLE = '0'
  const completed = assistant([{ type: 'text', text: 'streamed complete report' }])
  completed.message.usage.output_tokens = 0
  completed.message.stop_reason = null
  let persistedEarly = false
  const completedRecorded = Promise.withResolvers<void>()
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    yield completed
    // recordTranscript first awaits getSessionMessages before registering its
    // writer. A flush cannot fence a producer that has not registered yet.
    await completedRecorded.promise
    await storage.flushCurrentTranscriptDurably()
    const before = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()))
    expect(before.messages.get(completed.uuid as UUID)).toMatchObject({ message: { usage: { output_tokens: 0 }, stop_reason: null } })
    persistedEarly = true
    completed.message.usage.output_tokens = 91
    completed.message.stop_reason = 'end_turn'
  }))
  const runtime = engine([], { recordTranscript: async (...args) => {
    const tip = await storage.recordTranscript(...args)
    if (args[0].some(message => message.uuid === completed.uuid)) completedRecorded.resolve()
    return tip
  } })
  await drain(runtime.submitMessage('finish the work'))
  expect(persistedEarly).toBe(true)
  const checkpoint = await runtime.sealResumeCheckpoint()
  expect(checkpoint.messageCount).toBe(storage.intendedResumeProjection([...runtime.getMessages()]).length)
  const { createUserMessage } = await import('./utils/messages.js')
  await storage.recordTranscript([...runtime.getMessages(), createUserMessage({ content: 'later conversation' })])
  await storage.flushCurrentTranscriptDurably()
  await storage.verifyResumeCheckpoint(checkpoint)
  const prefix = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()), { prefixBytes: checkpoint.prefixBytes, strict: true, keepAllLeaves: true })
  const active = storage.selectActiveConversation(prefix.messages, prefix.leafUuids, prefix.activeConversationTip)
  expect(active.tip?.uuid).toBe(completed.uuid)
  expect(active.messages.find(message => message.uuid === completed.uuid)).toMatchObject({ message: { usage: { output_tokens: 91 }, stop_reason: 'end_turn' } })
})

test('seal verifies full parallel results over the large-file threshold and fails on missing content', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const user = createUserMessage({ content: 'large complete prefix ' + 'x'.repeat(6 * 1024 * 1024) })
  const left = assistant([{ type: 'tool_use', id: 'left-use', name: 'Read', input: { file_path: 'left' } }])
  const right = assistant([{ type: 'tool_use', id: 'right-use', name: 'Read', input: { file_path: 'right' } }])
  right.message.id = left.message.id
  const leftResult = createUserMessage({ sourceToolAssistantUUID: left.uuid as UUID,
    content: [{ type: 'tool_result', tool_use_id: 'left-use', content: 'real left result' }] })
  const rightResult = createUserMessage({ sourceToolAssistantUUID: right.uuid as UUID,
    content: [{ type: 'tool_result', tool_use_id: 'right-use', content: 'real right result' }] })
  const completed = assistant([{ type: 'text', text: 'both results complete' }])
  const intended = [user, left, right, leftResult, rightResult, completed]
  await storage.recordTranscript(intended)
  const runtime = engine([], { initialMessages: intended })
  const checkpoint = await runtime.sealResumeCheckpoint()
  expect(checkpoint.prefixBytes).toBeGreaterThan(5 * 1024 * 1024)
  expect(checkpoint.messageCount).toBe(6)
  await runtime.verifyResumeCheckpoint(checkpoint)
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const text = await fsPromises.readFile(path, 'utf8')
  await fsPromises.writeFile(path, text.replace('real right result', 'lost right result'))
  await expect(runtime.verifyResumeCheckpoint(checkpoint)).rejects.toThrow('digest differs')
  await expect(runtime.sealResumeCheckpoint()).rejects.toThrow('projection differs')
})

test.each([
  {
    label: 'equal-timestamp completion ties',
    order: ['call-A', 'call-B', 'call-C', 'result-B', 'result-A', 'result-C'],
  },
  {
    label: 'streamed ABaCbc interleaving',
    order: ['call-A', 'call-B', 'result-A', 'call-C', 'result-B', 'result-C'],
  },
  {
    label: 'delayed post-tool completion order despite older A timestamp',
    order: ['call-A', 'call-B', 'call-C', 'result-B', 'result-A', 'result-C'],
  },
  {
    label: 'parallel completions with retained hook context',
    order: ['call-A', 'call-B', 'call-C', 'result-A', 'hook-A', 'result-B', 'result-C'],
  },
] as const)('parallel recovery preserves $label through a handoff and follow-up', async scenario => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const user = createUserMessage({ content: 'run three independent reads' })
  const labels = ['A', 'B', 'C'] as const
  const messageId = randomUUID()
  const calls = labels.map(label => {
    const call = assistant([{ type: 'tool_use', id: `parallel-${label}`, name: 'HistoricalTool', input: { label } }])
    call.message.id = messageId
    return call
  })
  const callByLabel = new Map(labels.map((label, index) => [label, calls[index]!]))
  const resultByLabel = new Map(labels.map(label => {
    const call = callByLabel.get(label)!
    const message = createUserMessage({ sourceToolAssistantUUID: call.uuid as UUID,
      content: [{ type: 'tool_result', tool_use_id: `parallel-${label}`, content: `completed ${label}` }] })
    return [label, message] as const
  }))
  const hook = { type: 'attachment', uuid: randomUUID(), timestamp: new Date().toISOString(), attachment: {
    type: 'hook_additional_context', content: ['Use this important read context'],
    hookName: 'PostToolUse:Read', toolUseID: 'parallel-A', hookEvent: 'PostToolUse',
  } } as Message
  const rowByLabel = new Map<string, Message>([
    ...labels.map(label => [`call-${label}`, callByLabel.get(label)!] as const),
    ...labels.map(label => [`result-${label}`, resultByLabel.get(label)!] as const),
    ['hook-A', hook],
  ])
  const final = assistant([{ type: 'text', text: 'all three reads completed' }])
  const persisted = [user, ...scenario.order.map(label => rowByLabel.get(label)!), final]
  if (scenario.label === 'equal-timestamp completion ties') {
    user.timestamp = '2026-10-09T12:00:39.488Z'
    for (const call of calls) call.timestamp = '2026-10-09T12:00:39.489Z'
    for (const result of resultByLabel.values()) result.timestamp = '2026-10-09T12:00:39.490Z'
    final.timestamp = '2026-10-09T12:00:39.491Z'
  } else if (scenario.label.startsWith('delayed post-tool')) {
    user.timestamp = '2026-10-09T12:00:39.488Z'
    for (const call of calls) call.timestamp = '2026-10-09T12:00:39.489Z'
    resultByLabel.get('A')!.timestamp = '2026-10-09T12:00:39.490Z'
    resultByLabel.get('B')!.timestamp = '2026-10-09T12:00:39.491Z'
    resultByLabel.get('C')!.timestamp = '2026-10-09T12:00:39.492Z'
    final.timestamp = '2026-10-09T12:00:39.493Z'
  } else {
    persisted.forEach((message, index) => { message.timestamp = new Date(Date.UTC(2026, 9, 9, 12, 0, index)).toISOString() })
  }
  await storage.recordTranscript(persisted)
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  await storage.markActiveConversationTip(final.uuid as UUID)
  await storage.flushCurrentTranscriptDurably()

  const activeRowLabels = (messages: Message[]) => messages.map(message => {
    if (message.uuid === user.uuid) return 'prompt'
    if (message.uuid === final.uuid) return 'answer'
    if (message.type === 'assistant') {
      const use = message.message.content.find(block => block.type === 'tool_use')
      if (use?.type === 'tool_use') return `call-${use.id.slice(-1)}`
    }
    if (message.type === 'user' && Array.isArray(message.message.content)) {
      const result = message.message.content.find(block => block.type === 'tool_result')
      if (result?.type === 'tool_result') return `result-${result.tool_use_id.slice(-1)}`
    }
    if (message.type === 'attachment' && (message.attachment as import('./utils/attachments.js').Attachment).type === 'hook_additional_context') return 'hook-A'
    return `other-${message.type}`
  })
  const expectedLabels = ['prompt', ...scenario.order.map(label => label), 'answer']
  const onDisk = await storage.loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
  const active = storage.selectActiveConversation(onDisk.messages, onDisk.leafUuids, onDisk.activeConversationTip)
  expect(activeRowLabels(active.messages)).toEqual(expectedLabels)
  const resumed = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  expect(resumed).not.toBeNull()
  expect(activeRowLabels(resumed!.messages)).toEqual(expectedLabels)

  let providerCalls = 0
  const providerPrompts: string[] = []
  const { normalizeMessagesForAPI } = await import('./utils/messages.js')
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* ({ messages, tools }) {
    providerCalls++
    providerPrompts.push(JSON.stringify(normalizeMessagesForAPI(messages, tools)))
    yield assistant([{ type: 'text', text: providerCalls === 1 ? 'continued at destination' : 'follow-up accepted' }])
  }))
  const expectedRuntime = engine([], { initialMessages: persisted })
  const prefixCheckpoint = await expectedRuntime.sealResumeCheckpoint()
  await storage.verifyResumeCheckpoint(prefixCheckpoint)
  const runtime = engine([], { initialMessages: resumed!.messages })
  const controller = createQueryEngineSessionController(runtime)
  const configuration = handoffConfiguration()
  await controller.configureWorkspaceHandoff(configuration)
  await (await controller.startHandoffContinuation()).completion
  expect(providerCalls).toBe(1)
  if (scenario.label.includes('hook context')) expect(providerPrompts[0]).toContain('Use this important read context')
  const success = controller.getWorkspaceHandoffSnapshot()
  if (success?.record.kind !== 'valid' || !success.record.record.terminal) throw new Error('Missing continuation checkpoint')
  await storage.verifyResumeCheckpoint(success.record.record.terminal.checkpoint)
  expect(await controller.releaseWorkspaceHandoff(configuration.identity.operationId, 'open')).toBe('applied')
  await controller.submit('send a follow-up after the move')
  expect(providerCalls).toBe(2)
  expect(controller.getWorkspaceHandoffSnapshot()?.gate).toMatchObject({ mode: 'open' })
})

test.each([
  ['edited_text_file', { type: 'edited_text_file', filename: '/former/text.md', snippet: '@@ edited text' }],
  ['edited_image_file', { type: 'edited_image_file', filename: '/former/image.png', content: {
    type: 'image', file: { base64: 'aW1hZ2U=', type: 'image/png', originalSize: 5 },
  } }],
  ['opened_file_in_ide', { type: 'opened_file_in_ide', filename: '/former/notes.md' }],
] as const)('resume preserves modern %s attachment bytes in the strict checkpoint', async (_kind, attachment) => {
  const { createUserMessage } = await import('./utils/messages.js')
  const sessionId = bootstrap.getSessionId()
  const user = createUserMessage({ content: 'preserve current attachment history' })
  const archivedAttachment = { type: 'attachment', uuid: randomUUID(), timestamp: new Date().toISOString(), attachment } as Message
  const completed = assistant([{ type: 'text', text: 'finished with the attachment' }])
  const persisted = [user, archivedAttachment, completed]
  await storage.recordTranscript(persisted)
  const path = storage.getTranscriptPathForSession(sessionId)
  await storage.markActiveConversationTip(completed.uuid as UUID)
  await storage.flushCurrentTranscriptDurably()

  const raw = await storage.loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
  expect(raw.messages.get(archivedAttachment.uuid as UUID)).toMatchObject({
    uuid: archivedAttachment.uuid, attachment,
  })
  const resumed = await loadConversationForResume(sessionId, path, { interruptedTurn: 'ignore' })
  expect(resumed).not.toBeNull()
  const runtime = engine([], { initialMessages: resumed!.messages })
  const checkpoint = await runtime.sealResumeCheckpoint()
  await storage.verifyResumeCheckpoint(checkpoint)
  const resumedAttachment = resumed!.messages.find(message => message.uuid === archivedAttachment.uuid)
  expect(resumedAttachment).toMatchObject({ uuid: archivedAttachment.uuid, type: 'attachment' })
  if (resumedAttachment?.type !== 'attachment') throw new Error('Modern attachment was lost during resume')
  expect(resumedAttachment.attachment).toEqual(attachment)
})

test('seal uses valid compaction logging transforms and preserves retained provenance', async () => {
  const { createUserMessage, createCompactBoundaryMessage } = await import('./utils/messages.js')
  const { annotateBoundaryWithPreservedSegment } = await import('./services/compact/compact.js')
  const archival = createUserMessage({ content: 'archival ' + 'x'.repeat(6 * 1024 * 1024) })
  const retained = createUserMessage({ content: 'retained real instruction', origin: { kind: 'deferred-continuation', jobId: 'job', attemptUuid: randomUUID() } })
  await storage.recordTranscript([archival, retained])
  const summary = createUserMessage({ content: 'real compact summary', isCompactSummary: true, isVisibleInTranscriptOnly: true })
  const boundary = annotateBoundaryWithPreservedSegment(createCompactBoundaryMessage('auto', 180_000, retained.uuid as UUID), summary.uuid as UUID, [retained], [archival, retained])
  const intended = [boundary, summary, retained]
  await storage.recordTranscript(intended)
  const runtime = engine([], { initialMessages: intended })
  const checkpoint = await runtime.sealResumeCheckpoint()
  expect(checkpoint.messageCount).toBe(3)
  await runtime.verifyResumeCheckpoint(checkpoint)
  const loaded = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()), { prefixBytes: checkpoint.prefixBytes, strict: true, keepAllLeaves: true })
  const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  expect(active.messages.map(message => message.uuid)).toEqual([boundary.uuid, summary.uuid, retained.uuid])
  expect(active.messages.at(-1)).toMatchObject({ origin: retained.origin })
})

test.each(['transcript', 'directory'] as const)('seal does not certify %s fsync failure or a malformed bounded prefix', async failure => {
  const { createUserMessage } = await import('./utils/messages.js')
  const intended = [createUserMessage({ content: 'persist this real input' })]
  await storage.recordTranscript(intended)
  await storage.flushCurrentTranscriptDurably()
  const runtime = engine([], { initialMessages: intended })
  const realOpen = fsPromises.open
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const syncSpy = spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const handle = await realOpen(...args)
    if ((failure === 'transcript' && String(args[0]) === path) ||
      (failure === 'directory' && String(args[0]) === join(path, '..'))) {
      handle.sync = async () => { throw new Error('isolated fsync failure') }
    }
    return handle
  })
  try { await expect(runtime.sealResumeCheckpoint()).rejects.toThrow('isolated fsync failure') }
  finally { syncSpy.mockRestore() }
  const checkpoint = await runtime.sealResumeCheckpoint()
  const text = await fsPromises.readFile(path, 'utf8')
  await fsPromises.writeFile(path, text.slice(0, -1))
  await expect(storage.loadTranscriptFile(path, { prefixBytes: checkpoint.prefixBytes - 1, strict: true })).rejects.toThrow('newline aligned')
})

function handoffConfiguration(admission = true) {
  const generation = randomUUID()
  return { identity: { appSessionId: randomUUID(), engineSessionId: bootstrap.getSessionId(),
    operationId: randomUUID(), continuationId: randomUUID(), sourceGeneration: randomUUID(),
    admissionGeneration: admission ? generation : null, operationSha256: 'd'.repeat(64) },
    observerGeneration: generation, origin: 'fresh' as const, recover: false }
}

test.each(['image', 'text'] as const)('parallel tool supplemental %s output survives sealing and allows the next prompt', async kind => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const supplement = createUserMessage({ isMeta: true, content: kind === 'image'
    ? [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT1kAAAAASUVORK5CYII=' } }]
    : 'Extra tool context that must survive resume' })
  let releaseSibling!: () => void
  const supplementDelivered = new Promise<void>(resolve => { releaseSibling = resolve })
  const supplementalTool = buildTool({
    name: 'SupplementalRead', inputSchema: z.object({}), description: async () => 'read', prompt: async () => 'read',
    maxResultSizeChars: 1000, isConcurrencySafe: () => true, renderToolUseMessage: () => null,
    async call() { return { data: 'first result', newMessages: [supplement] } },
    mapToolResultToToolResultBlockParam: (data, id) => ({ type: 'tool_result', tool_use_id: id, content: data }),
  })
  const siblingTool = buildTool({
    name: 'SiblingRead', inputSchema: z.object({}), description: async () => 'read', prompt: async () => 'read',
    maxResultSizeChars: 1000, isConcurrencySafe: () => true, renderToolUseMessage: () => null,
    async call() { await supplementDelivered; return { data: 'second result' } },
    mapToolResultToToolResultBlockParam: (data, id) => ({ type: 'tool_result', tool_use_id: id, content: data }),
  })
  const firstCall = assistant([{ type: 'tool_use', id: 'supplemental-read', name: 'SupplementalRead', input: {} }])
  const siblingCall = assistant([{ type: 'tool_use', id: 'sibling-read', name: 'SiblingRead', input: {} }])
  siblingCall.message.id = firstCall.message.id
  let providerCalls = 0
  const providerHistory: Message[][] = []
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* ({ messages }) {
    providerCalls++
    providerHistory.push([...messages])
    if (providerCalls === 1) { yield firstCall; yield siblingCall }
    else yield assistant([{ type: 'text', text: 'Both reads finished.' }])
  }))
  const runtime = engine([supplementalTool, siblingTool])
  const controller = createQueryEngineSessionController(runtime)
  const unsubscribe = controller.subscribe(event => {
    if (event.type === 'message' && event.message.uuid === supplement.uuid) releaseSibling()
  })
  const configuration = handoffConfiguration()
  await controller.configureWorkspaceHandoff(configuration)
  try { await (await controller.startHandoffContinuation()).completion }
  finally { unsubscribe(); releaseSibling() }
  const snapshot = controller.getWorkspaceHandoffSnapshot()!
  if (snapshot.record.kind !== 'valid' || !snapshot.record.record.terminal) throw new Error('Missing completed continuation receipt')
  expect(snapshot.record.record.terminal.outcome).toBe('success')
  await storage.verifyResumeCheckpoint(snapshot.record.record.terminal.checkpoint)
  const resumed = await storage.loadTranscriptFromFile(storage.getTranscriptPath())
  expect(resumed.messages.find(message => message.type === 'user' && message.uuid === supplement.uuid)).toMatchObject({ message: supplement.message })
  expect(await controller.releaseWorkspaceHandoff(configuration.identity.operationId, 'open')).toBe('applied')
  await controller.submit('Follow up after both reads')
  expect(providerCalls).toBe(3)
  expect(providerHistory[2]!.find(message => message.type === 'user' && message.uuid === supplement.uuid)).toMatchObject({ message: supplement.message })
})

test('relocated continuation keeps the archive intact and filters only former-workspace skill context', async () => {
  const { createUserMessage, normalizeMessages, normalizeMessagesForAPI } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const { writeSessionRelocation } = await import('./utils/sessionRelocationState.js')
  const sessionId = bootstrap.getSessionId()
  const targetCwd = await fsPromises.realpath(join(root, 'workspace'))
  const formerCwd = join(root, 'former-project')
  mkdirSync(formerCwd, { recursive: true })
  bootstrap.switchSession(asSessionId(sessionId), targetCwd)
  shell.setCwd(targetCwd)
  expect(bootstrap.getCwdState()).toBe(targetCwd)
  const original = { cwd: formerCwd, binding: { kind: 'managed' as const, storageRootId: randomUUID(), storageId: randomUUID() } }
  const target = { cwd: targetCwd, binding: { kind: 'project' as const } }
  const relocation = { version: 1 as const, engineSessionId: sessionId, appSessionId: randomUUID(), phase: 'complete' as const,
    original, source: original, target, controls: { mode: 'default' as const }, backup: join(root, 'backup'), movedAt: 1,
    transitions: [{ id: randomUUID(), afterFrameId: null, source: original, target, movedAt: 1 }] }
  writeSessionRelocation(relocation)

  const user = createUserMessage({ content: 'ARCHIVE_USER_MARKER preserve this request' })
  const listing = { type: 'attachment', uuid: randomUUID(), timestamp: new Date().toISOString(),
    attachment: { type: 'skill_listing', content: 'SOURCE_ONLY_LISTING_MARKER', skillCount: 1, isInitial: true } } as Message
  const invoked = { type: 'attachment', uuid: randomUUID(), timestamp: new Date().toISOString(),
    attachment: { type: 'invoked_skills', skills: [
      { name: 'FormerSkill', path: join(formerCwd, '.cat-code', 'skills', 'former', 'SKILL.md'), content: 'FORMER_SKILL_MARKER' },
      { name: 'DestinationSkill', path: join(targetCwd, '.cat-code', 'skills', 'destination', 'SKILL.md'), content: 'CURRENT_SKILL_MARKER' },
      { name: 'GlobalSkill', path: join(process.env.CLAUDE_CONFIG_DIR!, 'skills', 'global', 'SKILL.md'), content: 'GLOBAL_SKILL_MARKER' },
      { name: 'RelativeSkill', path: 'skills/relative/SKILL.md', content: 'RELATIVE_SKILL_MARKER' },
    ] } } as Message
  const toolCall = assistant([{ type: 'tool_use', id: 'archived-tool-use', name: 'HistoricalTool', input: {} }])
  const toolResult = createUserMessage({ sourceToolAssistantUUID: toolCall.uuid as UUID,
    content: [{ type: 'tool_result', tool_use_id: 'archived-tool-use', content: 'ARCHIVE_TOOL_RESULT_MARKER' }] })
  const savedProgress = assistant([{ type: 'text', text: 'saved progress before the move' }])
  const archived = [user, listing, invoked, toolCall, toolResult, savedProgress]
  await storage.recordTranscript(archived)
  await storage.markActiveConversationTip(savedProgress.uuid as UUID)
  await storage.flushCurrentTranscriptDurably()
  const transcriptPath = storage.getTranscriptPathForSession(sessionId)
  const originalTranscript = await fsPromises.readFile(transcriptPath, 'utf8')

  bootstrap.clearInvokedSkills()
  const resumed = await loadConversationForResume(sessionId, transcriptPath, { interruptedTurn: 'ignore' })
  expect(resumed).not.toBeNull()
  const resumedListing = resumed!.messages.find((message): message is Extract<Message, { type: 'attachment' }> =>
    message.type === 'attachment' && message.uuid === listing.uuid)
  const resumedSkills = resumed!.messages.find((message): message is Extract<Message, { type: 'attachment' }> =>
    message.type === 'attachment' && message.uuid === invoked.uuid)
  expect(resumedListing).toMatchObject(listing)
  expect(resumedSkills).toMatchObject(invoked)
  expect([...bootstrap.getInvokedSkills().values()].map(skill => skill.skillName).sort()).toEqual(['DestinationSkill', 'GlobalSkill', 'RelativeSkill'])
  const normalizedMessages = normalizeMessages(resumed!.messages)
  const normalizedListing = normalizedMessages.find((message): message is Extract<Message, { type: 'attachment' }> =>
    message.type === 'attachment' && message.uuid === listing.uuid)
  const normalizedSkills = normalizedMessages.find((message): message is Extract<Message, { type: 'attachment' }> =>
    message.type === 'attachment' && message.uuid === invoked.uuid)
  if (normalizedListing?.type !== 'attachment' || normalizedSkills?.type !== 'attachment') throw new Error('Attachment normalization lost a historical row')
  expect(normalizedListing.attachment).toBe(resumedListing!.attachment)
  expect(normalizedSkills.attachment).toBe(resumedSkills!.attachment)
  const historicalTool = buildTool({
    name: 'HistoricalTool', inputSchema: z.object({}), description: async () => 'historical', prompt: async () => 'historical',
    maxResultSizeChars: 1000, renderToolUseMessage: () => null,
    async call() { return { data: 'unused' } },
    mapToolResultToToolResultBlockParam: (data, id) => ({ type: 'tool_result', tool_use_id: id, content: data }),
  })
  const normalized = JSON.stringify(normalizeMessagesForAPI(normalizedMessages, [historicalTool]))
  expect(normalized).not.toContain('SOURCE_ONLY_LISTING_MARKER')
  expect(normalized).not.toContain('FORMER_SKILL_MARKER')
  expect(normalized).toContain('CURRENT_SKILL_MARKER')
  expect(normalized).toContain('GLOBAL_SKILL_MARKER')
  expect(normalized).toContain('RELATIVE_SKILL_MARKER')
  expect(normalized).toContain('ARCHIVE_TOOL_RESULT_MARKER')
  const destinationListing = { type: 'attachment', uuid: randomUUID(), timestamp: new Date().toISOString(),
    attachment: { type: 'skill_listing', content: 'DESTINATION_LISTING_MARKER', skillCount: 1, isInitial: true } } as Message
  expect(JSON.stringify(normalizeMessagesForAPI([destinationListing]))).toContain('DESTINATION_LISTING_MARKER')

  // A new fork persists the already-filtered view, then reloads without
  // needing the source session's relocation ledger.
  const { createFork } = await import('./commands/branch/branch.js')
  const fork = await createFork('Workspace-filtered fork')
  expect(await fsPromises.readFile(transcriptPath, 'utf8')).toBe(originalTranscript)
  const forkTranscript = await storage.loadTranscriptFile(fork.forkPath, { keepAllLeaves: true, strict: true })
  const forkRows = [...forkTranscript.messages.values()]
  const forkArchive = JSON.stringify(forkRows)
  expect(forkArchive).not.toContain('SOURCE_ONLY_LISTING_MARKER')
  expect(forkArchive).not.toContain('FORMER_SKILL_MARKER')
  expect(forkArchive).toContain('CURRENT_SKILL_MARKER')
  expect(forkArchive).toContain('GLOBAL_SKILL_MARKER')
  expect(forkArchive).toContain('RELATIVE_SKILL_MARKER')
  expect(forkRows.some(message => message.type === 'attachment' && (message.attachment as import('./utils/attachments.js').Attachment).type === 'skill_listing')).toBe(false)
  const forkSkills = forkRows.find(message =>
    message.type === 'attachment' &&
      (message.attachment as import('./utils/attachments.js').Attachment).type === 'invoked_skills',
  )
  if (forkSkills?.type !== 'attachment') throw new Error('Fork lost invoked skills')
  expect(forkSkills.attachment).toMatchObject({
    type: 'invoked_skills',
    skills: [
      { name: 'DestinationSkill', path: join(targetCwd, '.cat-code', 'skills', 'destination', 'SKILL.md') },
      { name: 'GlobalSkill', path: join(process.env.CLAUDE_CONFIG_DIR!, 'skills', 'global', 'SKILL.md') },
      { name: 'RelativeSkill', path: 'skills/relative/SKILL.md' },
    ],
  })
  bootstrap.clearInvokedSkills()
  const forkResume = await loadConversationForResume(fork.sessionId, fork.forkPath, { interruptedTurn: 'ignore' })
  expect(forkResume).not.toBeNull()
  const reopenedFork = JSON.stringify(forkResume!.messages)
  expect(reopenedFork).not.toContain('SOURCE_ONLY_LISTING_MARKER')
  expect(reopenedFork).not.toContain('FORMER_SKILL_MARKER')
  expect(reopenedFork).toContain('CURRENT_SKILL_MARKER')
  expect(reopenedFork).toContain('GLOBAL_SKILL_MARKER')
  expect(reopenedFork).toContain('RELATIVE_SKILL_MARKER')
  expect([...bootstrap.getInvokedSkills().values()].map(skill => skill.skillName).sort()).toEqual(['DestinationSkill', 'GlobalSkill', 'RelativeSkill'])

  const { restoreHeadlessSessionFromLog } = await import('./cli/print.js')
  let headlessState = getDefaultAppState()
  const headlessFork = restoreHeadlessSessionFromLog(resumed!, true, update => {
    headlessState = update(headlessState)
  })
  const headlessForkMessages = JSON.stringify(headlessFork.messages)
  expect(headlessForkMessages).not.toContain('SOURCE_ONLY_LISTING_MARKER')
  expect(headlessForkMessages).not.toContain('FORMER_SKILL_MARKER')
  expect(headlessForkMessages).toContain('CURRENT_SKILL_MARKER')
  expect(headlessForkMessages).toContain('GLOBAL_SKILL_MARKER')
  expect(headlessForkMessages).toContain('RELATIVE_SKILL_MARKER')
  if (resumedListing?.type !== 'attachment' || resumedSkills?.type !== 'attachment') {
    throw new Error('Resume lost historical attachment rows')
  }
  expect(resumedListing).toMatchObject(listing)
  expect(resumedSkills).toMatchObject(invoked)

  let providerCalls = 0
  const providerPrompts: string[] = []
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* ({ messages, tools }) {
    providerCalls++
    providerPrompts.push(JSON.stringify(normalizeMessagesForAPI(messages, tools)))
    yield assistant([{ type: 'text', text: 'continued successfully at the destination' }])
  }))
  const runtime = engine([historicalTool], { initialMessages: resumed!.messages })
  const controller = createQueryEngineSessionController(runtime)
  const configuration = handoffConfiguration()
  await controller.configureWorkspaceHandoff(configuration)
  await (await controller.startHandoffContinuation()).completion
  expect(providerCalls).toBe(1)
  expect(providerPrompts[0]).not.toContain('SOURCE_ONLY_LISTING_MARKER')
  expect(providerPrompts[0]).not.toContain('FORMER_SKILL_MARKER')
  expect(providerPrompts[0]).toContain('CURRENT_SKILL_MARKER')
  expect(providerPrompts[0]).toContain('GLOBAL_SKILL_MARKER')
  expect(providerPrompts[0]).toContain('RELATIVE_SKILL_MARKER')
  const success = controller.getWorkspaceHandoffSnapshot()
  if (success?.record.kind !== 'valid' || !success.record.record.terminal) throw new Error('Missing continuation checkpoint')
  await storage.verifyResumeCheckpoint(success.record.record.terminal.checkpoint)
  expect(await controller.releaseWorkspaceHandoff(configuration.identity.operationId, 'open')).toBe('applied')
  await controller.submit('Continue with a destination follow up')
  expect(providerCalls).toBe(2)
  expect(providerPrompts[1]).not.toContain('SOURCE_ONLY_LISTING_MARKER')
  expect(providerPrompts[1]).not.toContain('FORMER_SKILL_MARKER')
  expect(providerPrompts[1]).toContain('CURRENT_SKILL_MARKER')
  expect(providerPrompts[1]).toContain('GLOBAL_SKILL_MARKER')
  expect(providerPrompts[1]).toContain('RELATIVE_SKILL_MARKER')
  await storage.flushCurrentTranscriptDurably()
  expect((await fsPromises.readFile(transcriptPath, 'utf8'))).toContain('SOURCE_ONLY_LISTING_MARKER')

  // A later relocation record cannot reinterpret the fixed V1 proof: the
  // checkpoint remains anchored to the exact archived prefix bytes.
  writeSessionRelocation({ ...relocation, movedAt: 3, backup: join(root, 'later-backup'), transitions: [
    ...relocation.transitions,
    { id: randomUUID(), afterFrameId: savedProgress.uuid, source: target, target: original, movedAt: 2 },
    { id: randomUUID(), afterFrameId: savedProgress.uuid, source: original, target, movedAt: 3 },
  ] })
  await storage.verifyResumeCheckpoint(success.record.record.terminal.checkpoint)

  const completeTranscript = await fsPromises.readFile(transcriptPath, 'utf8')
  for (const [retained, changed] of [
    ['ARCHIVE_USER_MARKER', 'ALTERED_USER_MARKER'],
    ['ARCHIVE_TOOL_RESULT_MARKER', 'ALTERED_TOOL_RESULT_MARKER'],
    ['CURRENT_SKILL_MARKER', 'ALTERED_SKILL_MARKER'],
    ['FORMER_SKILL_MARKER', 'ALTERED_FORMER_SKILL_MARKER'],
    ['SOURCE_ONLY_LISTING_MARKER', 'ALTERED_SOURCE_ONLY_LISTING_MARKER'],
  ]) {
    const corrupted = completeTranscript.replace(retained, changed)
    expect(corrupted).not.toBe(completeTranscript)
    await fsPromises.writeFile(transcriptPath, corrupted)
    await expect(runtime.sealResumeCheckpoint()).rejects.toThrow('Transcript resume projection differs')
    await expect(runtime.verifyResumeCheckpoint(success.record.record.terminal.checkpoint)).rejects.toThrow('prefix digest differs')
    await fsPromises.writeFile(transcriptPath, completeTranscript)
  }
  expect(await fsPromises.readFile(transcriptPath, 'utf8')).toContain('SOURCE_ONLY_LISTING_MARKER')
  expect(originalTranscript).toContain('SOURCE_ONLY_LISTING_MARKER')
})

test.each(['before_claim', 'while_running', 'after_success', 'after_failure'] as const)('real engine cancellation ordering preserves %s execution evidence', async ordering => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const seed = createUserMessage({ content: 'original requested work' })
  await storage.recordTranscript([seed])
  await storage.flushCurrentTranscriptDurably()
  let providerCalls = 0
  let releaseProvider!: () => void
  const blockedProvider = new Promise<void>(resolve => { releaseProvider = resolve })
  const completed = assistant([{ type: 'text', text: 'actual execution result' }])
  if (ordering === 'after_failure') completed.isApiErrorMessage = true
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    providerCalls++
    if (ordering === 'while_running') await blockedProvider
    yield completed
  }))
  const runtime = engine([], { initialMessages: [seed] })
  const controller = createQueryEngineSessionController(runtime)
  const configuration = handoffConfiguration()
  await controller.configureWorkspaceHandoff(configuration)
  const cancelId = randomUUID()
  if (ordering === 'before_claim') {
    await controller.cancelWorkspaceHandoff(cancelId)
    await expect(controller.startHandoffContinuation()).rejects.toThrow('cannot be replayed')
    await controller.settleWorkspaceHandoff('cancelled')
    expect(providerCalls).toBe(0)
    expect(controller.getWorkspaceHandoffSnapshot()?.record).toMatchObject({ kind: 'valid', record: {
      consumed: false, cancellation: { cancelId, application: 'prevented_start' }, terminal: { outcome: 'not_started' } } })
    return
  }
  let lateCancellation: Promise<void> | null = null
  const unsubscribe = controller.subscribeHandoffStatus(() => {
    if (ordering.startsWith('after_') && !lateCancellation && controller.getWorkspaceHandoffSnapshot()?.execution === 'finalizing') {
      // Assign a sentinel before cancel's synchronous notification can recur.
      lateCancellation = Promise.resolve()
      lateCancellation = controller.cancelWorkspaceHandoff(cancelId)
    }
  })
  const { completion } = await controller.startHandoffContinuation()
  if (ordering === 'while_running') {
    while (!providerCalls) await Bun.sleep(1)
    await controller.cancelWorkspaceHandoff(cancelId)
    releaseProvider()
  }
  await completion
  if (lateCancellation) await lateCancellation
  unsubscribe()
  const snapshot = controller.getWorkspaceHandoffSnapshot()!
  expect(snapshot.record.kind).toBe('valid')
  if (snapshot.record.kind !== 'valid') throw new Error('Missing real execution receipt')
  const record = snapshot.record.record
  expect(record.inputCommitted).toBe(true)
  expect(record.terminal?.outcome).toBe(ordering === 'while_running' ? 'interrupted' : ordering === 'after_failure' ? 'failed' : 'success')
  expect(record.cancellation?.application).toBe(ordering === 'while_running' ? 'abort_signalled' : 'too_late')
  if (ordering.startsWith('after_')) expect(record.terminal!.order).toBeLessThan(record.cancellation!.order)
  expect(providerCalls).toBe(1)
  await runtime.verifyResumeCheckpoint(record.terminal!.checkpoint)
  await (await controller.startHandoffContinuation()).completion
  expect(providerCalls).toBe(1)
  if (ordering === 'after_success') {
    await expect(controller.settleWorkspaceHandoff('uncertain')).rejects.toThrow('cannot publish a warning')
    expect(runtime.getMessages().some(message => message.type === 'system' && message.subtype === 'workspace_handoff_outcome')).toBe(false)
  }
})

test.each(['saved', 'cleared', 'absent'] as const)('resume routes restore equivalent metadata with a %s goal', async goalState => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createThreadGoal } = await import('./utils/threadGoal.js')
  const seed = createUserMessage({ content: 'retained request' })
  const reply = assistant([{ type: 'text', text: 'retained response' }])
  await storage.recordTranscript([seed, reply])
  await storage.flushCurrentTranscriptDurably()
  const sessionId = bootstrap.getSessionId()
  const path = storage.getTranscriptPathForSession(sessionId)
  const goal = createThreadGoal(sessionId, 'Finish the saved request')
  const timestamp = new Date().toISOString()
  const snapshot = { messageId: seed.uuid, trackedFileBackups: {}, timestamp }
  const attribution = { type: 'attribution-snapshot', messageId: randomUUID(), surface: 'cli', fileStates: {} }
  const replacements = [{ kind: 'tool-result', toolUseId: 'saved-call', replacement: 'saved preview' }]
  const collapse = { type: 'marble-origami-commit', sessionId, collapseId: '0000000000000001',
    summaryUuid: randomUUID(), summaryContent: 'saved collapse', summary: 'saved summary',
    firstArchivedUuid: seed.uuid, lastArchivedUuid: seed.uuid }
  const collapseSnapshot = { type: 'marble-origami-snapshot', sessionId, staged: [], armed: true, lastSpawnTokens: 42 }
  const entries = [
    { type: 'custom-title', sessionId, customTitle: 'Saved title' },
    { type: 'tag', sessionId, tag: 'saved-tag' },
    { type: 'agent-name', sessionId, agentName: 'Saved agent' },
    { type: 'agent-color', sessionId, agentColor: 'blue' },
    { type: 'agent-setting', sessionId, agentSetting: 'implementor' },
    { type: 'mode', sessionId, mode: 'coordinator' },
    { type: 'worktree-state', sessionId, worktreeSession: null },
    { type: 'pr-link', sessionId, prNumber: 17, prUrl: 'https://github.com/test/repo/pull/17', prRepository: 'test/repo', timestamp },
    { type: 'file-history-snapshot', messageId: seed.uuid, snapshot, isSnapshotUpdate: false },
    attribution,
    { type: 'content-replacement', sessionId, replacements },
    collapse, collapseSnapshot,
    ...(goalState === 'absent' ? [] : [{ type: 'thread-goal-updated', sessionId, goal, timestamp }]),
    ...(goalState === 'cleared' ? [{ type: 'thread-goal-cleared', sessionId, goalId: goal.goalId, timestamp }] : []),
  ]
  await fsPromises.appendFile(path, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
  const imported = await storage.loadTranscriptFromFile(path)
  const lite = { ...imported, messages: [], sessionId }
  const expected = {
    sessionId, customTitle: 'Saved title', tag: 'saved-tag',
    agentName: 'Saved agent', agentColor: 'blue', agentSetting: 'implementor', mode: 'coordinator',
    worktreeSession: null, prNumber: 17, prUrl: 'https://github.com/test/repo/pull/17', prRepository: 'test/repo',
    contentReplacements: replacements, contextCollapseCommits: [collapse], contextCollapseSnapshot: collapseSnapshot,
    attributionSnapshots: [attribution], fullPath: path,
    threadGoal: goalState === 'saved' ? JSON.parse(JSON.stringify(goal)) : goalState === 'cleared' ? null : undefined,
  }
  for (const [source, explicitPath] of [
    [sessionId, undefined], [sessionId, path], [imported, undefined], [lite, undefined],
  ] as const) {
    const restored = await loadConversationForResume(source, explicitPath, { interruptedTurn: 'ignore' })
    expect(restored).toMatchObject(expected)
    expect(restored?.messages.map(message => message.uuid)).toEqual([seed.uuid, reply.uuid])
    expect(JSON.parse(JSON.stringify(restored?.fileHistorySnapshots))).toEqual([snapshot])
  }
})

test.each([false, true])('resume routes retain message-level agent names with an explicit rename: %s', async renamed => {
  const { createUserMessage } = await import('./utils/messages.js')
  const seed = Object.assign(createUserMessage({ content: 'retained request' }), {
    agentName: 'Saved agent',
  })
  await storage.recordTranscript([seed, assistant([{ type: 'text', text: 'retained response' }])])
  await storage.flushCurrentTranscriptDurably()
  const sessionId = bootstrap.getSessionId()
  const path = storage.getTranscriptPathForSession(sessionId)
  if (renamed) {
    await fsPromises.appendFile(path, JSON.stringify({
      type: 'agent-name', sessionId, agentName: 'Renamed agent',
    }) + '\n')
  }
  const imported = await storage.loadTranscriptFromFile(path)
  const lite = { ...imported, messages: [], sessionId }
  for (const [source, explicitPath] of [
    [sessionId, undefined], [sessionId, path], [imported, undefined], [lite, undefined],
  ] as const) {
    const restored = await loadConversationForResume(source, explicitPath, { interruptedTurn: 'ignore' })
    expect(restored?.agentName).toBe(renamed ? 'Renamed agent' : 'Saved agent')
  }
})

test('a confirmed failed continuation has its own durable notice without replaying work or releasing the review hold', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const { isWorkspaceHandoffSnapshot } = await import('../app/shared/workspaceHandoff.js')
  const seed = createUserMessage({ content: 'original requested work' })
  await storage.recordTranscript([seed])
  await storage.flushCurrentTranscriptDurably()
  let providerCalls = 0
  const failed = assistant([{ type: 'text', text: 'Connection interrupted after partial output.' }])
  failed.isApiErrorMessage = true
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    providerCalls++
    yield failed
  }))
  const runtime = engine([], { initialMessages: [seed] })
  const controller = createQueryEngineSessionController(runtime)
  const configuration = handoffConfiguration()
  await controller.configureWorkspaceHandoff(configuration)
  await (await controller.startHandoffContinuation()).completion
  expect(controller.getWorkspaceHandoffSnapshot()?.record).toMatchObject({
    kind: 'valid', record: { consumed: true, terminal: { outcome: 'failed' } },
  })

  // The host requests conservative settlement; the engine owns the proof of
  // whether this is a known failure or genuinely missing completion evidence.
  await controller.settleWorkspaceHandoff('uncertain')
  const snapshot = controller.getWorkspaceHandoffSnapshot()!
  expect(snapshot).toMatchObject({
    gate: { mode: 'review', requiresUserReconciliation: true },
    record: { kind: 'valid', record: { notice: { outcome: 'continuation_failed' } } },
  })
  expect(isWorkspaceHandoffSnapshot(snapshot)).toBe(true)
  if (snapshot.record.kind !== 'valid') throw new Error('Missing execution receipt')
  const record = snapshot.record.record
  for (const altered of [
    { ...record, consumed: false, inputCommitted: false },
    { ...record, terminal: null },
    { ...record, admissionGeneration: null, inputCommitted: false },
    { ...record, terminal: { ...record.terminal!, outcome: 'success' } },
    { ...record, terminal: { ...record.terminal!, outcome: 'interrupted' } },
    { ...record, terminal: { ...record.terminal!, outcome: 'not_started' } },
  ]) {
    expect(isWorkspaceHandoffSnapshot({ ...snapshot, record: { kind: 'valid', record: altered } })).toBe(false)
  }
  const visible = toSDKMessages([...runtime.getMessages()]).find(message =>
    message.type === 'system' && message.subtype === 'local_command_output') as { content: string }
  expect(visible.content).toBe('The workspace changed successfully, but the work that followed failed. Send a message to review progress and continue.')
  expect(visible.content).not.toContain('could not be confirmed')
  expect(await runtime.readHandoffOutcome(configuration.identity.operationId)).toBe('continuation_failed')
  await runtime.verifyResumeCheckpoint(record.notice!.checkpoint)
  await controller.settleWorkspaceHandoff('uncertain')
  expect(runtime.getMessages().filter(message => message.type === 'system' && message.subtype === 'workspace_handoff_outcome')).toHaveLength(1)
  expect(await controller.releaseWorkspaceHandoff(configuration.identity.operationId, 'open')).toBe('refused')
  await expect(controller.submit('automatic retry', { isMeta: true })).rejects.toThrow('user reconciliation')
  expect(providerCalls).toBe(1)

  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const resumed = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  expect(resumed).not.toBeNull()
  const reopened = createRuntimeBackedAppSession({
    queryEngineConfig: engineConfig([], { initialMessages: resumed!.messages }),
  })
  expect(reopened.requiresHandoffReconciliation()).toBe(true)
  expect(reopened.canStartAutomaticTurn()).toBe(false)
  expect(providerCalls).toBe(1)
})

test('restart recovers genuine input committed before reconciliation receipt without replaying that input', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const seed = createUserMessage({ content: 'original work' })
  await storage.recordTranscript([seed])
  await storage.flushCurrentTranscriptDurably()
  let providerCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () { providerCalls++; yield assistant([{ type: 'text', text: 'unexpected replay' }]) }))
  const runtime = engine([], { initialMessages: [seed] })
  const controller = createQueryEngineSessionController(runtime)
  const configuration = handoffConfiguration(false)
  await controller.configureWorkspaceHandoff(configuration)
  await controller.settleWorkspaceHandoff('uncertain')
  const status = controller.getWorkspaceHandoffSnapshot()!
  if (status.record.kind !== 'valid' || !status.record.record.notice) throw new Error('Missing real warning receipt')
  const notice = status.record.record.notice
  const inputUuid = randomUUID(), contextUuid = randomUUID()
  await expect(drain(runtime.submitMessage('review the actual progress', {
    uuid: inputUuid, handoffReconciliationAdmission: true,
    handoffReconciliationContext: { operationId: configuration.identity.operationId, noticeUuid: notice.displayUuid, contextUuid },
    onHandoffInputCommitted: async () => { throw new Error('isolated process death before receipt') },
  }))).rejects.toThrow('before receipt')
  expect(providerCalls).toBe(0)
  const transcriptPath = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const loaded = await loadConversationForResume(bootstrap.getSessionId(), transcriptPath, { interruptedTurn: 'ignore' })
  expect(loaded).not.toBeNull()
  const replacement = createQueryEngineSessionController(engine([], { initialMessages: loaded!.messages }))
  await replacement.configureWorkspaceHandoff({ ...configuration, recover: true, observerGeneration: randomUUID() })
  expect(replacement.getWorkspaceHandoffSnapshot()).toMatchObject({ gate: { mode: 'open', requiresUserReconciliation: false },
    record: { kind: 'valid', record: { reconciliation: { noticeUuid: notice.displayUuid, inputUuid, contextUuid } } } })
  expect(providerCalls).toBe(0)
})

test('a recovered actual SDK APIError uses the existing enumerable JSON logging representation in the seal', async () => {
  const { APIError } = await import('@anthropic-ai/sdk')
  const { createSystemAPIErrorMessage } = await import('./utils/messages.js')
  const error = new APIError(503, { error: { type: 'api_error', message: 'isolated recovered transport' } }, 'isolated recovered transport', new Headers({ 'request-id': 'isolated' }))
  const recovered = createSystemAPIErrorMessage(error, 0, 1, 2)
  const completed = assistant([{ type: 'text', text: 'completed after actual SDK recovery' }])
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () { yield recovered as never; yield completed }))
  const runtime = engine([])
  await drain(runtime.submitMessage('complete after recovery'))
  const checkpoint = await runtime.sealResumeCheckpoint()
  await runtime.verifyResumeCheckpoint(checkpoint)
  const loaded = await storage.loadTranscriptFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()), { prefixBytes: checkpoint.prefixBytes, strict: true, keepAllLeaves: true })
  expect(loaded.messages.get(recovered.uuid as UUID)).toMatchObject({ error: { status: 503, error: { error: { type: 'api_error', message: 'isolated recovered transport' } } } })
})

test('execution evidence refuses unsafe parent traversal, conflicting identity, malformed and oversized records', async () => {
  const { readWorkspaceHandoffExecution, updateWorkspaceHandoffExecution, workspaceHandoffExecutionDirectory } = await import('./utils/workspaceHandoffExecutionState.js')
  const { createUserMessage } = await import('./utils/messages.js')
  await storage.recordTranscript([createUserMessage({ content: 'lease authority' })])
  await storage.flushCurrentTranscriptDurably()
  const identity = handoffConfiguration().identity
  const first = await updateWorkspaceHandoffExecution(identity, () => ({ ...identity, version: 1, origin: 'fresh', revision: 1,
    consumed: false, inputCommitted: false, cancellation: null, terminal: null, notice: null, reconciliation: null }))
  expect(await readWorkspaceHandoffExecution(identity)).toMatchObject({ kind: 'valid', record: first })
  expect(await readWorkspaceHandoffExecution({ ...identity, appSessionId: randomUUID() })).toEqual({ kind: 'identity_mismatch' })
  const directory = join(workspaceHandoffExecutionDirectory(), identity.engineSessionId)
  const path = join(directory, `${identity.operationId}.json`)
  const text = await fsPromises.readFile(path, 'utf8')
  await fsPromises.writeFile(path, text.replace('"version":1', '"version":99'))
  expect(await readWorkspaceHandoffExecution(identity)).toEqual({ kind: 'invalid' })
  await fsPromises.writeFile(path, 'x'.repeat(16 * 1024 + 1))
  expect(await readWorkspaceHandoffExecution(identity)).toEqual({ kind: 'invalid' })
  await fsPromises.writeFile(path, text)
  await fsPromises.rename(directory, `${directory}-outside`)
  await fsPromises.symlink(`${directory}-outside`, directory)
  expect(await readWorkspaceHandoffExecution(identity)).toEqual({ kind: 'invalid' })
  await expect(updateWorkspaceHandoffExecution(identity, previous => ({ ...previous!, revision: previous!.revision + 1 }))).rejects.toThrow('unavailable')
})

test.each(['file_sync', 'replacement', 'directory_sync', 'base_sync', 'config_sync'] as const)('execution record %s failure retains prior evidence or remains unconfirmed until its barrier passes', async failure => {
  const { readWorkspaceHandoffExecution, updateWorkspaceHandoffExecution, workspaceHandoffExecutionDirectory } = await import('./utils/workspaceHandoffExecutionState.js')
  const { createUserMessage } = await import('./utils/messages.js')
  await storage.recordTranscript([createUserMessage({ content: 'lease authority' })])
  await storage.flushCurrentTranscriptDurably()
  const identity = handoffConfiguration().identity
  const previous = await updateWorkspaceHandoffExecution(identity, () => ({ ...identity, version: 1, origin: 'fresh', revision: 1,
    consumed: false, inputCommitted: false, cancellation: null, terminal: null, notice: null, reconciliation: null }))
  const realOpen = fsPromises.open, realRename = fsPromises.rename
  const directory = join(workspaceHandoffExecutionDirectory(), identity.engineSessionId)
  const faults: { mockRestore(): void }[] = []
  let replacementPublished = false
  const linkSyncFailure = ['directory_sync', 'base_sync', 'config_sync'].includes(failure)
  const selectedDirectory = failure === 'base_sync' ? workspaceHandoffExecutionDirectory() : failure === 'config_sync' ? process.env.CLAUDE_CONFIG_DIR! : directory
  if (linkSyncFailure) faults.push(spyOn(fsPromises, 'rename').mockImplementation(async (...args) => {
    await realRename(...args)
    if (String(args[1]).startsWith(directory)) replacementPublished = true
  }))
  if (failure === 'replacement') faults.push(spyOn(fsPromises, 'rename').mockImplementation(async (...args) => {
    if (String(args[1]).startsWith(directory)) throw new Error('isolated record replacement failure')
    return realRename(...args)
  }))
  else faults.push(spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const handle = await realOpen(...args)
    if ((failure === 'file_sync' && String(args[0]).startsWith(directory) && String(args[0]).endsWith('.tmp')) ||
      (linkSyncFailure && replacementPublished && String(args[0]) === selectedDirectory)) handle.sync = async () => { throw new Error('isolated record sync failure') }
    return handle
  }))
  try {
    await expect(updateWorkspaceHandoffExecution(identity, old => ({ ...old!, revision: old!.revision + 1, consumed: true }))).rejects.toThrow()
    const status = await readWorkspaceHandoffExecution(identity)
    if (linkSyncFailure) expect(status).toEqual({ kind: 'unreadable' })
    else expect(status).toMatchObject({ kind: 'valid', record: previous })
  } finally { for (const fault of faults) fault.mockRestore() }
  expect(await readWorkspaceHandoffExecution(identity)).toMatchObject({ kind: 'valid', record: { consumed: linkSyncFailure, revision: linkSyncFailure ? 2 : 1 } })
})

test('execution-store terminal evidence is immutable and replacement revisions remain monotonic', async () => {
  const { updateWorkspaceHandoffExecution, readWorkspaceHandoffExecution } = await import('./utils/workspaceHandoffExecutionState.js')
  const { createUserMessage } = await import('./utils/messages.js')
  const intended = [createUserMessage({ content: 'independent persisted projection' })]
  await storage.recordTranscript(intended)
  const checkpoint = await storage.sealResumeCheckpoint(intended)
  const identity = handoffConfiguration().identity
  const terminal = { outcome: 'success' as const, order: 1, checkpoint }
  const original = await updateWorkspaceHandoffExecution(identity, () => ({ ...identity, version: 1, origin: 'fresh', revision: 1,
    consumed: true, inputCommitted: true, cancellation: null, terminal, notice: null, reconciliation: null }))
  await expect(updateWorkspaceHandoffExecution(identity, old => ({ ...old!, revision: 1 }))).rejects.toThrow('replacement')
  await expect(updateWorkspaceHandoffExecution(identity, old => ({ ...old!, revision: old!.revision + 1,
    terminal: { ...terminal, outcome: 'failed' } }))).rejects.toThrow('Conflicting')
  await expect(updateWorkspaceHandoffExecution(identity, old => ({ ...old!, revision: old!.revision + 1,
    forgedPath: '/forged' }))).rejects.toThrow('Invalid')
  expect(await readWorkspaceHandoffExecution(identity)).toEqual({ kind: 'valid', record: original })
  const extended = await updateWorkspaceHandoffExecution(identity, old => ({ ...old!, revision: old!.revision + 1,
    cancellation: { cancelId: randomUUID(), application: 'too_late', order: 2 } }))
  expect(extended.revision).toBe(2)
  expect(extended.terminal).toEqual(terminal)
})

test('handoff storage migration initializes only private metadata and preserves transcript and host-ledger bytes', async () => {
  const { migrateWorkspaceHandoffStorage } = await import('./migrations/migrateWorkspaceHandoffStorage.js')
  const { workspaceHandoffExecutionDirectory } = await import('./utils/workspaceHandoffExecutionState.js')
  const { createUserMessage } = await import('./utils/messages.js')
  await storage.recordTranscript([createUserMessage({ content: 'saved conversation remains owned' })])
  await storage.flushCurrentTranscriptDurably()
  const transcript = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const ledgerDirectory = join(process.env.CLAUDE_CONFIG_DIR!, 'workspace-jumps')
  await fsPromises.mkdir(ledgerDirectory, { recursive: true, mode: 0o700 })
  const ledger = join(ledgerDirectory, `${randomUUID()}.json`)
  await fsPromises.writeFile(ledger, '{"version":1,"preserve":"host-owned"}\n', { mode: 0o600 })
  const beforeTranscript = await fsPromises.readFile(transcript), beforeLedger = await fsPromises.readFile(ledger)
  expect(migrateWorkspaceHandoffStorage()).toBeNull()
  expect((await fsPromises.stat(workspaceHandoffExecutionDirectory())).mode & 0o777).toBe(0o700)
  expect(await fsPromises.readFile(transcript)).toEqual(beforeTranscript)
  expect(await fsPromises.readFile(ledger)).toEqual(beforeLedger)
})

test('live reconciliation receipt retry reuses one accepted input and context before exactly one provider execution', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const { workspaceHandoffExecutionDirectory } = await import('./utils/workspaceHandoffExecutionState.js')
  const seed = createUserMessage({ content: 'saved user request' })
  await storage.recordTranscript([seed]); await storage.flushCurrentTranscriptDurably()
  let calls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () { calls++; yield assistant([{ type: 'text', text: 'reviewed once' }]) }))
  const runtime = engine([], { initialMessages: [seed] })
  const controller = createQueryEngineSessionController(runtime)
  await controller.configureWorkspaceHandoff(handoffConfiguration(false))
  await controller.settleWorkspaceHandoff('uncertain')
  const uuid = randomUUID(), realRename = fsPromises.rename
  let failed = false
  const fault = spyOn(fsPromises, 'rename').mockImplementation(async (...args) => {
    if (!failed && String(args[0]).startsWith(workspaceHandoffExecutionDirectory())) {
      const staged = await fsPromises.readFile(String(args[0]), 'utf8')
      if (staged.includes('"reconciliation":{')) { failed = true; throw new Error('isolated reconciliation receipt replacement failure') }
    }
    return realRename(...args)
  })
  try { await expect(controller.submit('review existing work', { uuid })).rejects.toThrow('receipt replacement failure') }
  finally { fault.mockRestore() }
  expect(controller.requiresHandoffReconciliation()).toBe(true)
  expect(calls).toBe(0)
  await controller.submit('review existing work', { uuid })
  expect(calls).toBe(1)
  const status = controller.getWorkspaceHandoffSnapshot()!
  if (status.record.kind !== 'valid' || !status.record.record.reconciliation) throw new Error('Missing real reconciliation')
  const contextUuid = status.record.record.reconciliation.contextUuid
  expect(runtime.getMessages().filter(message => message.uuid === uuid)).toHaveLength(1)
  expect(runtime.getMessages().filter(message => message.uuid === contextUuid)).toHaveLength(1)
  await storage.flushCurrentTranscriptDurably()
  const lines = (await fsPromises.readFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(lines.filter(message => message.uuid === uuid)).toHaveLength(1)
  expect(lines.filter(message => message.uuid === contextUuid)).toHaveLength(1)
})

test('warning receipt recovery preserves an existing warning kind and duplicate settlement cannot re-arm reconciled review', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const seed = createUserMessage({ content: 'existing accepted work' })
  await storage.recordTranscript([seed]); await storage.flushCurrentTranscriptDurably()
  const configuration = handoffConfiguration(false)
  const runtime = engine([], { initialMessages: [seed] })
  // Model a crash after the real warning writer, before its execution receipt.
  const saved = await runtime.persistHandoffOutcome(configuration.identity.operationId, 'uncertain')
  const controller = createQueryEngineSessionController(runtime)
  await controller.configureWorkspaceHandoff({ ...configuration, recover: true })
  await Promise.all([controller.settleWorkspaceHandoff('failed'), controller.settleWorkspaceHandoff('cancelled')])
  const first = controller.getWorkspaceHandoffSnapshot()!
  expect(first.record).toMatchObject({ kind: 'valid', record: { notice: { displayUuid: saved[0]!.uuid, outcome: 'uncertain' } } })
  let calls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () { calls++; yield assistant([{ type: 'text', text: 'genuine review performed' }]) }))
  await controller.submit('review current progress', { uuid: randomUUID() })
  expect(controller.requiresHandoffReconciliation()).toBe(false)
  const before = await fsPromises.readFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()), 'utf8')
  await controller.settleWorkspaceHandoff('cancelled')
  expect(controller.requiresHandoffReconciliation()).toBe(false)
  expect(controller.getWorkspaceHandoffSnapshot()?.gate.mode).toBe('open')
  expect(await fsPromises.readFile(storage.getTranscriptPathForSession(bootstrap.getSessionId()), 'utf8')).toBe(before)
  expect(calls).toBe(1)
})

test('restart recovery durably settles an existing warning with restored runtime rows and never replays continuation', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const { updateWorkspaceHandoffExecution } = await import('./utils/workspaceHandoffExecutionState.js')
  const seed = createUserMessage({ content: 'accepted work before process restart' })
  await storage.recordTranscript([seed])
  await storage.flushCurrentTranscriptDurably()
  const configuration = handoffConfiguration()
  const sourceRuntime = engine([], { initialMessages: [seed] })
  const savedWarning = await sourceRuntime.persistHandoffOutcome(configuration.identity.operationId, 'uncertain')
  await updateWorkspaceHandoffExecution(configuration.identity, () => ({
    ...configuration.identity,
    version: 1,
    origin: 'fresh',
    revision: 1,
    consumed: true,
    inputCommitted: false,
    cancellation: { cancelId: randomUUID(), application: 'too_late', order: 1 },
    terminal: null,
    notice: null,
    reconciliation: null,
  }))

  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const resumed = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  expect(resumed?.messages.some(message => message.type === 'assistant' && message.isInternalNoResponseSentinel)).toBe(true)
  let providerCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    providerCalls++
    yield assistant([{ type: 'text', text: 'must not replay recovered continuation' }])
  }))

  const runtime = engine([], { initialMessages: resumed!.messages })
  const controller = createQueryEngineSessionController(runtime)
  await controller.configureWorkspaceHandoff({ ...configuration, recover: true, observerGeneration: randomUUID() })
  await controller.settleWorkspaceHandoff('failed')

  const settled = controller.getWorkspaceHandoffSnapshot()
  expect(settled).toMatchObject({ execution: 'unconfirmed', gate: { mode: 'review', requiresUserReconciliation: true },
    record: { kind: 'valid', record: { consumed: true, terminal: null,
      notice: { displayUuid: savedWarning[0]!.uuid, contextUuid: savedWarning[1]!.uuid, outcome: 'uncertain' } } } })
  expect(runtime.getMessages().filter(message => message.uuid === savedWarning[0]!.uuid)).toHaveLength(1)
  expect(runtime.getMessages().filter(message => message.uuid === savedWarning[1]!.uuid)).toHaveLength(1)
  expect(runtime.getMessages().some(message => message.type === 'assistant' && message.isInternalNoResponseSentinel)).toBe(true)
  if (settled?.record.kind !== 'valid' || !settled.record.record.notice) throw new Error('Missing recovered warning checkpoint')
  await storage.verifyResumeCheckpoint(settled.record.record.notice.checkpoint)
  const loaded = await storage.loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
  const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  expect(active.messages.some(message => message.type === 'assistant' && message.isInternalNoResponseSentinel)).toBe(true)
  expect(providerCalls).toBe(0)
  await expect(controller.startHandoffContinuation()).rejects.toThrow()
})

test.each(['fresh', 'legacy'] as const)('replacement with absent %s execution evidence preserves historical uncertainty without inventing no-start or replay', async origin => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const seed = createUserMessage({ content: 'possibly partially completed historic work' })
  await storage.recordTranscript([seed]); await storage.flushCurrentTranscriptDurably()
  let calls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () { calls++; yield assistant([{ type: 'text', text: 'must not replay' }]) }))
  const configuration = handoffConfiguration()
  const runtime = engine([], { initialMessages: [seed] })
  const controller = createQueryEngineSessionController(runtime)
  await controller.configureWorkspaceHandoff({ ...configuration, origin, recover: true, observerGeneration: randomUUID() })
  await expect(controller.cancelWorkspaceHandoff(randomUUID())).rejects.toThrow('unconfirmed')
  await controller.settleWorkspaceHandoff('uncertain')
  expect(controller.getWorkspaceHandoffSnapshot()).toMatchObject({ execution: 'unconfirmed', gate: { mode: 'review' },
    record: { kind: 'valid', record: { consumed: false, terminal: null, cancellation: null, notice: { outcome: 'uncertain' } } } })
  await expect(controller.startHandoffContinuation()).rejects.toThrow()
  expect(calls).toBe(0)
})

test.each(['success', 'reconciled', 'historical'] as const)('a fresh source handoff retires only converged %s ownership and refuses the old release', async prior => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const seed = createUserMessage({ content: 'original accepted work' })
  await storage.recordTranscript([seed]); await storage.flushCurrentTranscriptDurably()
  const oldConfiguration = handoffConfiguration(prior === 'success')
  const nextConfiguration = handoffConfiguration(false)
  let controller: ReturnType<typeof createQueryEngineSessionController>
  let snapshotDuringReservation: ReturnType<typeof controller.getWorkspaceHandoffSnapshot> | undefined
  const nextJump = buildTool({
    name: 'NextJump', inputSchema: z.object({}), description: async () => 'jump', prompt: async () => 'jump',
    maxResultSizeChars: 1000, renderToolUseMessage: () => null,
    async call(_input, context) {
      expect(() => controller.reserveHandoff(oldConfiguration.identity.operationId)).toThrow('has not converged')
      controller.reserveHandoff(nextConfiguration.identity.operationId)
      snapshotDuringReservation = controller.getWorkspaceHandoffSnapshot()
      const request = { operationId: nextConfiguration.identity.operationId, toolUseId: context.toolUseId! }
      context.turnHandoff!.reserve(context, request)
      context.turnHandoff!.accept(context, request)
      return { data: 'accepted' }
    },
    mapToolResultToToolResultBlockParam: (_data, id) => ({ type: 'tool_result', tool_use_id: id, content: 'next movement accepted' }),
  })
  let calls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    calls++
    yield assistant(calls === (prior === 'historical' ? 1 : 2)
      ? [{ type: 'tool_use', id: 'next-jump', name: 'NextJump', input: {} }]
      : [{ type: 'text', text: 'completed prior work or genuine review' }])
  }))
  const runtime = engine([nextJump], { initialMessages: [seed] })
  controller = createQueryEngineSessionController(runtime)
  await controller.configureWorkspaceHandoff({ ...oldConfiguration,
    ...(prior === 'historical' ? { historical: true as const, origin: 'legacy' as const, recover: true } : {}) })
  if (prior === 'success') {
    await (await controller.startHandoffContinuation()).completion
    expect(await controller.releaseWorkspaceHandoff(oldConfiguration.identity.operationId, 'open')).toBe('applied')
  } else if (prior === 'reconciled') {
    await controller.settleWorkspaceHandoff('uncertain')
    await controller.submit('review the existing progress', { uuid: randomUUID() })
  }
  expect(controller.getWorkspaceHandoffSnapshot()?.gate.mode).toBe('open')
  const output: SDKMessage[] = []
  const unsubscribe = controller.subscribe(event => { if (event.type === 'message') output.push(event.message) })
  await controller.submit('move the next requested task')
  unsubscribe()
  expect(output.findLast(message => message.type === 'result')).toMatchObject({ subtype: 'handoff', operation_id: nextConfiguration.identity.operationId })
  expect(snapshotDuringReservation).toBeNull()
  await controller.configureWorkspaceHandoff(nextConfiguration)
  expect(controller.getWorkspaceHandoffSnapshot()).toMatchObject({ operationId: nextConfiguration.identity.operationId,
    record: { kind: 'absent' }, gate: { mode: 'held', reservationOperationId: nextConfiguration.identity.operationId } })
  expect(await controller.releaseWorkspaceHandoff(oldConfiguration.identity.operationId, 'open')).toBe('refused')
  expect(controller.getHandoffReservation()).toBe(nextConfiguration.identity.operationId)
  expect(calls).toBe(prior === 'historical' ? 1 : 2)
})

test.each(['thinking', 'unresolved-tool', 'whitespace'] as const)(
  'V2 seals legitimate resume filtering and genuine review once: %s', async kind => {
    const { createUserMessage } = await import('./utils/messages.js')
    const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
    const { updateWorkspaceHandoffExecution } = await import('./utils/workspaceHandoffExecutionState.js')
    const generation = randomUUID()
    const configuration = { identity: { appSessionId: randomUUID(), engineSessionId: bootstrap.getSessionId(),
      operationId: randomUUID(), continuationId: randomUUID(), sourceGeneration: randomUUID(),
      admissionGeneration: generation, operationSha256: 'd'.repeat(64) },
      observerGeneration: generation, origin: 'fresh' as const, recover: false }
    const user = createUserMessage({ content: 'preserved original task' })
    const removed = assistant(kind === 'thinking'
      ? [{ type: 'thinking', thinking: 'unfinished reasoning', signature: '' }]
      : kind === 'unresolved-tool'
        ? [{ type: 'tool_use', id: 'uncertain-read', name: 'Read', input: {} }]
        : [{ type: 'text', text: ' \n ' }])
    const failed = assistant([{ type: 'text', text: 'provider interruption' }])
    failed.isApiErrorMessage = true
    const source = engine([], { initialMessages: [user, removed, failed] })
    await storage.recordTranscript([...source.getMessages()])
    const notice = await source.persistHandoffOutcome(configuration.identity.operationId, 'uncertain')
    const checkpoint = await source.sealResumeCheckpoint()
    expect(checkpoint.version).toBe(2)
    await updateWorkspaceHandoffExecution(configuration.identity, () => ({
      ...configuration.identity, version: 1, origin: 'fresh', revision: 1, consumed: true, inputCommitted: false,
      cancellation: null, terminal: null,
      notice: { displayUuid: notice[0]!.uuid, contextUuid: notice[1]!.uuid, outcome: 'uncertain', checkpoint },
      reconciliation: null,
    }))
    let providerCalls = 0
    spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
      providerCalls++
      yield assistant([{ type: 'text', text: 'reviewed saved progress without repeating tools' }])
    }))
    const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
    const restored = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
    expect(restored!.messages.some(message => message.uuid === removed.uuid)).toBe(false)
    const runtime = engine([], { initialMessages: restored!.messages })
    const controller = createQueryEngineSessionController(runtime)
    await controller.configureWorkspaceHandoff({ ...configuration, recover: true, observerGeneration: randomUUID() })
    expect(controller.requiresHandoffReconciliation()).toBe(true)
    expect(controller.canStartAutomaticTurn()).toBe(false)
    expect(providerCalls).toBe(0)
    await storage.recordTranscript([...runtime.getMessages()])
    const resumedProof = await runtime.sealResumeCheckpoint()
    await runtime.verifyResumeCheckpoint(resumedProof)
    await controller.submit('review saved progress and continue', { uuid: randomUUID() })
    expect(providerCalls).toBe(1)
    expect(controller.requiresHandoffReconciliation()).toBe(false)
    const restarted = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
    const next = createQueryEngineSessionController(engine([], { initialMessages: restarted!.messages }))
    await next.configureWorkspaceHandoff({ ...configuration, recover: true, observerGeneration: randomUUID() })
    expect(next.requiresHandoffReconciliation()).toBe(false)
    expect(providerCalls).toBe(1)
    const archived = await storage.loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
    expect(archived.messages.has(removed.uuid as UUID)).toBe(true)
    await storage.verifyResumeCheckpoint(checkpoint)
  },
)

test('V2 seals A/whitespace/B resume with both original user identities', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { deserializeMessages } = await import('./utils/conversationRecovery.js')
  const first = createUserMessage({ content: 'first input' })
  const whitespace = assistant([{ type: 'text', text: '\n  ' }])
  const second = createUserMessage({ content: 'second input' })
  const completed = assistant([{ type: 'text', text: 'saved response' }])
  await storage.recordTranscript([first, whitespace, second, completed])
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  await storage.flushCurrentTranscriptDurably()
  const loaded = await storage.loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
  const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  const restored = deserializeMessages(active.messages)
  expect(restored.filter(message => message.type === 'user').map(message => [message.uuid, message.message.content]))
    .toEqual([[first.uuid, first.message.content], [second.uuid, second.message.content]])
  const checkpoint = await engine([], { initialMessages: restored }).sealResumeCheckpoint()
  expect(checkpoint).toMatchObject({ version: 2, messageCount: 3 })
  await storage.verifyResumeCheckpoint(checkpoint)
})

test('restart certifies a previously persisted failed review without automatically entering provider', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const { updateWorkspaceHandoffExecution } = await import('./utils/workspaceHandoffExecutionState.js')
  const generation = randomUUID()
  const configuration = { identity: { appSessionId: randomUUID(), engineSessionId: bootstrap.getSessionId(),
    operationId: randomUUID(), continuationId: randomUUID(), sourceGeneration: randomUUID(),
    admissionGeneration: generation, operationSha256: 'e'.repeat(64) },
    observerGeneration: generation, origin: 'fresh' as const, recover: false }
  const user = createUserMessage({ content: 'original task' })
  const orphan = assistant([{ type: 'thinking', thinking: 'interrupted reasoning', signature: '' }])
  const failed = assistant([{ type: 'text', text: 'provider interruption' }])
  failed.isApiErrorMessage = true
  const source = engine([], { initialMessages: [user, orphan, failed] })
  await storage.recordTranscript([...source.getMessages()])
  const notice = await source.persistHandoffOutcome(configuration.identity.operationId, 'uncertain')
  const checkpoint = await source.sealResumeCheckpoint()
  await updateWorkspaceHandoffExecution(configuration.identity, () => ({
    ...configuration.identity, version: 1, origin: 'fresh', revision: 1, consumed: true, inputCommitted: false,
    cancellation: null, terminal: null,
    notice: { displayUuid: notice[0]!.uuid, contextUuid: notice[1]!.uuid, outcome: 'uncertain', checkpoint },
    reconciliation: null,
  }))
  let providerCalls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    providerCalls++
    yield assistant([{ type: 'text', text: 'user requested follow-up' }])
  }))
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const restored = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  const runtime = engine([], { initialMessages: restored!.messages })
  const controller = createQueryEngineSessionController(runtime)
  await controller.configureWorkspaceHandoff({ ...configuration, recover: true, observerGeneration: randomUUID() })
  // Reproduce the old crash cut: input/context reached disk, sealing failed
  // before the reconciliation ledger or any provider entry.
  const realSeal = storage.sealResumeCheckpoint
  const failingSeal = spyOn(storage, 'sealResumeCheckpoint').mockRejectedValue(new Error('synthetic proof failure'))
  const inputUuid = randomUUID()
  try {
    await expect(controller.submit('review saved progress', { uuid: inputUuid })).rejects.toThrow('synthetic proof failure')
  } finally { failingSeal.mockRestore() }
  expect(storage.sealResumeCheckpoint).toBe(realSeal)
  expect(providerCalls).toBe(0)
  const restarted = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  expect(restarted!.messages.some(message => message.uuid === inputUuid)).toBe(true)
  const next = createQueryEngineSessionController(engine([], { initialMessages: restarted!.messages }))
  await next.configureWorkspaceHandoff({ ...configuration, recover: true, observerGeneration: randomUUID() })
  expect(next.requiresHandoffReconciliation()).toBe(false)
  expect(providerCalls).toBe(0)
  await next.submit('now inspect the saved progress', { uuid: randomUUID() })
  expect(providerCalls).toBe(1)
  const again = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  expect(again!.messages.filter(message => message.uuid === inputUuid)).toHaveLength(1)
})

test('saved V1 raw proofs retain their meaning while new seals use V2', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createHash } = await import('node:crypto')
  const { resumeProjectionSha256 } = await import('./utils/resumeCheckpoint.js')
  const user = createUserMessage({ content: 'preserved original task' })
  const orphan = assistant([{ type: 'thinking', thinking: 'unfinished', signature: '' }])
  const completed = assistant([{ type: 'text', text: 'completed message' }])
  await storage.recordTranscript([user, orphan, completed])
  await storage.flushCurrentTranscriptDurably()
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const bytes = await fsPromises.readFile(path)
  const loaded = await storage.loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
  const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
  const legacy = { version: 1 as const, prefixBytes: bytes.length,
    prefixSha256: createHash('sha256').update(bytes).digest('hex'), activeTipUuid: completed.uuid,
    projectionSha256: resumeProjectionSha256(active.messages), messageCount: active.messages.length }
  await storage.verifyResumeCheckpoint(legacy)
  const runtime = engine([], { initialMessages: [user, orphan, completed] })
  const current = await runtime.sealResumeCheckpoint()
  expect(current).toMatchObject({ version: 2, messageCount: 2 })
  expect(legacy.messageCount).toBe(3)
  await storage.verifyResumeCheckpoint(legacy)
  await storage.verifyResumeCheckpoint(current)
  await expect(storage.verifyResumeCheckpoint({ ...legacy, version: 2 })).rejects.toThrow('projection differs')
  await fsPromises.writeFile(path, (await fsPromises.readFile(path, 'utf8')).replace('unfinished', 'tamperedxx'))
  await expect(storage.verifyResumeCheckpoint(legacy)).rejects.toThrow('digest differs')
  await expect(storage.verifyResumeCheckpoint(current)).rejects.toThrow('digest differs')
})

test('V2 sealing rejects missing completed results and altered observed unfinished rows', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const user = createUserMessage({ content: 'original task' })
  const call = assistant([{ type: 'tool_use', id: 'completed-call', name: 'Read', input: {} }])
  const result = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'completed-call', content: 'real result' }] })
  const unfinished = assistant([{ type: 'tool_use', id: 'unfinished-call', name: 'Read', input: { file_path: 'original' } }])
  const completed = assistant([{ type: 'text', text: 'saved response' }])
  const intended = [user, call, result, unfinished, completed]
  await storage.recordTranscript(intended)
  const runtime = engine([], { initialMessages: intended })
  await runtime.sealResumeCheckpoint()
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const original = await fsPromises.readFile(path, 'utf8')
  await fsPromises.writeFile(path, original.replace('\"file_path\":\"original\"', '\"file_path\":\"altered\"'))
  await expect(runtime.sealResumeCheckpoint()).rejects.toThrow('assistant content differs')
  await fsPromises.writeFile(path, original)
  const withoutResult = engine([], { initialMessages: [user, call, unfinished, completed] })
  await expect(withoutResult.sealResumeCheckpoint()).rejects.toThrow('projection differs')
  await fsPromises.writeFile(path, original.split('\n').filter(line => {
    if (!line) return true
    return JSON.parse(line).uuid !== result.uuid
  }).join('\n'))
  await expect(runtime.sealResumeCheckpoint()).rejects.toThrow('projection differs')
})

test.each(['complete', 'fail'] as const)('mid-turn human queued attachment is durable before consumption and next provider: %s', async outcome => {
  const { enqueue, resetCommandQueue } = await import('./utils/messageQueueManager.js')
  const { setCommandLifecycleListener } = await import('./utils/commandLifecycle.js')
  const initialUuid = randomUUID()
  const queuedUuid = randomUUID()
  const gate = Promise.withResolvers<void>()
  let attachmentSyncStarted = false
  let consumed = false
  let providerCalls = 0
  resetCommandQueue()
  setCommandLifecycleListener((uuid, state) => { if (uuid === queuedUuid && state === 'started') consumed = true })
  const observe = buildTool({
    name: 'ObserveQueued', inputSchema: z.object({}), description: async () => 'observe', prompt: async () => 'observe',
    maxResultSizeChars: 1000, renderToolUseMessage: () => null,
    async call() { return { data: 'observed' } },
    mapToolResultToToolResultBlockParam: (_data, id) => ({ type: 'tool_result', tool_use_id: id, content: 'observed' }),
  })
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    providerCalls++
    if (providerCalls === 1) {
      enqueue({ value: 'human input during work', mode: 'prompt', uuid: queuedUuid })
      yield assistant([{ type: 'tool_use', id: 'observe-queued', name: 'ObserveQueued', input: {} }])
    } else yield assistant([{ type: 'text', text: 'received queued user input' }])
  }))
  const runtime = engine([observe], {
    flushCurrentTranscriptDurably: async uuid => {
      if (uuid !== initialUuid) {
        attachmentSyncStarted = true
        await gate.promise
        if (outcome === 'fail') throw new Error('synthetic attachment sync failure')
      }
      await storage.flushCurrentTranscriptDurably(uuid)
    },
  })
  let failure: unknown
  let frames: SDKMessage[] = []
  const turn = drain(runtime.submitMessage('start work', { uuid: initialUuid }))
    .then(output => { frames = output }, error => { failure = error })
  try {
    for (let i = 0; i < 200 && !attachmentSyncStarted; i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(attachmentSyncStarted).toBe(true)
    expect(consumed).toBe(false)
    expect(providerCalls).toBe(1)
    gate.resolve()
    await turn
    if (outcome === 'complete') {
      expect(failure).toBeUndefined()
      expect(consumed).toBe(true)
      expect(providerCalls).toBe(2)
      const receipt = await storage.getSessionQueueOperations(bootstrap.getSessionId())
      expect(receipt.messageUuids.has(queuedUuid)).toBe(true)
      expect(receipt.operations.find(operation => operation.uuid === queuedUuid)?.queueVersion).toBe(2)
    } else {
      expect(consumed).toBe(false)
      expect(providerCalls).toBe(1)
      expect(!!failure || frames.some(frame => frame.type === 'result' && frame.is_error)).toBe(true)
    }
  } finally {
    gate.resolve()
    await turn
    setCommandLifecycleListener(null)
    resetCommandQueue()
  }
})

test('stored queue receipts validate source UUID and preserve task/peer semantics', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createAttachmentMessage } = await import('./utils/attachments.js')
  const human = randomUUID()
  const task = randomUUID()
  const peer = randomUUID()
  const meta = randomUUID()
  await storage.recordTranscript([createUserMessage({ content: 'seed owner' })])
  await storage.recordQueueOperation({ type: 'queue-operation', queueVersion: 2,
    operation: 'reserve', sessionId: bootstrap.getSessionId(), timestamp: new Date().toISOString(), uuid: human })
  await storage.flushCurrentTranscriptDurably()
  const reserved = await storage.getSessionQueueOperations(bootstrap.getSessionId())
  expect(reserved.messageUuids.has(human)).toBe(false)
  expect(reserved.operations.at(-1)).toMatchObject({ operation: 'reserve', queueVersion: 2, uuid: human })
  const attachments = [
    { type: 'queued_command', commandMode: 'prompt', source_uuid: human, prompt: 'human input' },
    { type: 'queued_command', commandMode: 'task-notification', source_uuid: task, prompt: 'task output' },
    { type: 'queued_command', commandMode: 'prompt', source_uuid: peer, prompt: 'peer input', origin: { kind: 'coordinator' } },
    { type: 'queued_command', commandMode: 'prompt', source_uuid: meta, prompt: 'system input', isMeta: true },
    { type: 'queued_command', commandMode: 'prompt', source_uuid: 'invalid-source', prompt: 'invalid identity' },
  ]
  await storage.recordTranscript(attachments.map(attachment => createAttachmentMessage(attachment as never)))
  await storage.flushCurrentTranscriptDurably()
  const receipt = await storage.getSessionQueueOperations(bootstrap.getSessionId())
  expect(receipt.messageUuids.has(human)).toBe(true)
  for (const uuid of [task, peer, meta, 'invalid-source']) expect(receipt.messageUuids.has(uuid as UUID)).toBe(false)
})

test('damaged-tail restore persists sanitized disclosure and waits for one genuine durable user admission', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const { RECOVERY_CONTEXT } = await import('./utils/transcriptTailRecovery.js')
  const seed = createUserMessage({ content: 'saved task before process loss' })
  await storage.recordTranscript([seed])
  await storage.flushCurrentTranscriptDurably()
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const damaged = Buffer.from('{"type":"assistant","private":"must never enter model context')
  await fsPromises.appendFile(path, damaged)
  await storage.prepareOwnedTranscriptForResume(bootstrap.getSessionId(), path)
  let providerCalls = 0
  let resumeHookCalls = 0
  spies.push(spyOn(hooks, 'executeSessionStartHooks').mockImplementation(async function* () {
    resumeHookCalls++
  }))
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    providerCalls++
    yield assistant([{ type: 'text', text: 'responded to the new user review' }])
  }))
  const restored = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'defer' })
  expect(restored?.tailRecovery?.reviewRequired).toBe(true)
  expect(restored?.turnInterruptionState).toEqual({ kind: 'none' })
  expect(JSON.stringify(restored!.messages)).not.toContain('must never enter model context')
  expect(restored!.messages.some(message => message.type === 'user' && message.isMeta && message.message.content === RECOVERY_CONTEXT)).toBe(true)
  const runtime = engine([], { initialMessages: restored!.messages })
  const controller = createQueryEngineSessionController(runtime)
  expect(controller.canStartAutomaticTurn()).toBe(false)
  await expect(controller.submit('automatic follow-up', { isMeta: true })).rejects.toThrow('genuine user')
  expect(providerCalls).toBe(0)
  expect(resumeHookCalls).toBe(0)
  await controller.submit('review the intact saved progress', { uuid: randomUUID() })
  expect(providerCalls).toBe(1)
  expect(runtime.requiresRecoveryReview()).toBe(false)
  expect(await fsPromises.readFile(join(transcriptRecoveryDirectory(path), "tail.bin"))).toEqual(damaged)
  const restarted = engine([], { initialMessages: [...runtime.getMessages()] })
  expect(restarted.requiresRecoveryReview()).toBe(false)
  expect(providerCalls).toBe(1)
})

test('durability never accepts an expected row appended only after the transcript sync', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const seed = createUserMessage({ content: 'owned durable history' })
  await storage.recordTranscript([seed])
  await storage.flushCurrentTranscriptDurably()
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const absentUuid = randomUUID()
  const lateRow = { type: 'user', uuid: absentUuid, sessionId: bootstrap.getSessionId(), parentUuid: seed.uuid,
    timestamp: new Date().toISOString(), message: { role: 'user', content: 'arrived after sync' } }
  let syncCalls = 0
  const realOpen = fsPromises.open
  spies.push(spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const handle = await realOpen(...args)
    if (String(args[0]) === path) {
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        await sync()
        syncCalls++
        await fsPromises.appendFile(path, JSON.stringify(lateRow) + '\n')
      }
    }
    return handle
  }))
  await expect(storage.flushCurrentTranscriptDurably(absentUuid)).rejects.toThrow('UUID is not durable')
  expect(syncCalls).toBe(0)
})

test('failed recovery admission remains held across restart despite a surviving user record', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
  const seed = createUserMessage({ content: 'saved task' })
  await storage.recordTranscript([seed])
  await storage.flushCurrentTranscriptDurably()
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  await fsPromises.appendFile(path, '{"unfinished":')
  await storage.prepareOwnedTranscriptForResume(bootstrap.getSessionId(), path)
  const restored = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
  let calls = 0
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* () {
    calls++
    yield assistant([{ type: 'text', text: 'responded once to genuine new input' }])
  }))
  const failed = engine([], { initialMessages: restored!.messages, flushCurrentTranscriptDurably: async uuid => {
    await storage.flushCurrentTranscriptDurably(uuid)
    throw new Error('synthetic recovery admission barrier failure')
  } })
  const controller = createQueryEngineSessionController(failed)
  await expect(controller.submit('first review attempt', { uuid: randomUUID() })).rejects.toThrow('admission barrier failure')
  expect(calls).toBe(0)
  expect(failed.requiresRecoveryReview()).toBe(true)
  const next = engine([], { initialMessages: [...failed.getMessages()] })
  const nextController = createQueryEngineSessionController(next)
  expect(nextController.canStartAutomaticTurn()).toBe(false)
  expect(calls).toBe(0)
  await nextController.submit('new genuine review after restart', { uuid: randomUUID() })
  expect(calls).toBe(1)
  expect(engine([], { initialMessages: [...next.getMessages()] }).requiresRecoveryReview()).toBe(false)
})

for (const destination of [false, true]) for (const streaming of [false, true]) for (const allowedTools of [[], ['Read']]) {
  test(`${destination ? 'destination' : 'ordinary'} raw Skill and real hook context survive ${streaming ? 'streaming' : 'ordinary'} continuation with ${allowedTools.length} permission rules`, async () => {
    process.env.CLAUDE_CODE_SIMPLE = '0'
    const { SkillTool } = await import('./tools/SkillTool/SkillTool.js')
    const { normalizeMessagesForAPI, createUserMessage } = await import('./utils/messages.js')
    const { buildProviderInstructionAssembly } = await import('./services/api/instructionAssembly.js')
    const { createQueryEngineSessionController } = await import('./app-runtime/createQueryEngineSessionController.js')
    spies.push(spyOn(growthbook, 'checkStatsigFeatureGate_CACHED_MAY_BE_STALE').mockImplementation(name => name === 'tengu_streaming_tool_execution2' && streaming))
    const hookMarkers = { PreToolUse: 'RAW_PRE_HOOK_MARKER', PostToolUse: 'RAW_POST_HOOK_MARKER' }
    const command: import('./commands.js').Command = {
      name: 'raw-context-fixture', type: 'prompt', description: 'Synthetic context', source: 'builtin',
      progressMessage: 'loading fixture', contentLength: 30, allowedTools,
      getPromptForCommand: async () => [{ type: 'text', text: 'RAW_SKILL_INSTRUCTION_MARKER' }],
      hooks: Object.fromEntries(Object.entries(hookMarkers).map(([event, marker]) => [event, [{ matcher: 'ObserveContext', hooks: [{
        type: 'command', command: `printf '%s' '{"hookSpecificOutput":{"hookEventName":"${event}","additionalContext":"${marker}"}}'`,
      }] }]])),
    }
    const observe = buildTool({ name: 'ObserveContext', inputSchema: z.object({}), description: async () => 'observe', prompt: async () => 'observe',
      maxResultSizeChars: 100, renderToolUseMessage: () => null, async call() { return { data: 'observed' } },
      mapToolResultToToolResultBlockParam: (_data, id) => ({ type: 'tool_result', tool_use_id: id, content: 'observed' }),
    })
    const commands = await import('./commands.js')
    spies.push(spyOn(commands, 'getCommands').mockResolvedValue([command]))
    const tools = [SkillTool, observe]
    const { StreamingToolExecutor } = await import('./services/tools/StreamingToolExecutor.js')
    const completedResults = StreamingToolExecutor.prototype.getCompletedResults
    let sampling = false
    const streamedContext = new Set<string>()
    spies.push(spyOn(StreamingToolExecutor.prototype, 'getCompletedResults').mockImplementation(function* (this: import('./services/tools/StreamingToolExecutor.js').StreamingToolExecutor) {
      for (const update of completedResults.call(this)) {
        if (sampling && update.message?.type === 'attachment' &&
            ['command_permissions', 'hook_additional_context'].includes(update.message.attachment.type)) streamedContext.add(update.message.uuid)
        yield update
      }
    }))
    const requests: Message[][] = []
    const projected: string[] = []
    spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* (args) {
      sampling = true
      requests.push([...args.messages])
      // Use the same production instruction assembly and normalization as the provider.
      const assembly = buildProviderInstructionAssembly({ provider: 'openai', messages: args.messages,
        systemPrompt: args.systemPrompt, userContext: {}, systemContext: {} })
      projected.push(JSON.stringify(normalizeMessagesForAPI(assembly.openAIInstructionAssembly?.inputMessages ?? args.messages, tools, 'openai')))
      if (requests.length === 1) yield assistant([{ type: 'tool_use', id: 'fixture-skill', name: 'Skill', input: { skill: command.name } }])
      else if (requests.length === 2) yield assistant([{ type: 'tool_use', id: 'fixture-observe', name: observe.name, input: {} }])
      else yield assistant([{ type: 'text', text: 'context applied' }])
      if (streaming && requests.length <= 2) {
        const expected = requests.length === 1 ? 1 : 3
        const deadline = Date.now() + 10_000
        while (streamedContext.size < expected && Date.now() < deadline) {
          await Bun.sleep(0)
          yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } } } as never
        }
      }
      sampling = false
    }))
    const seed = createUserMessage({ content: 'synthetic workspace work' })
    await storage.recordTranscript([seed])
    const runtime = engine(tools, { initialMessages: [seed], commands: [command],
      canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input }),
    })
    const controller = createQueryEngineSessionController(runtime)
    if (destination) {
      await controller.configureWorkspaceHandoff(handoffConfiguration())
      const started = await controller.startHandoffContinuation()
      await started.completion
    } else await controller.submit('apply the synthetic context')
    expect(requests).toHaveLength(3)
    if (streaming) expect(streamedContext.size).toBe(3)
    const rows = runtime.getMessages()
    const supplemental = rows.filter(m => m.type === 'attachment' && ['command_permissions', 'hook_additional_context'].includes(m.attachment.type))
    expect(supplemental.map(m => m.type === 'attachment' && m.attachment.type).sort()).toEqual(['command_permissions', 'hook_additional_context', 'hook_additional_context'])
    expect(new Set(rows.map(m => m.uuid)).size).toBe(rows.length)
    for (const marker of ['RAW_SKILL_INSTRUCTION_MARKER', ...Object.values(hookMarkers)]) {
      expect(projected[2]!.split(marker).length - 1).toBe(1)
    }
    if (destination) {
      const snapshot = controller.getWorkspaceHandoffSnapshot()!
      expect(snapshot.record.kind).toBe('valid')
      if (snapshot.record.kind !== 'valid' || !snapshot.record.record.terminal) throw new Error('Expected sealed terminal')
      await storage.verifyResumeCheckpoint(snapshot.record.record.terminal.checkpoint)
      await controller.releaseWorkspaceHandoff(snapshot.operationId, 'open')
    } else await storage.verifyResumeCheckpoint(await runtime.sealResumeCheckpoint())
    await controller.submit('follow-up after context delivery', { uuid: randomUUID() })
    expect(requests).toHaveLength(4)
    const checkpoint = await runtime.sealResumeCheckpoint()
    const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
    const loaded = await storage.loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
    const active = storage.selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)
    for (const row of supplemental) expect(active.messages.filter(m => m.uuid === row.uuid)).toHaveLength(1)
    const restored = await loadConversationForResume(bootstrap.getSessionId(), path, { interruptedTurn: 'ignore' })
    expect(restored!.messages.map(m => m.uuid)).toEqual(storage.intendedResumeProjection([...runtime.getMessages()]).map(m => m.uuid))
    await storage.verifyResumeCheckpoint(checkpoint)
  }, 30_000)
}

test('duplicate intended identity fails before checkpoint writes on every attempt', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const { ResumeIdentityError } = await import('./utils/resumeCheckpoint.js')
  const seed = createUserMessage({ content: 'synthetic checkpoint intent' })
  const done = assistant([{ type: 'text', text: 'saved' }])
  await storage.recordTranscript([seed, done])
  await storage.flushCurrentTranscriptDurably()
  const path = storage.getTranscriptPathForSession(bootstrap.getSessionId())
  const before = await fsPromises.readFile(path)
  for (const duplicate of [seed, { ...seed, message: { ...seed.message, content: 'conflicting content' } }]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await storage.sealResumeCheckpoint([seed, duplicate, done]); throw new Error('Expected rejection') }
      catch (error) {
        expect(error).toBeInstanceOf(ResumeIdentityError)
        expect(error).toMatchObject({ reason: 'duplicate_message_identity', messageUuid: seed.uuid, messageType: 'user' })
      }
      expect(await fsPromises.readFile(path)).toEqual(before)
    }
  }
})

test('recovery verifies retained order while permitting identical repeated emissions only for explicit replacement', async () => {
  const { createUserMessage } = await import('./utils/messages.js')
  const first = createUserMessage({ content: 'first retained instruction' })
  const second = createUserMessage({ content: 'second retained instruction' })
  const done = assistant([{ type: 'text', text: 'completed' }])
  await storage.recordTranscript([first, second, done])
  await storage.markActiveConversationTip(done.uuid as UUID)
  await storage.flushCurrentTranscriptDurably()
  await storage.verifyWorkspaceRecoveryArchive([first, second, first, done])
  const { createAttachmentMessage } = await import('./utils/attachments.js')
  const trailing = createAttachmentMessage({ type: 'hook_additional_context', content: ['unpersisted required context'], hookName: 'PostToolUse:Fixture', hookEvent: 'PostToolUse', toolUseID: 'fixture' })
  await expect(storage.verifyWorkspaceRecoveryArchive([first, second, done, trailing])).rejects.toThrow('discard retained work')
  const path = storage.getTranscriptPath()
  const lines = (await fsPromises.readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  for (const row of lines) {
    if (row.uuid === second.uuid) row.parentUuid = null
    if (row.uuid === first.uuid) row.parentUuid = second.uuid
    if (row.uuid === done.uuid) row.parentUuid = first.uuid
  }
  await fsPromises.writeFile(path, lines.map(row => JSON.stringify(row)).join('\n') + '\n')
  await expect(storage.verifyWorkspaceRecoveryArchive([first, second, done])).rejects.toThrow('order')
})

test.each([false, true])('tool collection retains local-command identity but keeps virtual output out of query state: streaming=%s', async streaming => {
  const { createUserMessage, createCommandInputMessage } = await import('./utils/messages.js')
  const virtual = { ...createUserMessage({ content: 'DISPLAY_ONLY_MARKER' }), isVirtual: true as const }
  const command = createCommandInputMessage('LOCAL_COMMAND_MARKER')
  const probe = buildTool({ name: 'SupplementalRows', inputSchema: z.object({}), description: async () => 'fixture', prompt: async () => 'fixture',
    maxResultSizeChars: 100, renderToolUseMessage: () => null,
    async call() { return { data: 'done', newMessages: [virtual, command] } },
    mapToolResultToToolResultBlockParam: (_data, id) => ({ type: 'tool_result', tool_use_id: id, content: 'done' }),
  })
  spies.push(spyOn(growthbook, 'checkStatsigFeatureGate_CACHED_MAY_BE_STALE').mockImplementation(name => name === 'tengu_streaming_tool_execution2' && streaming))
  let calls = 0
  const requests: Message[][] = []
  spies.push(spyOn(claude, 'queryModelWithStreaming').mockImplementation(async function* ({ messages }) {
    requests.push([...messages])
    if (++calls === 1) yield assistant([{ type: 'tool_use', id: 'supplemental-call', name: probe.name, input: {} }])
    else {
      yield assistant([{ type: 'text', text: 'done' }])
    }
  }))
  await drain(engine([probe]).submitMessage('exercise supplemental rows'))
  expect(calls).toBe(2)
  expect(requests[1]!.find(m => m.uuid === command.uuid)).toEqual(command)
  expect(requests[1]!.some(m => m.uuid === virtual.uuid)).toBe(false)
})
