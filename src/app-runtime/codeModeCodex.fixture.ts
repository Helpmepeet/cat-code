import { readFile, writeFile } from 'node:fs/promises'
import { currentCodexRelease } from '../utils/model/configs.js'
import { join } from 'node:path'
import type { Message } from '../types/message.js'

const root = process.env.CODE_MODE_CODEX_ROOT
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config')) {
  throw new Error('Isolated Codex fixture required')
}
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-codex-test' } })

const model = currentCodexRelease('astra').id
const accessToken = 'fixture-access-token'
const deferredName = 'mcp__fixture__lookup'
const phase = process.env.CODE_MODE_CODEX_PHASE
const requests: unknown[] = []
const unexpectedFetches: string[] = []
const target = join(process.cwd(), `${phase}.txt`)
const writeInput = { file_path: target, content: `written by ${phase}\n` }

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  if (url !== 'https://chatgpt.com/backend-api/codex/responses' || init?.method !== 'POST' ||
      new Headers(init.headers).get('Authorization') !== `Bearer ${accessToken}`) {
    unexpectedFetches.push(url)
    throw new Error(`Unexpected fetch: ${url}`)
  }
  const index = requests.length
  const body = JSON.parse(String(init.body))
  requests.push(body)
  if (body.model !== model) throw new Error(`Unexpected model: ${body.model}`)

  const invocation = phase === 'fresh' && index === 0
    ? { name: 'ToolSearch', input: { query: `select:${deferredName}` } }
    : index === (phase === 'fresh' ? 1 : 0)
      ? phase === 'legacy' ? { name: 'Write', input: writeInput }
        : { name: 'REPL', input: {
          description: 'Write the isolated marker',
          code: `await tools.call({name:"Write",input:${JSON.stringify(writeInput)}});`,
        } }
      : undefined
  if (index > (phase === 'fresh' ? 2 : 1)) throw new Error('Unexpected extra Codex request')
  const events: string[] = []
  const emit = (type: string, fields: object) => {
    events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  }
  if (invocation) {
    const item = { id: `item_${phase}_${index}`, type: 'function_call', call_id: `call_${phase}_${index}`, name: invocation.name }
    const args = JSON.stringify(invocation.input)
    emit('response.output_item.added', { output_index: 0, item: { ...item, arguments: '' } })
    emit('response.function_call_arguments.delta', { item_id: item.id, delta: args })
    emit('response.function_call_arguments.done', { item_id: item.id, arguments: args })
    emit('response.output_item.done', { item: { ...item, arguments: args } })
  } else {
    emit('response.output_text.delta', { delta: 'Fixture finished.' })
  }
  emit('response.completed', { response: { usage: { input_tokens: 1, output_tokens: 1 } } })
  return new Response(events.join(''), { headers: { 'Content-Type': 'text/event-stream' } })
}, { preconnect: () => { throw new Error('Network preconnect forbidden') } })

const { _setWebSocketFactoryForTest } = await import('../services/api/codex-websocket-transport.js')
_setWebSocketFactoryForTest(() => {
  unexpectedFetches.push('WebSocket')
  throw new Error('Fixture uses HTTP transport only')
})
const { _getConversationIdForRequestForTest, _markStickyHttpFallbackForTest } = await import('../services/api/codex-fetch-adapter.js')
const { enableConfigs, saveGlobalConfig } = await import('../utils/config.js')
const { switchSession } = await import('../bootstrap/state.js')
const { asSessionId } = await import('../types/ids.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { ToolSearchTool } = await import('../tools/ToolSearchTool/ToolSearchTool.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')

enableConfigs()
if (phase === 'fresh' && !saveGlobalConfig(config => ({ ...config, codexOAuth: {
  accessToken, refreshToken: 'fixture-refresh-token', accountId: 'fixture-account', credentialGeneration: 0,
  expiresAt: Date.now() + 86_400_000,
} }))) throw new Error('Could not seed the isolated Codex credential')
switchSession(asSessionId(process.env.CODE_MODE_CODEX_SESSION!), null, { fresh: phase === 'fresh' })
_markStickyHttpFallbackForTest(_getConversationIdForRequestForTest('fixture-account', model), 'fixture')
const historyPath = join(root, 'history.json')
const initialMessages: Message[] = phase === 'reopened' ? JSON.parse(await readFile(historyPath, 'utf8')) : []
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: { ...state.toolPermissionContext, mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true } }
const session = createQueryEngineAppSession({
  cwd: process.cwd(), commands: [], agents: [], initialMessages,
  mcpClients: [{ name: 'connecting-codex', type: 'pending',
    config: { type: 'stdio', command: 'unused-private-command', args: [], scope: 'user' } }],
  tools: [REPLTool, FileReadTool, FileWriteTool, ToolSearchTool, {
    ...FileReadTool, name: deferredName, isMcp: true,
    call: async () => { throw new Error('Deferred control tool must not run') },
  }],
  getAppState: () => state, setAppState: update => { state = update(state) },
  readFileCache: createFileStateCacheWithSizeLimit(20),
  customSystemPrompt: 'Run the isolated Codex fixture.', userSpecifiedModel: model,
  recordTranscript: async () => null,
})
const frames = []
for await (const frame of session.submitMessage(`Run the ${phase} fixture.`)) frames.push(frame)
const result = frames.at(-1)
if (unexpectedFetches.length || result?.type !== 'result' || result.subtype !== 'success') {
  throw new Error(JSON.stringify({ unexpectedFetches, requests: requests.length, frames: frames.slice(-3) }))
}
if (phase === 'fresh') await writeFile(historyPath, JSON.stringify(session.getMessages()))
await writeFile(join(root, 'evidence.json'), JSON.stringify(requests))
session.dispose?.()
process.exit(0)
