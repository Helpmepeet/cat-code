import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { TaskState } from '../tasks/types.js'
import type { Message } from '../types/message.js'

export type Invocation = { name: string; input: Record<string, unknown> }
export type Scenario = {
  cells: Invocation[]
  workerCells?: Invocation[]
  codex?: boolean
  compact?: boolean
  compactFirst?: boolean
  restartAfterCompact?: boolean
  compactBeforeBackground?: boolean
  denyRead?: boolean
}

const root = process.env.SCRIPT_RELIABILITY_ROOT
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config')) throw new Error('Isolated Script fixture required')
const scenario: Scenario = JSON.parse(await readFile(join(root, 'scenario.json'), 'utf8'))
const resumePath = process.env.SCRIPT_RELIABILITY_RESUME_PATH
Object.assign(globalThis, { MACRO: { VERSION: 'script-reliability-test' } })
const { currentCodexRelease } = await import('../utils/model/configs.js')
const model = scenario.codex ? currentCodexRelease('astra').id : 'claude-sonnet-4-5'
const accessToken = 'script-fixture-codex-token'
const requests: { worker: boolean; body: unknown }[] = []
const unexpected: string[] = []
const followUp = 'Inspect the isolated Script result.'
const workerPrompt = 'Read-only Script reliability worker fixture.'
let mainIndex = 0
let workerIndex = 0

type StreamEvent = { type: string } & Record<string, unknown>

function eventsToResponse(events: StreamEvent[]): Response {
  const sse = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
}

function anthropicReply(id: string, tool: Invocation | undefined, summary: boolean): Response {
  const text = summary ? '<summary>Inspected the isolated Script results.</summary>' : 'Fixture finished.'
  return eventsToResponse([
    { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', id, name: tool.name, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } },
    { type: 'message_stop' },
  ])
}

function codexReply(id: string, tool: Invocation | undefined): Response {
  const argumentsJson = tool ? JSON.stringify(tool.input) : ''
  const item = { id: `item_${id}`, type: 'function_call', call_id: id, name: tool?.name }
  const messageId = `message_${id}`
  const reply = scenario.compact ? '<summary>Inspected the isolated Script results.</summary>' : 'Fixture finished.'
  const events = tool ? [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: item.id, delta: argumentsJson },
    { type: 'response.function_call_arguments.done', item_id: item.id, arguments: argumentsJson },
    { type: 'response.output_item.done', item: { ...item, arguments: argumentsJson } },
  ] : [
    { type: 'response.output_item.added', output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', item_id: messageId, output_index: 0, content_index: 0, delta: reply },
    { type: 'response.output_item.done', output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: reply, annotations: [] }] } },
  ]
  return eventsToResponse([...events, { type: 'response.completed', response: { id: `response_${id}`, usage: { input_tokens: 1, output_tokens: 1 } } }])
}

function rejectTransport(description: string): never {
  unexpected.push(description)
  throw new Error(`Unexpected fixture transport: ${description}`)
}
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  const headers = new Headers(input instanceof Request ? input.headers : init?.headers)
  const method = input instanceof Request ? input.method : init?.method
  if (method !== 'POST' || !(scenario.codex
    ? url.href === 'https://chatgpt.com/backend-api/codex/responses' && headers.get('authorization') === `Bearer ${accessToken}`
    : url.origin === 'https://api.anthropic.com' && url.pathname === '/v1/messages' && headers.get('x-api-key') === 'script-fixture-anthropic-key')) {
    return rejectTransport(`${method} ${url.origin}${url.pathname}`)
  }
  const body = input instanceof Request ? await input.json() : JSON.parse(String(init?.body))
  const worker = Boolean(scenario.workerCells && body.messages?.some((message: { role: string; content: unknown }) =>
    message.role === 'user' && JSON.stringify(message.content).includes(workerPrompt)))
  const index = worker ? workerIndex++ : mainIndex++
  const id = `${worker ? 'worker' : resumePath ? 'resumed' : 'cell'}_${index}`
  requests.push({ worker, body })
  if (requests.length > scenario.cells.length + (scenario.workerCells?.length ?? 0) + 6) {
    return rejectTransport('Too many model requests')
  }
  const tool = resumePath ? undefined : (worker ? scenario.workerCells : scenario.cells)?.[index]
  return scenario.codex ? codexReply(id, tool) : anthropicReply(id, tool, scenario.compact === true)
}, { preconnect: () => rejectTransport('preconnect') })

