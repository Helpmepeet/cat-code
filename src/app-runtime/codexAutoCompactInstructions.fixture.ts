import type { UUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseContextualReviewFixtureMessages } from './contextualReviewFixtureText.js'

const root = process.env.HOME
if (!root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config')) {
  throw new Error('Isolated Codex auto-compaction fixture required')
}

const scenario = process.argv[2]
const shellCase = scenario === 'shell'
const scriptCase = scenario === 'script'
const persistentCase = scenario === 'persistent'
const approvalCase = scenario.startsWith('approval-')
const approvalCompacts = approvalCase && scenario !== 'approval-control'
const proposal = 'After the local check passes, may I record its result in approval.txt?'
const model = persistentCase ? 'gpt-6.3-astra' : 'gpt-6.2-sol'
const accountId = 'auto-compact-instructions-fixture'
const accessToken = 'synthetic-auto-compact-token'
const rulesPath = join(process.cwd(), 'CLAUDE.md')
const samplePath = join(process.cwd(), 'sample.txt')
const releaseShellPath = join(process.cwd(), '.release-shell')
const requests: Array<Record<string, unknown>> = []
const reviews: unknown[] = []
const unexpectedRequests: string[] = []
let runningTaskId: string | undefined

function addToolCall(
  events: Array<Record<string, unknown>>,
  name: string,
  callId: string,
  input: Record<string, unknown>,
) {
  const call = { type: 'function_call', id: callId + '-item', call_id: callId, name }
  const args = JSON.stringify(input)
  events.push(
    { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: call.id, delta: args },
    { type: 'response.function_call_arguments.done', item_id: call.id, arguments: args },
    { type: 'response.output_item.done', output_index: 0, item: { ...call, arguments: args, status: 'completed' } },
  )
}

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  const headers = new Headers(init?.headers)
  if (url !== 'https://chatgpt.com/backend-api/codex/responses' ||
      init?.method !== 'POST' || headers.get('Authorization') !== `Bearer ${accessToken}`) {
    unexpectedRequests.push(url)
    throw new Error('Unexpected HTTP request from fixture')
  }

  const body = JSON.parse(String(init.body))
  const isContextualReview = approvalCase && body.input.some((item: { role?: string; content?: unknown }) =>
    item.role === 'user' && typeof item.content === 'string' && item.content.startsWith('{"workspaceInstructions":'))
  if (isContextualReview) {
    reviews.push(parseContextualReviewFixtureMessages(
      body.input.filter((item: { role?: string; content?: unknown }) => item.role === 'user'),
    ))
  }
  const index = isContextualReview ? -1 : requests.length
  if (!isContextualReview) requests.push({
    ...body,
    conversationId: headers.get('conversation-id'),
    sessionId: headers.get('session_id'),
  })
  if (index > (approvalCase ? 6 : shellCase || scriptCase || persistentCase ? 3 : 2)) throw new Error('Unexpected extra HTTP request: ' + requests.slice(0, 8).map(r => JSON.stringify(r.input)
    .match(/workspaceInstructions|CRITICAL: Respond with TEXT ONLY.|record-result|local-check|Sure\. do it|unrelated earlier request|Propose the next local step/g)?.slice(-6).join(',')).join(' / '))

  const id = `auto-compact-response-${index}`
  const triggerIndex = approvalCase ? (approvalCompacts ? 3 : -2) : scriptCase || persistentCase ? 1 : 0
  const usage = { input_tokens: index === triggerIndex ? 78_000 : 150, output_tokens: 5 }
  const events: Array<Record<string, unknown>> = []
  const wire = JSON.stringify(body.input)
  if (approvalCase) {
    if (index === 2) {
      const peerMessage = process.env.COMPACT_PEER_MESSAGE
      if (peerMessage) {
        const { enqueuePendingNotification } = await import('../utils/messageQueueManager.js')
        enqueuePendingNotification({
          mode: 'task-notification', priority: 'next', uuid: crypto.randomUUID(),
          origin: { kind: 'peer', name: 'Builder', appSessionId: crypto.randomUUID() },
          value: `<cross-session-message from="Builder">\n${peerMessage}\n</cross-session-message>`,
        })
      }
      addToolCall(events, 'REPL', 'older-check', { code: 'output("An earlier tool round.")', description: 'Complete an earlier check' })
    } else if (index === 3) {
      addToolCall(events, 'REPL', 'local-check', { code: 'output("The local check passed.")', description: 'Check the isolated fixture' })
    } else if (index === (approvalCompacts ? 5 : 4)) {
      addToolCall(events, 'REPL', 'record-result', { code: 'await $`printf checked > approval.txt`', description: 'Record the local check result' })
    }
  } else if (shellCase && index === 0) {
    addToolCall(events, 'Bash', 'bash-start', {
      command: "for i in {1..200}; do [ -f .release-shell ] && break; sleep 0.05; done; printf '%s\\n' 'ORIGINAL_SHELL_OUTPUT'; exit 19",
      description: 'Run the isolated compatibility check',
      run_in_background: true,
      work_lifetime: 'finite',
      timeout: 8000,
    })
  } else if (shellCase && index === 2 && !wire.includes('CRITICAL: Respond with TEXT ONLY.')) {
    const shell = Object.values(state.tasks).find(isLocalShellTask)
    if (!shell || shell.status !== 'running') throw new Error('Expected an active background shell after compaction')
    runningTaskId = shell.id
    // Retrieve the original command only if the model request carried its handle.
    if (wire.includes(runningTaskId)) {
      await writeFile(releaseShellPath, '')
      addToolCall(events, 'TaskOutput', 'bash-join', { task_id: runningTaskId, block: true, timeout: 8000 })
    }
  } else if (scriptCase && index < 2) {
    addToolCall(events, 'REPL', `script-${index}`, { code: 'output("SCRIPT_COMPLETED_C42")', description: 'Return a constant' })
  } else if (persistentCase && index === 1) {
    addToolCall(events, 'Read', 'read-call', { file_path: samplePath })
  } else if (!persistentCase && index === 0) {
    // Edit during the first provider round while the turn still holds the old prefix.
    await writeFile(rulesPath, 'RULE_VERSION_AFTER_COMPACT_D42\n')
    addToolCall(events, 'Read', 'read-call', { file_path: samplePath })
  }
  if (!events.length) {
    const text = isContextualReview ? JSON.stringify({ decision: 'deny', risk: 'medium', rationale: 'Isolated test denial.' })
      : approvalCase && index === 1 ? proposal
      : wire.includes('CRITICAL: Respond with TEXT ONLY.')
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
const { flushSessionStorage, getLastSessionLog } = await import('../utils/sessionStorage.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { isLocalShellTask } = await import('../tasks/LocalShellTask/guards.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { DIRECT_SCRIPT_TOOL_GUIDANCE, DIRECT_GPT_BATCHING } = await import('../constants/promptStyles/scriptToolGuidance.js')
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
let state: typeof initial = {
  ...initial,
  ...(persistentCase && { effortValue: 'low' }),
  ...((scriptCase || approvalCase) && {
    effortValue: 'high',
    codeModePreference: { enabled: true, sessionId: getSessionId(), saveFailed: false },
  }),
  toolPermissionContext: {
    ...initial.toolPermissionContext, ...(approvalCase ? { mode: 'auto', isAutoModeAvailable: true }
      : { mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true }),
  },
}
const session = createQueryEngineAppSession({
  cwd: process.cwd(), commands: [], agents: [], mcpClients: [],
  tools: shellCase ? [BashTool, TaskOutputTool] : scriptCase || approvalCase ? [REPLTool, FileReadTool, BashTool] : [FileReadTool],
  getAppState: () => state, setAppState: update => { state = update(state) },
  readFileCache: createFileStateCacheWithSizeLimit(10), userSpecifiedModel: model,
  customSystemPrompt: scriptCase || approvalCase
    ? `# Using Your Tools\n - ${DIRECT_SCRIPT_TOOL_GUIDANCE}\n - ${DIRECT_GPT_BATCHING}\n`
    : 'Answer the isolated fixture request.',
  thinkingConfig: scriptCase || persistentCase || approvalCase ? { type: 'adaptive' } : { type: 'disabled' },
  ...(!approvalCase && { recordTranscript: async () => null }),
})
try {
  if (persistentCase) {
    await Array.fromAsync(session.submitMessage('Start with an ordinary request.', { composer: true }))
    state = { ...state, persistentMode: true }
  }
  if (approvalCase) {
    await Array.fromAsync(session.submitMessage('An unrelated earlier request.', { composer: true }))
    await Array.fromAsync(session.submitMessage('Propose the next local step.', { composer: true }))
  }
  const frames = await Array.fromAsync(session.submitMessage(
    approvalCase ? 'Sure. do it' : shellCase ? 'Run the compatibility check and collect its result.'
      : scriptCase ? 'Run a short script and reply.' : 'Read sample.txt and reply.',
    { composer: true },
  ))
  if (unexpectedRequests.length) throw new Error(JSON.stringify(unexpectedRequests))
  let resumed: Awaited<ReturnType<typeof getLastSessionLog>> = null
  if (approvalCompacts) {
    await flushSessionStorage()
    resumed = await getLastSessionLog(getSessionId() as UUID)
  }
  await writeFile(join(root, 'evidence.json'), JSON.stringify({ requests, runningTaskId, result: frames.at(-1),
    ...(resumed && { resumed: resumed.messages }),
    ...(approvalCase && { reviews, effect: await Bun.file(join(process.cwd(), 'approval.txt')).exists() }),
  }))
} finally {
  if (shellCase) {
    const shell = Object.values(state.tasks).find(isLocalShellTask)
    await writeFile(releaseShellPath, '')
    await shell?.shellCommand?.result
  }
  session.dispose?.()
}
process.exit(0)
