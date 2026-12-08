import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = process.env.HOME
if (!root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config')) {
  throw new Error('Isolated Codex auto-compaction fixture required')
}

const model = 'gpt-6.2-sol'
const accountId = 'auto-compact-instructions-fixture'
const accessToken = 'synthetic-auto-compact-token'
const rulesPath = join(process.cwd(), 'CLAUDE.md')
const samplePath = join(process.cwd(), 'sample.txt')
const requests: Array<Record<string, unknown>> = []
const unexpectedRequests: string[] = []

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  if (url !== 'https://chatgpt.com/backend-api/codex/responses' ||
      init?.method !== 'POST' || new Headers(init.headers).get('Authorization') !== `Bearer ${accessToken}`) {
    unexpectedRequests.push(url)
    throw new Error('Unexpected HTTP request from fixture')
  }

  const body = JSON.parse(String(init.body))
  const index = requests.length
  requests.push(body)
  if (index > 2) throw new Error('Unexpected extra HTTP request')

  const id = `auto-compact-response-${index}`
  const usage = { input_tokens: index === 0 ? 78_000 : 150, output_tokens: 5 }
  const events: Array<Record<string, unknown>> = []
  if (index === 0) {
    // Edit during the first provider round while the turn still holds the old prefix.
    await writeFile(rulesPath, 'RULE_VERSION_AFTER_COMPACT_D42\n')
    const call = { type: 'function_call', id: 'read-item', call_id: 'read-call', name: 'Read' }
    const args = JSON.stringify({ file_path: samplePath })
    events.push(
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: call.id, delta: args },
      { type: 'response.function_call_arguments.done', item_id: call.id, arguments: args },
      { type: 'response.output_item.done', output_index: 0, item: { ...call, arguments: args, status: 'completed' } },
    )
  } else {
    const text = JSON.stringify(body.input).includes('CRITICAL: Respond with TEXT ONLY.')
      ? '<summary>Isolated model-generated auto-compaction summary.</summary>'
      : 'Read finished in the original turn.'
    const item = {
      type: 'message', id: `auto-compact-message-${index}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    }
    events.push(
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
      { type: 'response.output_item.done', output_index: 0, item },
    )
  }
  events.push({ type: 'response.completed', response: { id, usage } })
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}, { preconnect: () => { throw new Error('Network preconnect forbidden') } })

Object.assign(globalThis, { MACRO: { VERSION: 'codex-auto-compact-instructions-fixture' } })
const { _setWebSocketFactoryForTest } = await import('../services/api/codex-websocket-transport.js')
_setWebSocketFactoryForTest((url, { headers }) => {
  if (url !== 'wss://chatgpt.com/backend-api/codex/responses' ||
      new Headers(headers).get('Authorization') !== `Bearer ${accessToken}`) {
    unexpectedRequests.push(url)
  }
  // The summary fork has its own conversation ID. Refuse its socket before
  // any request is sent so the real HTTP fallback carries the summary too.
  throw new Error('WebSocket unavailable in the HTTP fixture')
})
const { _getConversationIdForRequestForTest, _markStickyHttpFallbackForTest } = await import('../services/api/codex-fetch-adapter.js')
const { codexCredentialLifecycle } = await import('../services/api/codexCredentialLifecycle.js')
const { getSessionId, switchSession } = await import('../bootstrap/state.js')
const { enableConfigs, saveGlobalConfig } = await import('../utils/config.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')

enableConfigs()
await codexCredentialLifecycle.withTransaction(accountId, { operationKind: 'legacy_bootstrap' },
  permit => codexCredentialLifecycle.legacyBootstrap(permit, { validatedUntaggedLegacyCredentials: true }))
if (!saveGlobalConfig(config => ({ ...config,
  codexOAuth: { accountId, accessToken, refreshToken: 'synthetic-refresh-token', credentialGeneration: 1,
    expiresAt: Date.now() + 86_400_000 },
}))) throw new Error('Could not seed isolated Codex fixture credentials')
switchSession(getSessionId())
_markStickyHttpFallbackForTest(_getConversationIdForRequestForTest(accountId, model), 'fixture')

await writeFile(rulesPath, 'RULE_VERSION_BEFORE_COMPACT_C31\n')
await writeFile(samplePath, 'Plain non-instruction sample.\n')
const initial = getDefaultAppState()
let state = { ...initial, toolPermissionContext: {
  ...initial.toolPermissionContext, mode: 'bypassPermissions' as const, isBypassPermissionsModeAvailable: true,
} } as typeof initial
const session = createQueryEngineAppSession({
  cwd: process.cwd(), commands: [], agents: [], mcpClients: [], tools: [FileReadTool],
  getAppState: () => state, setAppState: update => { state = update(state) },
  readFileCache: createFileStateCacheWithSizeLimit(10), userSpecifiedModel: model,
  customSystemPrompt: 'Answer the isolated fixture request.', thinkingConfig: { type: 'disabled' },
  recordTranscript: async () => null,
})
try {
  const frames = await Array.fromAsync(session.submitMessage('Read sample.txt and reply.'))
  if (unexpectedRequests.length) throw new Error(JSON.stringify(unexpectedRequests))
  await writeFile(join(root, 'evidence.json'), JSON.stringify({ requests, result: frames.at(-1) }))
} finally {
  session.dispose?.()
}
process.exit(0)