const { enableConfigs, saveGlobalConfig } = await import('../utils/config.js')
const { getSessionId, switchSession } = await import('../bootstrap/state.js')
const { asSessionId } = await import('../types/ids.js')
const { QueryEngine } = await import('../QueryEngine.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { FileEditTool } = await import('../tools/FileEditTool/FileEditTool.js')
const { AgentTool } = await import('../tools/AgentTool/AgentTool.js')
const { EXPLORE_AGENT } = await import('../tools/AgentTool/built-in/exploreAgent.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const storage = await import('../utils/sessionStorage.js')
const compactCommand = (await import('../commands/compact/index.js')).default

enableConfigs()
let initialMessages: Message[] | undefined
if (resumePath) {
  const { loadConversationForResume } = await import('../utils/conversationRecovery.js')
  const restored = await loadConversationForResume(undefined, resumePath, { interruptedTurn: 'defer', mutable: false })
  if (!restored?.sessionId) throw new Error('Could not restore the isolated session')
  initialMessages = restored.messages
  switchSession(asSessionId(restored.sessionId), dirname(resumePath))
} else {
  switchSession(asSessionId(crypto.randomUUID()), null, { fresh: true })
}
if (scenario.codex) {
  const { _setWebSocketFactoryForTest } = await import('../services/api/codex-websocket-transport.js')
  _setWebSocketFactoryForTest(() => { throw new Error('The isolated fixture scripts Codex HTTP transport.') })
  const { codexCredentialLifecycle } = await import('../services/api/codexCredentialLifecycle.js')
  await codexCredentialLifecycle.withTransaction('fixture-account', { operationKind: 'legacy_bootstrap' },
    permit => codexCredentialLifecycle.legacyBootstrap(permit, { validatedUntaggedLegacyCredentials: true }))
  if (!saveGlobalConfig(config => ({ ...config, codexOAuth: {
    accessToken, refreshToken: 'fixture-refresh-token', accountId: 'fixture-account', credentialGeneration: 1,
    expiresAt: Date.now() + 86_400_000,
  } }))) throw new Error('Could not seed isolated Codex credentials')
  const { _getConversationIdForRequestForTest, _markStickyHttpFallbackForTest } = await import('../services/api/codex-fetch-adapter.js')
  _markStickyHttpFallbackForTest(_getConversationIdForRequestForTest('fixture-account', model), 'fixture')
}
const backgroundDelivery = Promise.withResolvers<void>()
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: { ...state.toolPermissionContext,
  mode: scenario.denyRead ? 'default' : 'bypassPermissions',
  isBypassPermissionsModeAvailable: true,
  ...(scenario.denyRead ? { alwaysAllowRules: { session: ['REPL'] }, alwaysAskRules: { session: ['Read'] } } : {}),
} }
let engine: InstanceType<typeof QueryEngine>
let transcript: Message[] = []
const lateFrames: unknown[] = []
const restoredBeforeTurn = initialMessages?.slice()
const session = createQueryEngineAppSession({
  initialMessages,
  createEngine: config => (engine = new QueryEngine(config)),
  cwd: process.cwd(), tools: [REPLTool, BashTool, FileReadTool, FileWriteTool, FileEditTool, AgentTool],
  agents: scenario.workerCells ? [{ ...EXPLORE_AGENT, model: 'inherit', tools: ['REPL', 'Read'] }] : [],
  commands: scenario.compact ? [compactCommand] : [], mcpClients: [],
  getAppState: () => state, setAppState: update => {
    state = update(state)
    if (Object.values<TaskState>(state.tasks).some(task => task.type === 'code_mode' && task.delivery === 'delivered')) {
      backgroundDelivery.resolve()
    }
  },
  readFileCache: createFileStateCacheWithSizeLimit(20),
  customSystemPrompt: scenario.compactFirst ? undefined : 'Run the isolated Script fixture.', userSpecifiedModel: model,
  publishLateToolMessage: async frame => {
    lateFrames.push(frame)
    controller.emitMessage(frame)
  },
  onInterruptedToolsSettled: () => controller.notifyToolReceiptSettlement(),
  recordTranscript: async (...args) => {
    transcript = structuredClone(args[0])
    return storage.recordTranscript(...args)
  },
})
const controller = createQueryEngineSessionController(session)
const permissionRequests: string[] = []
controller.subscribe(event => {
  if (event.type !== 'permission.requested') return
  permissionRequests.push(event.request.request.tool_name)
  controller.respondToPermissionRequest(event.request.requestId, {
    behavior: 'deny', message: 'Fixture denied read permission.', decisionClassification: 'user_reject',
  })
})
if (resumePath) {
  if (!scenario.compactFirst) await controller.submit(followUp)
  await controller.submit('/compact Summarize the isolated work.')
  await controller.submit(followUp)
} else {
  await controller.submit('Run the isolated Script reliability scenario.')
  if (scenario.compactBeforeBackground) {
    await controller.submit('/compact Summarize the isolated work.')
    if (!engine!.getMessages().some(message => message.type === 'system' && message.subtype === 'compact_boundary')) {
      throw new Error(JSON.stringify(engine!.getMessages().slice(-6).map(message =>
        message.type === 'user' ? message.message.content
          : message.type === 'system' && 'content' in message ? message.content : message.type)))
    }
  }
  if (scenario.cells.some(cell => cell.input.run_in_background)) {
    await writeFile('release-background.txt', 'continue')
    await backgroundDelivery.promise
    await controller.submit(followUp)
  }
  if (scenario.compact && !scenario.compactBeforeBackground) {
    await controller.submit('/compact Summarize the isolated work.')
    if (!scenario.restartAfterCompact) await controller.submit(followUp)
  }
}
if (unexpected.length || mainIndex < (resumePath ? (scenario.compactFirst ? 2 : 3) : scenario.cells.length + 1) ||
    (scenario.workerCells && workerIndex < scenario.workerCells.length + 1)) {
  const diagnostics = engine!.getMessages().slice(-6).map(message =>
    message.type === 'assistant' ? message.message.content : { type: message.type })
  throw new Error(JSON.stringify({ unexpected, mainIndex, workerIndex, diagnostics }))
}
const sourcePath = storage.getTranscriptPathForSession(getSessionId())
if (scenario.restartAfterCompact) await storage.flushCurrentTranscriptDurably()
await writeFile(join(root, 'evidence.json'), JSON.stringify({ requests, transcript, lateFrames, sourcePath,
  initialMessages: restoredBeforeTurn, permissionRequests, liveMessages: engine!.getMessages(), tasks: state.tasks }))
controller.dispose()
if (scenario.restartAfterCompact) await (await import('../utils/transcriptLease.js')).releaseActiveTranscriptLease()
process.exit(0)
