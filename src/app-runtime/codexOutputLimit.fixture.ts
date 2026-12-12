import { EventEmitter } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = process.env.HOME
if (!root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config')) {
  throw new Error('Isolated Codex output-limit fixture required')
}

const [transport, scenario] = process.argv.slice(2)
const effortFixture = scenario === 'reasoning-effort' || scenario === 'initial-persistent-effort'
const namespaceFixture = scenario === 'tool-namespaces' || scenario === 'unknown-namespace'
const model = effortFixture ? 'gpt-6.3-astra' : 'gpt-6.2-sol'
const accountId = 'output-limit-fixture'
const accessToken = 'synthetic-output-limit-token'
const toolTarget = join(root, 'workspace', 'unexpected-write.txt')
const explicitContinuation = scenario?.startsWith('end-turn-')
const appendTool = scenario === 'end-turn-tool'
const effectLog = join(root, 'workspace', 'effects.txt')
const requests: Array<{ transport: string; body: Record<string, unknown> }> = []
const unexpectedRequests: string[] = []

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
  const events = respond('http', JSON.parse(String(init.body)))
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}, { preconnect: () => { throw new Error('Network preconnect forbidden') } })

Object.assign(globalThis, { MACRO: { VERSION: 'codex-output-limit-fixture' } })
const { _setWebSocketFactoryForTest } = await import('../services/api/codex-websocket-transport.js')
_setWebSocketFactoryForTest((url, options) => {
  if (transport !== 'websocket' || url !== 'wss://chatgpt.com/backend-api/codex/responses' ||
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
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { codexNamespacedToolName } = await import('../utils/codexToolName.js')
const { buildTool } = await import('../Tool.js')
const { z } = await import('zod/v4')

enableConfigs()
await codexCredentialLifecycle.withTransaction(accountId, { operationKind: 'legacy_bootstrap' },
  permit => codexCredentialLifecycle.legacyBootstrap(permit, { validatedUntaggedLegacyCredentials: true }))
if (!saveGlobalConfig(config => ({ ...config,
  codexOAuth: { accountId, accessToken, refreshToken: 'synthetic-refresh-token', credentialGeneration: 1,
    expiresAt: Date.now() + 86_400_000 },
}))) throw new Error('Could not seed isolated Codex fixture credentials')
switchSession(getSessionId())
if (transport === 'http') _markStickyHttpFallbackForTest(_getConversationIdForRequestForTest(accountId, model), 'fixture')

const initial = getDefaultAppState()
const deniedName = codexNamespacedToolName('unapproved', 'sleep')
let state = { ...initial, toolPermissionContext: {
  ...initial.toolPermissionContext, mode: 'bypassPermissions' as const, isBypassPermissionsModeAvailable: true,
  ...(namespaceFixture && { alwaysDenyRules: { userSettings: [deniedName] } }),
} } as typeof initial
const calls: string[] = []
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
const tools = namespaceFixture ? namespaceTestTools
  : appendTool ? [(await import('../tools/BashTool/BashTool.js')).BashTool]
  : [FileWriteTool]
const session = createQueryEngineAppSession({
  cwd: process.cwd(), commands: [], agents: [], mcpClients: [], tools,
  getAppState: () => state, setAppState: update => { state = update(state) },
  readFileCache: createFileStateCacheWithSizeLimit(10), userSpecifiedModel: model,
  customSystemPrompt: 'Answer the isolated fixture request.',
  thinkingConfig: effortFixture ? { type: 'adaptive' } : { type: 'disabled' },
  ...(namespaceFixture ? {} : { recordTranscript: async () => null }),
})
try {
  if (scenario === 'initial-persistent-effort') state = { ...state, effortValue: 'persistent' }
  const frames = await Array.fromAsync(session.submitMessage('Write a short prose answer.'))
  if (scenario === 'reasoning-effort') {
    for (const [index, effortValue] of (['persistent', 'persistent', 'high'] as const).entries()) {
      state = { ...state, effortValue }
      frames.push(...await Array.fromAsync(session.submitMessage(`Follow-up ${index + 1}.`)))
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
    requests, result: frames.at(-1), wroteFile: await Bun.file(toolTarget).exists(), calls, recordedCalls,
    ...(explicitContinuation && {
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
