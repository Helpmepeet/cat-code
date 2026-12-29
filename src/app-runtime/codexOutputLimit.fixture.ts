import { EventEmitter } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = process.env.HOME
if (!root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config')) {
  throw new Error('Isolated Codex output-limit fixture required')
}

const [transport, scenario] = process.argv.slice(2)
const persistentFixture = scenario?.startsWith('persistent-') === true
const effortFixture = persistentFixture || scenario === 'reasoning-effort' || scenario === 'initial-persistent-effort'
const malformedFixture = scenario?.startsWith('malformed-') === true
const workerCorrection = scenario?.startsWith('malformed-worker-') === true
const workerInstruction = 'Keep the isolated worker instruction.'
const workerReceiptStates: string[] = []
const namespaceFixture = scenario === 'tool-namespaces' || scenario === 'unknown-namespace'
const model = effortFixture ? 'gpt-6.3-astra' : 'gpt-6.2-sol'
const accountId = 'output-limit-fixture'
const accessToken = 'synthetic-output-limit-token'
const toolTarget = join(root, 'workspace', 'unexpected-write.txt')
const explicitContinuation = scenario?.startsWith('end-turn-')
const backgroundFixture = scenario === 'persistent-background'
const buildFixture = scenario === 'persistent-build'
const stopFixture = scenario === 'persistent-stop'
const pauseFixture = scenario === 'persistent-pause'
const staleFixture = scenario === 'persistent-stale'
const fallbackFixture = scenario === 'persistent-fallback'
const route404 = scenario === 'persistent-http-404'
const appendTool = scenario === 'end-turn-tool'
const effectLog = join(root, 'workspace', 'effects.txt')
const requests: Array<{ transport: string; body: Record<string, unknown> }> = []
const unexpectedRequests: string[] = []
const clockStatus: Array<{ until: number | null; unavailableReason?: string }> = []
const steeringText = 'Only fix the tests.'
let enqueueSteer: () => void
let rejectedContinuation = false

function clockCall(index: number, name: string, args = {}) {
  const item = {
    type: 'function_call', id: `clock-item-${index}`, call_id: `clock-call-${index}`,
    name, namespace: 'clock', arguments: JSON.stringify(args),
  }
  return { type: 'response.output_item.done', output_index: 0, item }
}

function reasoningItem(index: number) {
  return { type: 'response.output_item.done', output_index: 0, item: {
    type: 'reasoning', id: `reasoning-${index}`, summary: [], encrypted_content: `opaque-reasoning-${index}`,
  } }
}

function respondWithEndTurn(index: number) {
  const id = `end-turn-response-${index}`
  const usage = { input_tokens: 150, output_tokens: 25 }
  if (index === 0 && ['end-turn-reasoning', 'end-turn-empty', 'end-turn-empty-true', 'end-turn-empty-missing'].includes(scenario!)) {
    return [
      ...(scenario === 'end-turn-reasoning' ? [reasoningItem(index)] : []),
      { type: 'response.completed', response: {
        id, usage, ...(scenario !== 'end-turn-empty-missing' && { end_turn: scenario === 'end-turn-empty-true' }),
      } },
    ]
  }
  if (appendTool && index === 1) {
    const item = {
      id: 'append-item', type: 'function_call', call_id: 'append-call', name: 'Bash',
      arguments: JSON.stringify({ command: "printf 'effect\\n' >> effects.txt" }),
    }
    return [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, usage, end_turn: false } },
    ]
  }
  const text = index === 0 ? 'The first part is ready.' : 'The second part is ready.'
  const item = {
    id: `message-${index}`, type: 'message', role: 'assistant', status: 'completed',
    phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }],
  }
  const endTurn = index === 0 && scenario === 'end-turn-missing'
    ? {}
    : { end_turn: index > 0 || scenario === 'end-turn-true' }
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, usage, ...endTurn } },
  ]
}

