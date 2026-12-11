import { readFile } from 'node:fs/promises'
import { currentCodexRelease } from '../utils/model/configs.js'
import { join } from 'node:path'
import { isENOENT } from '../utils/errors.js'

const root = process.env.NESTED_WRITE_FIXTURE_ROOT
const mode = process.env.NESTED_WRITE_FIXTURE_MODE
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config') ||
    (mode !== 'write-first' && mode !== 'read-first' && mode !== 'script')) {
  throw new Error('Isolated nested Write fixture required')
}
Object.assign(globalThis, { MACRO: { VERSION: 'nested-write-test' } })

const model = currentCodexRelease('astra').id
const accessToken = 'fixture-access-token'
const target = join(process.cwd(), 'nested', 'new.txt')
const observations: { hasRule: boolean; contentOnDisk: string | null; tools: string[] }[] = []
const unexpectedFetches: string[] = []

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  if (url !== 'https://chatgpt.com/backend-api/codex/responses' || init?.method !== 'POST' ||
      new Headers(init.headers).get('Authorization') !== `Bearer ${accessToken}`) {
    unexpectedFetches.push(url)
    throw new Error(`Unexpected fetch: ${url}`)
  }
  const round = observations.length
  if (round > 2) throw new Error('Unexpected extra Codex request')
  const body = JSON.parse(String(init.body))
  const hasRule = JSON.stringify(body.input).includes('NESTED_WRITE_CONTENT_RULE')
  const contentOnDisk = await readFile(target, 'utf8').catch(error => {
    if (isENOENT(error)) return null
    throw error
  })
  const write = { file_path: target, content: hasRule ? 'USE_BLUE\n' : 'USE_RED\n' }
  const calls: { name: string; input: Record<string, unknown> }[] = contentOnDisk !== null ? [] : mode === 'read-first' && round === 0
    ? [{ name: 'Read', input: { file_path: join(process.cwd(), 'nested', 'sample.txt') } }]
    : mode === 'script'
      ? [{ name: 'REPL', input: {
          description: 'Write the isolated marker',
          code: `output(await tools.call({name:"Write",input:${JSON.stringify(write)}}));`,
        } }]
      : [{ name: 'Write', input: write }]
  // A sibling call authored before the rule arrives must also stay off disk.
  if (mode === 'write-first' && round === 0) calls.push({ name: 'Write', input: write })
  observations.push({ hasRule, contentOnDisk, tools: calls.map(call => call.name) })

  const events: string[] = []
  function emit(type: string, fields: object) {
    events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  }
  for (const [index, call] of calls.entries()) {
    const id = `${round}_${index}`
    const item = { id: `item_${id}`, type: 'function_call', call_id: `call_${id}`, name: call.name }
    const args = JSON.stringify(call.input)
    emit('response.output_item.added', { output_index: index, item: { ...item, arguments: '' } })
    emit('response.function_call_arguments.delta', { item_id: item.id, delta: args })
    emit('response.function_call_arguments.done', { item_id: item.id, arguments: args })
    emit('response.output_item.done', { output_index: index, item: { ...item, arguments: args } })
  }
  if (!calls.length) emit('response.output_text.delta', { delta: 'Fixture finished.' })
  emit('response.completed', { response: { usage: { input_tokens: 1, output_tokens: 1 } } })
  return new Response(events.join(''), { headers: { 'Content-Type': 'text/event-stream' } })
}, { preconnect() { throw new Error('Network preconnect forbidden') } })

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
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')

enableConfigs()
if (!saveGlobalConfig(config => ({ ...config, codexOAuth: {
  accessToken, refreshToken: 'fixture-refresh-token', accountId: 'fixture-account', credentialGeneration: 0,
  expiresAt: Date.now() + 86_400_000,
} }))) throw new Error('Could not seed the isolated Codex credential')
switchSession(asSessionId(crypto.randomUUID()), null, { fresh: mode === 'script' })
_markStickyHttpFallbackForTest(_getConversationIdForRequestForTest('fixture-account', model), 'fixture')
let state = getDefaultAppState()
state.toolPermissionContext = { ...state.toolPermissionContext, mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true }
const session = createQueryEngineAppSession({
  cwd: process.cwd(), commands: [], agents: [], mcpClients: [],
  tools: [REPLTool, FileReadTool, FileWriteTool],
  getAppState: () => state, setAppState: update => { state = update(state) },
  readFileCache: createFileStateCacheWithSizeLimit(20),
  customSystemPrompt: 'Run the isolated Write fixture.', userSpecifiedModel: model,
  recordTranscript: async () => null,
})
const frames = []
try {
  for await (const frame of session.submitMessage('Create the test file.')) frames.push(frame)
  if (unexpectedFetches.length || !frames.some(frame => frame.type === 'result' && frame.subtype === 'success')) {
    throw new Error(JSON.stringify({ unexpectedFetches, frames: frames.slice(-3) }))
  }
  console.log(JSON.stringify(observations))
} finally {
  session.dispose?.()
}
process.exit(0)
