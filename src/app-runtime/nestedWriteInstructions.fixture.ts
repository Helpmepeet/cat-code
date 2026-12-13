import { readFile } from 'node:fs/promises'
import { currentCodexRelease } from '../utils/model/configs.js'
import { join } from 'node:path'
import { isENOENT } from '../utils/errors.js'

const root = process.env.NESTED_WRITE_FIXTURE_ROOT
const mode = process.env.NESTED_WRITE_FIXTURE_MODE
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config') ||
    (mode !== 'write-first' && mode !== 'read-first' && mode !== 'script' && mode !== 'script-read-first')) {
  throw new Error('Isolated nested Write fixture required')
}
Object.assign(globalThis, { MACRO: { VERSION: 'nested-write-test' } })

const model = currentCodexRelease('astra').id
const accessToken = 'fixture-access-token'
const target = join(process.cwd(), 'nested', 'new.txt')
const sample = join(process.cwd(), 'nested', 'sample.txt')
const scripted = mode.startsWith('script')
const observations: { rules: number; contentOnDisk: string | null; tools: string[] }[] = []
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
  const rules = JSON.stringify(body.input).split('NESTED_WRITE_CONTENT_RULE').length - 1
  const contentOnDisk = await readFile(target, 'utf8').catch(error => {
    if (isENOENT(error)) return null
    throw error
  })
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const script = (description: string, code: string) => calls.push({ name: 'REPL', input: { description, code } })
  if (round === 0 && mode.endsWith('read-first')) {
    if (scripted) script('Inspect the nested directory', `await file(${JSON.stringify(sample)}).text()`)
    else calls.push({ name: 'Read', input: { file_path: sample } })
  } else if (round === 0) {
    const write = { file_path: target, content: 'USE_RED\n' }
    if (scripted) script('Write the isolated marker', `await tools.call({ name: "Write", input: ${JSON.stringify(write)} })`)
    else {
      calls.push({ name: 'Write', input: write })
      // Distinguish the second already-submitted call on disk.
      calls.push({ name: 'Write', input: { ...write, content: 'USE_SIBLING\n' } })
    }
  } else if (rules === 1 && contentOnDisk !== 'USE_BLUE\n') {
    const write = { file_path: target, content: 'USE_BLUE\n' }
    if (scripted) {
      const path = JSON.stringify(target)
      const verify = contentOnDisk === null ? '' :
        `if (await file(${path}).text() !== "USE_RED\\n") throw Error("Marker changed");`
      script('Apply the discovered rule', `${verify} await write(${path}, ${JSON.stringify(write.content)})`)
    } else {
      if (contentOnDisk !== null) calls.push({ name: 'Read', input: { file_path: target } })
      calls.push({ name: 'Write', input: write })
    }
  }
  observations.push({ rules, contentOnDisk, tools: calls.map(call => call.name) })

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
switchSession(asSessionId(crypto.randomUUID()), null, { fresh: scripted })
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
  const children = frames.flatMap(frame => {
    if (frame.type !== 'user') return []
    const result = frame.tool_use_result as { kind?: string; status?: string; calls?: { name: string; status: string }[] } | undefined
    if (result?.kind !== 'code-mode') return []
    if (result.status !== 'completed') throw new Error(JSON.stringify(result))
    return [result.calls!.map(call => [call.name, call.status])]
  })
  console.log(JSON.stringify({ observations, children }))
} finally {
  session.dispose?.()
}
process.exit(0)