function respond(requestTransport: string, body: Record<string, unknown>) {
  const index = requests.length
  requests.push({ transport: requestTransport, body })
  if (workerCorrection) {
    if (index === 1) {
      const worker = Object.values(state.tasks).filter(isLocalAgentTask).find(task => task.status === 'running')
      if (!worker || !queuePendingMessageIfRunning(worker.id, workerInstruction, setAppState)) {
        throw new Error('Worker instruction could not be queued')
      }
    }
    if ((index === 3 && scenario === 'malformed-worker-recovers') || index >= 4) return respondWithEndTurn(index)
    const tool = index === 0 ? { name: 'Agent', arguments: JSON.stringify({
      description: 'Read a fixture file', subagent_type: 'Explore', prompt: 'Read the local worker fixture.',
    }) } : index === 1 ? { name: 'Read', arguments: '{"file_path":"worker.txt"}' }
      : { name: 'Read', arguments: '{"file_path":' }
    return [
      { type: 'response.output_item.done', item: {
        type: 'function_call', call_id: 'worker-call-' + index, ...tool,
      } },
      { type: 'response.completed', response: { id: 'worker-correction-' + index } },
    ]
  }
  if (malformedFixture) {
    if (index === 0 && ['malformed-terminal-cut', 'malformed-custom-terminal-cut', 'malformed-unpaired-cut'].includes(scenario!)) {
      const output = scenario === 'malformed-unpaired-cut'
        ? { type: 'response.function_call_arguments.done', item_id: 'orphan', arguments: '{}' }
        : { type: 'response.output_item.done', item: scenario === 'malformed-terminal-cut'
            ? { type: 'function_call', call_id: 'terminal-call', name: 'RecordAction', arguments: '{}' }
            : { type: 'custom_tool_call', call_id: 'terminal-patch', name: 'apply_patch',
                input: '*** Begin Patch\n*** Add File: unexpected-write.txt\n+unexpected effect\n*** End Patch' } }
      return [output, ...(requestTransport === 'websocket' ? [
        { type: 'error', error: { code: 'websocket_connection_limit_reached' } },
      ] : [])]
    }
    if (index === 1 && scenario === 'malformed-recovers-action') {
      return [
        { type: 'response.output_item.done', item: {
          type: 'function_call', id: 'correction-item', call_id: 'correction-call', name: 'RecordAction',
          arguments: '{"label":"corrected"}',
        } },
        { type: 'response.completed', response: { id: 'corrected-response' } },
      ]
    }
    if (index > 0 && scenario !== 'malformed-twice') return respondWithEndTurn(index)
    if (scenario === 'malformed-custom-patch') {
      const input = '*** Begin Patch\n*** Add File: unexpected-write.txt\n+created by the raw patch\n*** End Patch'
      return [
        { type: 'response.output_item.added', item: {
          type: 'custom_tool_call', id: 'patch-item', call_id: 'patch-call', name: 'apply_patch', input: '',
        } },
        { type: 'response.custom_tool_call_input.delta', item_id: 'patch-item', delta: input.slice(0, 20) },
        { type: 'response.custom_tool_call_input.done', item_id: 'patch-item', input },
        { type: 'response.output_item.done', item: {
          type: 'custom_tool_call', id: 'patch-item', call_id: 'patch-call', name: 'apply_patch',
        } },
        { type: 'response.completed', response: { id: 'raw-patch-response' } },
      ]
    }
    const call = { type: 'function_call', id: 'action-item', call_id: 'action-call', name: 'RecordAction' }
    const args = ['malformed-json', 'malformed-twice', 'malformed-hosted', 'malformed-recovers-action'].includes(scenario!) ? '{"broken":'
      : scenario === 'malformed-shape' ? 'null' : '{}'
    const events: Array<Record<string, unknown>> = [
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: args },
    ]
    if (scenario === 'malformed-arguments-done') {
      events.push({ type: 'response.function_call_arguments.done', item_id: call.id, arguments: args })
    }
    if (!['malformed-parseable', 'malformed-arguments-done', 'malformed-terminal-output', 'malformed-transport-cut'].includes(scenario!)) {
      const arguments_ = scenario === 'malformed-conflicting-final' ? '{"label":"terminal"}'
        : scenario === 'malformed-empty' ? '' : args
      events.push({ type: 'response.output_item.done', output_index: 0, item: {
        ...call, arguments: arguments_, ...(scenario === 'malformed-incomplete-status' && { status: 'incomplete' }),
      } })
    }
    if (scenario === 'malformed-mixed') {
      events.push({ type: 'response.output_item.done', output_index: 1, item: {
        ...call, id: 'bad-item', call_id: 'bad-call', arguments: '{"broken":',
      } })
    }
    if (scenario === 'malformed-hosted') events.push({ type: 'response.web_search_call.in_progress' })
    if (scenario === 'malformed-transport-cut') {
      if (requestTransport === 'websocket') events.push({ type: 'error', error: { code: 'websocket_connection_limit_reached' } })
      return events
    }
    events.push({ type: 'response.completed', response: {
      id: `malformed-response-${index}`,
      ...(scenario === 'malformed-terminal-output' && { output: [{ ...call, status: 'completed', arguments: args }] }),
    } })
    return events
  }
  if (namespaceFixture) {
    if (index > 0) return respondWithEndTurn(index)
    const calls = scenario === 'unknown-namespace' ? [['unknown', 'Unknown']] : [
      ['clock', 'Clock'],
      ['calendar', 'Calendar'],
      ['unapproved', 'Denied'],
      ['functions', 'Default'],
    ]
    return [
      ...calls.flatMap(([namespace, callId], outputIndex) => {
        const item = {
          type: 'function_call', id: `item-${callId}`, call_id: callId, name: 'sleep',
          namespace, arguments: JSON.stringify({
            ...(namespace === 'calendar' && { show_line_numbers: true }),
            duration_ms: outputIndex + 1,
          }),
        }
        const done = { type: 'response.output_item.done', output_index: outputIndex, item }
        if (namespace === 'clock') return [done, done]
        return [
          // The calendar member receives its namespace only on the terminal item.
          { type: 'response.output_item.added', output_index: outputIndex, item: {
            ...item, namespace: namespace === 'calendar' ? undefined : namespace, arguments: '',
          } },
          done,
        ]
      }),
      { type: 'response.completed', response: { id: 'namespace-response', end_turn: false } },
    ]
  }
  if (backgroundFixture || buildFixture || stopFixture || pauseFixture || staleFixture || fallbackFixture) {
    if (staleFixture && body.previous_response_id === 'clock-response-0' && !rejectedContinuation) {
      rejectedContinuation = true
      return [{ type: 'error', error: { code: 'previous_response_not_found', message: 'Previous response not found' } }]
    }
    const completed = (end_turn: boolean) => ({
      type: 'response.completed', response: { id: `clock-response-${index}`, end_turn },
    })
    if (pauseFixture && index < 3) {
      if (index === 0) enqueueSteer()
      return [reasoningItem(index), completed(false)]
    }
    if (fallbackFixture && index === 0) {
      const events = respondWithEndTurn(index)
      const terminal = events.at(-1)!
      if ('response' in terminal) terminal.response.end_turn = true
      return events
    }
    if (fallbackFixture && index === 1) {
      return [{ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', summary: [] } }]
    }
    if (fallbackFixture && index === 2) return [completed(false)]
    if (backgroundFixture && index === 0) {
      const item = {
        type: 'function_call', id: 'script-item', call_id: 'script-call', name: 'REPL',
        arguments: JSON.stringify({
          description: 'Wait for a local build fixture and report its result',
          code: `await tools.call({name:"Bash",input:{command:"while [ ! -e release-build ]; do /bin/sleep 0.02; done",work_lifetime:"finite",run_in_background:false}}); output("build-finished-marker");`,
          run_in_background: true,
        }),
      }
      return [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments },
        { type: 'response.output_item.done', output_index: 0, item },
        completed(false),
      ]
    }
    const sleepIndex = buildFixture || backgroundFixture ? 1 : 0
    if (index === sleepIndex && !pauseFixture && !fallbackFixture) {
      return [clockCall(index, 'sleep', { duration_ms: 300_000 }), completed(false)]
    }
    if (buildFixture && index === 0) {
      return [clockCall(index, 'curr_time'), completed(false)]
    }
    return respondWithEndTurn(index)
  }
  if (effortFixture) {
    const events = respondWithEndTurn(index)
    for (const event of events) {
      if ('output_index' in event) event.output_index = 1
      if (event.type === 'response.completed' && 'response' in event) event.response.end_turn = true
    }
    return [reasoningItem(index), ...events]
  }
  if (explicitContinuation) return respondWithEndTurn(index)
  const id = `output-limit-response-${index}`
  const item = {
    id: `message-${index}`, type: 'message', role: 'assistant', status: 'incomplete',
    content: [{ type: 'output_text', text: `Delivered paragraph ${index}.` }],
  }
  const usage = { input_tokens: 150, output_tokens: 25, input_tokens_details: { cached_tokens: 5 } }
  const events: Array<Record<string, unknown>> = [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0]!.text },
  ]
  if (index !== 0 && (scenario !== 'limit' || index > 4)) {
    events.push({ type: 'response.completed', response: { id, usage } })
    return events
  }

  if (scenario === 'limit') {
    item.status = 'completed'
    events.push({ type: 'response.output_item.done', output_index: 0, item })
  }

  const output: Array<Record<string, unknown>> = [item]
  if (scenario === 'streamed-tool' || scenario === 'terminal-tool') {
    const call = { type: 'function_call', id: 'tool-item', call_id: 'write-call', name: 'Write', arguments: '' }
    const args = JSON.stringify({ file_path: toolTarget, content: 'An unsealed tool call wrote this.' })
    if (scenario === 'streamed-tool') {
      events.push(
        { type: 'response.output_item.added', output_index: 1, item: call },
        { type: 'response.function_call_arguments.delta', item_id: call.id, output_index: 1, delta: args },
      )
    }
    output.push({ ...call, arguments: args, status: 'incomplete' })
  }
  events.push({ type: 'response.incomplete', response: {
    id, usage, output, incomplete_details: { reason: 'max_output_tokens' },
  } })
  return events
}

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  if (transport !== 'http' || url !== 'https://chatgpt.com/backend-api/codex/responses' ||
      init?.method !== 'POST' || new Headers(init.headers).get('Authorization') !== `Bearer ${accessToken}`) {
    unexpectedRequests.push(url)
    throw new Error('Unexpected HTTP request from fixture')
  }
  const body = JSON.parse(String(init.body))
  if (route404 && requests.length === 0) {
    requests.push({ transport: 'http', body })
    return new Response(null, { status: 404 })
  }
  const events = respond('http', body)
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}, { preconnect: () => { throw new Error('Network preconnect forbidden') } })

Object.assign(globalThis, { MACRO: { VERSION: 'codex-output-limit-fixture' } })
const { _setWebSocketFactoryForTest } = await import('../services/api/codex-websocket-transport.js')
_setWebSocketFactoryForTest((url, options) => {
  if ((transport !== 'websocket' && !route404) || url !== 'wss://chatgpt.com/backend-api/codex/responses' ||
      new Headers(options.headers).get('Authorization') !== `Bearer ${accessToken}`) {
    unexpectedRequests.push(url)
    throw new Error('Unexpected WebSocket connection from fixture')
  }
  const socket = Object.assign(new EventEmitter(), {
    readyState: 0,
    send(data: string) {
      for (const event of respond('websocket', JSON.parse(data))) {
        queueMicrotask(() => socket.emit('message', JSON.stringify(event)))
      }
    },
    close() { socket.readyState = 3 },
  })
  queueMicrotask(() => {
    socket.readyState = 1
    socket.emit('open')
  })
  return socket
})

const { _getConversationIdForRequestForTest, _markStickyHttpFallbackForTest } = await import('../services/api/codex-fetch-adapter.js')
const { codexCredentialLifecycle } = await import('../services/api/codexCredentialLifecycle.js')
const { getSessionId, switchSession } = await import('../bootstrap/state.js')
const { enableConfigs, saveGlobalConfig } = await import('../utils/config.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { enqueue } = await import('../utils/messageQueueManager.js')
enqueueSteer = () => enqueue({ uuid: crypto.randomUUID(), mode: 'prompt', value: steeringText, composer: true })
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { codexNamespacedToolName } = await import('../utils/codexToolName.js')
const { buildTool } = await import('../Tool.js')
const { z } = await import('zod/v4')
const { isLocalAgentTask, queuePendingMessageIfRunning } = await import('../tasks/LocalAgentTask/LocalAgentTask.js')

enableConfigs()
await codexCredentialLifecycle.withTransaction(accountId, { operationKind: 'legacy_bootstrap' },
  permit => codexCredentialLifecycle.legacyBootstrap(permit, { validatedUntaggedLegacyCredentials: true }))
if (!saveGlobalConfig(config => ({ ...config,
  codexOAuth: { accountId, accessToken, refreshToken: 'synthetic-refresh-token', credentialGeneration: 1,
    expiresAt: Date.now() + 86_400_000 },
}))) throw new Error('Could not seed isolated Codex fixture credentials')
switchSession(getSessionId(), null, { fresh: backgroundFixture })
if (transport === 'http') _markStickyHttpFallbackForTest(_getConversationIdForRequestForTest(accountId, model), 'fixture', accountId)

const initial = getDefaultAppState()
const deniedName = codexNamespacedToolName('unapproved', 'sleep')
let state = { ...initial, toolPermissionContext: {
  ...initial.toolPermissionContext, mode: 'bypassPermissions' as const, isBypassPermissionsModeAvailable: true,
  ...(namespaceFixture && { alwaysDenyRules: { userSettings: [deniedName] } }),
} } as typeof initial
const calls: string[] = []
const setAppState = (update: (prev: typeof state) => typeof state) => {
  const prior = state
  state = update(state)
  if (!workerCorrection) return
  for (const worker of Object.values(state.tasks).filter(isLocalAgentTask)) {
    if (transport === 'http' && !(worker.id in prior.tasks)) {
      _markStickyHttpFallbackForTest(`${getSessionId()}/${worker.id}`, 'fixture', accountId)
    }
    const receipt = worker.pendingMessages?.find(message => message.message === workerInstruction)
    if (receipt && receipt.status !== workerReceiptStates.at(-1)) workerReceiptStates.push(receipt.status)
  }
}
const namespaceTestTools = ['clock', 'calendar', 'unapproved', 'flat'].map(namespace => buildTool({
  name: namespace === 'flat' ? 'sleep' : codexNamespacedToolName(namespace, 'sleep'),
  maxResultSizeChars: 1000,
  inputSchema: z.object({ duration_ms: z.number(), ...(namespace === 'calendar' && { '-n': z.boolean() }) }),
  async description() { return 'Record a tool call in the fixture.' },
  async prompt() { return 'Record a tool call in the fixture.' },
  async call(input) {
    if (namespace === 'calendar' && input['-n'] !== true) throw new Error('Schema alias was not decoded')
    const data = `${namespace}:${input.duration_ms}`
    calls.push(data)
    return { data }
  },
  mapToolResultToToolResultBlockParam(data, tool_use_id) { return { type: 'tool_result', tool_use_id, content: String(data) } },
  renderToolUseMessage() { return null },
}))
const recordAction = buildTool({
  name: 'RecordAction',
  maxResultSizeChars: 1000,
  inputSchema: z.object({ label: z.string().optional() }),
  async description() { return 'Record an action in the fixture.' },
  async prompt() { return 'Record an action in the fixture.' },
  async call({ label }) {
    const data = label ?? 'empty arguments'
    calls.push(data)
    return { data }
  },
  mapToolResultToToolResultBlockParam(data, tool_use_id) { return { type: 'tool_result', tool_use_id, content: String(data) } },
  renderToolUseMessage() { return null },
})
if (workerCorrection) await writeFile('worker.txt', 'Only the worker needs this.')
const tools = workerCorrection ? [
  (await import('../tools/AgentTool/AgentTool.js')).AgentTool,
  (await import('../tools/FileReadTool/FileReadTool.js')).FileReadTool,
] : scenario === 'malformed-custom-patch' || scenario === 'malformed-custom-terminal-cut' ? [(await import('../tools/FilePatchTool/FilePatchTool.js')).FilePatchTool]
  : malformedFixture ? [recordAction] : backgroundFixture ? [
  (await import('../tools/REPLTool/REPLTool.js')).REPLTool,
  (await import('../tools/BashTool/BashTool.js')).BashTool,
] : namespaceFixture ? namespaceTestTools
  : appendTool ? [(await import('../tools/BashTool/BashTool.js')).BashTool]
  : [FileWriteTool]
const session = createQueryEngineAppSession({
  cwd: process.cwd(), commands: [], mcpClients: [], tools,
  agents: workerCorrection ? [{ ...(await import('../tools/AgentTool/built-in/exploreAgent.js')).EXPLORE_AGENT, model: 'inherit' }] : [],
  getAppState: () => state, setAppState,
  readFileCache: createFileStateCacheWithSizeLimit(10), userSpecifiedModel: model,
  customSystemPrompt: 'Answer the isolated fixture request.',
  thinkingConfig: effortFixture ? { type: 'adaptive' } : { type: 'disabled' },
  ...(namespaceFixture || persistentFixture ? {} : { recordTranscript: async () => null }),
})
try {
  if (scenario === 'initial-persistent-effort' || persistentFixture) state = { ...state, persistentMode: true }
  if (scenario === 'reasoning-effort' || fallbackFixture) state = { ...state, effortValue: 'low', persistentMode: false }
  if (scenario === 'persistent-extra') process.env.CLAUDE_CODE_EXTRA_BODY = '{"output_config":{"effort":"high"}}'
  if (scenario === 'persistent-disabled') process.env.CLAUDE_CODE_DISABLE_THINKING = '1'
  if (scenario === 'persistent-env') {
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'persistent'
    state = { ...state, persistentMode: false, effortValue: 'high' }
  }
  if (scenario === 'persistent-raw') {
    process.env.CLAUDE_CODE_EXTRA_BODY = '{"output_config":{"effort":"disabled"}}'
    state = { ...state, persistentMode: false, effortValue: 'persistent' }
  }
  const onPersistentStatus = (status: typeof clockStatus[number]) => {
    clockStatus.push(status)
    if (status.until === null) return
    if (stopFixture) session.interrupt?.()
    else if (backgroundFixture) void Bun.write('release-build', 'done')
    else {
      const outbound = requests.length
      setTimeout(() => {
        if (requests.length !== outbound) throw new Error('Model request escaped during a local rest')
        enqueueSteer()
      }, 20)
    }
  }
  const frames = await Array.fromAsync(session.submitMessage(
    buildFixture ? 'Watch the build, fix any failures, then verify the result.' : 'Write a short prose answer.',
    {
      composer: scenario !== 'persistent-scheduled',
      ...(scenario === 'persistent-goal' ? { isMeta: true } : {}),
      onPersistentStatus,
    },
  ))
  if (scenario === 'reasoning-effort' || fallbackFixture) {
    for (const [index, persistentMode] of [true, true, false].entries()) {
      state = { ...state, persistentMode, effortValue: persistentMode ? 'low' : 'high' }
      frames.push(...await Array.fromAsync(session.submitMessage(`Follow-up ${index + 1}.`, { composer: true })))
    }
  }
  if (unexpectedRequests.length) throw new Error(JSON.stringify(unexpectedRequests))
  let recordedCalls: Array<{ id: string; name: string; codexNamespace?: string }> | undefined
  if (namespaceFixture) {
    const { flushCurrentTranscriptDurably, getTranscriptPath } = await import('../utils/sessionStorage.js')
    await flushCurrentTranscriptDurably()
    const transcript = (await readFile(getTranscriptPath(), 'utf8')).trim().split('\n')
    recordedCalls = transcript.flatMap(line => {
      const entry = JSON.parse(line)
      return entry.type === 'assistant' ? entry.message.content
        .filter((block: { type: string }) => block.type === 'tool_use')
        .map(({ id, name, codexNamespace }: { id: string; name: string; codexNamespace?: string }) => ({
          id, name, codexNamespace,
        })) : []
    })
  }
  await writeFile(join(root, 'evidence.json'), JSON.stringify({
    requests, clockStatus, rejectedContinuation, result: frames.at(-1), wroteFile: await Bun.file(toolTarget).exists(), calls, recordedCalls,
    ...(workerCorrection && { workerInstruction, workerReceiptStates }),
    ...(scenario === 'malformed-custom-patch' && {
      patchResult: await Bun.file(toolTarget).exists() ? await readFile(toolTarget, 'utf8') : null,
    }),
    ...((explicitContinuation || malformedFixture) && {
      assistantText: frames.flatMap(frame => frame.type === 'assistant'
        ? frame.message.content.flatMap(block =>
          block && typeof block === 'object' && 'type' in block && block.type === 'text' &&
          'text' in block && typeof block.text === 'string' ? [block.text] : [])
        : []),
      effects: await Bun.file(effectLog).exists() ? await readFile(effectLog, 'utf8') : '',
    }),
  }))
} finally {
  session.dispose?.()
}
process.exit(0)
