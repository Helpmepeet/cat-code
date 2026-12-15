import type { UUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

const root = process.env.HOME
if (!root || process.cwd() !== join(root, 'workspace') ||
    process.env.CLAUDE_CONFIG_DIR !== join(root, 'config')) {
  throw new Error('Isolated precomputed compaction fixture required')
}
const phase = process.argv[2]
const cutoff = phase === 'cutoff-ws' || phase === 'cutoff-http'
const manual = phase === 'manual' || cutoff
let summaryAttempts = 0
const script = phase === 'script'
const persistent = phase === 'persistent'
const model = persistent ? 'gpt-6.3-astra' : 'gpt-6.2-sol'
const accountId = 'precomputed-compaction-fixture'
const accessToken = 'synthetic-precomputed-compaction-token'
const archive = join(root, 'archive')
const transcriptPointer = join(root, 'transcript-path')
const samplePath = join(process.cwd(), 'sample.txt')
const summaryPrompt = 'CRITICAL: Respond with TEXT ONLY.'
const summaryText = 'The operator initially considered a compatibility implementation.'
const replacementSummary = 'The foreground replacement summarizes the compatibility review.'
const toolCallId = 'late-read-call'
const summaryStarted = Promise.withResolvers<void>()
const secondSummaryStarted = Promise.withResolvers<void>()
const releaseSummary = Promise.withResolvers<void>()
const sdkStatuses: Array<string | null> = []
const boundaries: string[] = []
const unexpectedRequests: string[] = []

type Output = string | { name: string; input: Record<string, unknown> }
type RequestBody = {
  model: string
  tools: Array<{ name: string }>
  instructions?: string
  reasoning?: { effort?: string }
  input: Array<{ type?: string; role?: string; call_id?: string; content?: unknown }>
  prompt_cache_key?: string
  previous_response_id?: string
}
export type FixtureRequest = {
  body: RequestBody
  conversationId: string | null
  sessionId: string | null
  cachedTokens: number
  outputTokens: number
  stage: string
}
const requests: FixtureRequest[] = []
let threshold = 0
let stage = 'bootstrap'
let summaryPending = false
let summarySignal: AbortSignal | null | undefined
let sdkUsage: unknown

function response(index: number, output: Output, inputTokens: number, cachedTokens: number, outputTokens: number, truncated = false) {
  const events: Array<Record<string, unknown>> = []
  if (typeof output === 'string') {
    const item = {
      type: 'message', id: `message-${phase}-${index}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: output, annotations: [] }],
    }
    events.push(
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: output },
      { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text: output },
      { type: 'response.output_item.done', output_index: 0, item },
    )
  } else {
    const call = { type: 'function_call', id: 'read-item', call_id: toolCallId, name: output.name }
    const args = JSON.stringify(output.input)
    events.push(
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: call.id, delta: args },
      { type: 'response.function_call_arguments.done', item_id: call.id, arguments: args },
      { type: 'response.output_item.done', output_index: 0, item: { ...call, arguments: args, status: 'completed' } },
    )
  }
  events.push({ type: truncated ? 'response.incomplete' : 'response.completed', response: {
    ...(truncated ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    id: `response-${phase}-${index}`,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, input_tokens_details: { cached_tokens: cachedTokens } },
  } })
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  const headers = new Headers(init?.headers)
  if (url !== 'https://chatgpt.com/backend-api/codex/responses' || init?.method !== 'POST' ||
      headers.get('Authorization') !== `Bearer ${accessToken}` || headers.get('chatgpt-account-id') !== accountId) {
    unexpectedRequests.push(url)
    throw new Error('Unexpected HTTP request from fixture')
  }
  const body = JSON.parse(String(init.body)) as RequestBody
  const wire = JSON.stringify(body.input)
  const index = requests.length
  const isSummary = wire.includes(summaryPrompt)
  const overflow = phase === 'overflow' && stage === 'adopt' && !isSummary && !wire.includes(summaryText)
  const foregroundSummary = isSummary && (phase === 'rate-limited' || phase === 'tool') && stage === 'adopt'
  const rateLimited = isSummary && phase === 'rate-limited' && !foregroundSummary
  const outputTokens = rateLimited || overflow ? 0 : isSummary ? 23 : 5
  const cachedTokens = rateLimited || overflow ? 0 : isSummary ? 53 : 17
  const requestStage = overflow ? 'rejected' : foregroundSummary ? 'foreground-summary'
    : isSummary ? (stage === 'arm2' ? 'summary2' : 'summary') : stage
  requests.push({ body, stage: requestStage, outputTokens, cachedTokens,
    conversationId: headers.get('conversation-id'), sessionId: headers.get('session_id') })
  if (index >= 12) throw new Error('Unexpected extra fixture request')
  if (overflow) {
    return Response.json({ error: { code: 'context_length_exceeded', type: 'invalid_request_error',
      message: 'Your input exceeds the context window of this model. context_length_exceeded' } }, { status: 400 })
  }

  if (isSummary) {
    if (cutoff) {
      summaryAttempts++
      if (summaryAttempts > 4) throw new Error('Exceeded recovery budget')
      return summaryAttempts < 4
        ? response(index, phase === 'cutoff-ws' ? '' : '<summary>Abandoned draft', 325, cachedTokens, outputTokens, true)
        : response(index, '<summary>Final shorter summary.</summary>', 325, cachedTokens, outputTokens)
    }
    if (phase === 'resume' || requests.some((request, i) => i < index && request.stage === requestStage)) {
      throw new Error('Unexpected additional summary')
    }
    if (foregroundSummary) {
      return response(index, `<summary>${replacementSummary}</summary>`, 325, cachedTokens, outputTokens)
    }
    if (requestStage === 'summary2') {
      secondSummaryStarted.resolve()
      return response(index, '<summary>Second window. The review remains read-only.</summary>', 325, cachedTokens, outputTokens)
    }
    if (rateLimited) {
      summaryStarted.resolve()
      return Response.json({ error: { type: 'rate_limit_exceeded', message: 'Synthetic preparation rate limit' } }, { status: 429 })
    }
    summaryPending = true
    summarySignal = init?.signal
    summaryStarted.resolve()
    await releaseSummary.promise
    summaryPending = false
    if (phase === 'tool') {
      return response(index, { name: 'Read', input: { file_path: join(process.cwd(), 'forbidden-background-read.txt') } },
        325, cachedTokens, outputTokens)
    }
    return response(index, `<summary>${summaryText}</summary>`, 325, cachedTokens, outputTokens)
  }
  if (stage === 'correction' && !body.input.some(item => item.type === 'function_call_output' && item.call_id === toolCallId)) {
    if (script) {
      return response(index, { name: 'REPL', input: { code: 'output("LATE_RESULT_C53")', description: 'Return a constant' } },
        Math.floor(threshold * 0.94), cachedTokens, outputTokens)
    }
    return response(index, { name: 'Read', input: { file_path: samplePath } }, Math.floor(threshold * 0.94), cachedTokens, outputTokens)
  }
  const inputTokens = stage === 'arm' || stage === 'arm2' || (stage === 'after-stop' && phase === 'opt-out') ||
    (stage === 'correction' && phase !== 'rate-limited') ? Math.floor(threshold * 0.94)
    : stage === 'cross2' || (stage === 'cross' && phase !== 'overflow') ? threshold + 100 : 400
  return response(index, `Finished ${stage}.`, inputTokens, cachedTokens, outputTokens)
}, { preconnect: () => { throw new Error('Network preconnect forbidden') } })

Object.assign(globalThis, { MACRO: { VERSION: 'precomputed-compaction-fixture' } })
const { _setWebSocketFactoryForTest } = await import('../services/api/codex-websocket-transport.js')
const simulatedProvider = globalThis.fetch
if (phase === 'cutoff-ws') {
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    unexpectedRequests.push(String(input))
    throw new Error('No HTTP requests allowed in the WebSocket-only fixture')
  }, { preconnect: () => { throw new Error('Network preconnect forbidden') } })
}
class FixtureSocket {
  readyState = 1
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  constructor(private readonly headers: HeadersInit) {}
  on(type: string, listener: (...args: unknown[]) => void) {
    const listeners = this.listeners.get(type) ?? new Set()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }
  off(type: string, listener: (...args: unknown[]) => void) { this.listeners.get(type)?.delete(listener) }
  close() { this.readyState = 3 }
  emit(type: string, ...args: unknown[]) {
    for (const handler of this.listeners.get(type) ?? []) handler(...args)
  }
  send(body: string) {
    void simulatedProvider('https://chatgpt.com/backend-api/codex/responses', {
      method: 'POST', headers: this.headers, body,
    }).then(result => result.text()).then(events => {
      for (const line of events.split('\n')) {
        if (line.startsWith('data: ')) this.emit('message', line.slice(6))
      }
    }, error => this.emit('error', error))
  }
}
_setWebSocketFactoryForTest((url, { headers }) => {
  if (phase === 'cutoff-ws' && url === 'wss://chatgpt.com/backend-api/codex/responses') {
    const socket = new FixtureSocket(headers)
    queueMicrotask(() => socket.emit('open'))
    return socket as never
  }
  if (phase === 'cutoff-http' && summaryAttempts >= 3) unexpectedRequests.push('Retried unavailable socket')
  if ((manual || ((phase === 'rate-limited' || phase === 'tool') && stage === 'adopt')) && url === 'wss://chatgpt.com/backend-api/codex/responses' &&
      new Headers(headers).get('Authorization') === `Bearer ${accessToken}`) {
    throw new Error('Foreground fallback WebSocket unavailable in the HTTP fixture')
  }
  unexpectedRequests.push(url)
  throw new Error('WebSocket must not be used by this fixture')
})
const { _getConversationIdForRequestForTest, _markStickyHttpFallbackForTest, setCodexPromptCacheKey } =
  await import('../services/api/codex-fetch-adapter.js')
const { getSessionId, switchSession } = await import('../bootstrap/state.js')
const { getModelUsage } = await import('../cost-tracker.js')
const { default: compactCommand } = await import('../commands/compact/index.js')
const { getAutoCompactThreshold } = await import('../services/compact/autoCompact.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createStore } = await import('../state/store.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { DIRECT_SCRIPT_TOOL_GUIDANCE, DIRECT_GPT_BATCHING } = await import('../constants/promptStyles/scriptToolGuidance.js')
const { asSessionId } = await import('../types/ids.js')
const { enableConfigs, saveGlobalConfig } = await import('../utils/config.js')
const { loadConversationForResume } = await import('../utils/conversationRecovery.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { flushSessionStorage } = await import('../utils/sessionStorage.js')
const { releaseActiveTranscriptLease } = await import('../utils/transcriptLease.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')

enableConfigs()
threshold = getAutoCompactThreshold(model)
if (threshold < 100_000) throw new Error(`Expected room below the automatic threshold (${threshold})`)
if (phase !== 'resume') {
  const { codexCredentialLifecycle } = await import('../services/api/codexCredentialLifecycle.js')
  await codexCredentialLifecycle.withTransaction(accountId, { operationKind: 'legacy_bootstrap' },
    permit => codexCredentialLifecycle.legacyBootstrap(permit, { validatedUntaggedLegacyCredentials: true }))
  if (!saveGlobalConfig(config => ({ ...config, autoCompactEnabled: true, codexOAuth: {
    accountId, accessToken, refreshToken: 'synthetic-precomputed-refresh', credentialGeneration: 1,
    expiresAt: Date.now() + 86_400_000,
  } }))) throw new Error('Could not seed isolated Codex fixture credentials')
  await writeFile(samplePath, 'Late read evidence from the workspace.\n')
}

const transcript = phase === 'resume' ? await Bun.file(transcriptPointer).text() : undefined
const restored = transcript
  ? await loadConversationForResume(basename(transcript, '.jsonl') as UUID, transcript, { interruptedTurn: 'defer', mutable: false })
  : undefined
if (phase === 'resume' && !restored?.sessionId) throw new Error('Fixture transcript failed to resume')
const sessionId = restored?.sessionId ? asSessionId(restored.sessionId) : getSessionId()
switchSession(sessionId, archive)
setCodexPromptCacheKey(sessionId)
if (phase !== 'cutoff-ws') _markStickyHttpFallbackForTest(_getConversationIdForRequestForTest(accountId, model), 'fixture')

let state = getDefaultAppState()
if (persistent) state = { ...state, persistentMode: true, effortValue: 'low' }
if (script) state = { ...state, effortValue: 'high', codeModePreference: { enabled: true, sessionId, saveFailed: false } }
state = { ...state, toolPermissionContext: {
  ...state.toolPermissionContext, mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true,
} }
const store = createStore(state)
const session = createQueryEngineAppSession({
  cwd: process.cwd(), commands: [compactCommand], mcpClients: [], agents: [],
  tools: script ? [REPLTool, FileReadTool, BashTool] : [FileReadTool],
  initialMessages: restored?.messages,
  getAppState: store.getState, setAppState: store.setState, subscribeAppState: store.subscribe,
  readFileCache: createFileStateCacheWithSizeLimit(10), userSpecifiedModel: model,
  customSystemPrompt: script
    ? `# Using Your Tools\n - ${DIRECT_SCRIPT_TOOL_GUIDANCE}\n - ${DIRECT_GPT_BATCHING}\n`
    : 'Support the operator on this isolated fixture.',
  thinkingConfig: script || persistent ? { type: 'adaptive' } : { type: 'disabled' },
  setSDKStatus: status => sdkStatuses.push(status),
})

async function submit(nextStage: string, text: string) {
  stage = nextStage
  const frames = await Array.fromAsync(session.submitMessage(text, { composer: true }))
  const result = frames.at(-1)
  if (unexpectedRequests.length || result?.type !== 'result' || result.subtype !== 'success' ||
      (nextStage !== 'manual' && result.result !== `Finished ${stage}.`)) {
    throw new Error(JSON.stringify({ stage, result, unexpectedRequests, requests: requests.map(request => request.stage) }))
  }
  sdkUsage = result.usage
  for (const frame of frames) {
    if (frame.type === 'system' && frame.subtype === 'compact_boundary') boundaries.push(stage)
  }
}

let duringPreparation: { pending: boolean; sdkStatuses: typeof sdkStatuses; boundaries: typeof boundaries } | undefined
try {
  if (phase === 'resume') {
    await submit('resume', 'Continue the review after reopening.')
  } else if (manual) {
    await submit('old', 'Begin the compatibility implementation. Old implementation details PINE_42.')
    await submit('scope', 'Finish the review with BLUE-42.')
    releaseSummary.resolve()
    await submit('manual', '/compact')
    await submit('amend', 'Correction. End the report with GREEN-91 instead.')
    await writeFile(transcriptPointer, join(archive, `${sessionId}.jsonl`))
  } else if (['interrupt', 'switch-model', 'opt-out', 'shutdown'].includes(phase!)) {
    await submit('old', 'Old implementation details PINE_42.')
    await submit('arm', 'Check the scope.')
    await summaryStarted.promise
    let cleanup: Promise<unknown> | undefined
    if (phase === 'switch-model') {
      const { createRealRunControlExecutor } = await import('../../app/sidecar/runControlsDomain.js')
      createRealRunControlExecutor(store).setModel('gpt-6.3-astra')
    } else if (phase === 'opt-out') {
      await writeFile(join(root, 'config', 'settings.json'), '{"precomputeCompactionEnabled":false}')
    } else if (phase === 'shutdown') {
      const { runCleanupFunctionsSettled } = await import('../utils/cleanupRegistry.js')
      cleanup = runCleanupFunctionsSettled()
    } else session.interrupt?.()
    const until = Date.now() + 3500
    while (!summarySignal?.aborted && Date.now() < until) await Bun.sleep(10)
    if (!summarySignal?.aborted) throw new Error('Preparation transport was not cancelled')
    releaseSummary.resolve()
    if (phase === 'shutdown') await cleanup
    else if (phase !== 'switch-model') await submit('after-stop', 'Review only. Stop implementation.')
  } else {
    await submit('old', 'Begin the compatibility implementation. Old implementation details PINE_42.')
    await submit('arm', 'Identify the subsystem that needs to be checked.')
    if (phase !== 'disabled') {
      // Keep the candidate blocked while both the real Read and later foreground work finish.
      const started = await Promise.race([summaryStarted.promise.then(() => true), Bun.sleep(3000).then(() => false)])
      if (!started) throw new Error('No background summary started after the arming turn completed')
    }
    await submit('correction', 'Correction from the operator. Review only. Do not edit files. Read sample.txt.')
    await submit('cross', 'Keep the review scoped to the compatibility check.')
    if (phase !== 'disabled') {
      duringPreparation = { pending: summaryPending, sdkStatuses: [...sdkStatuses], boundaries: [...boundaries] }
      releaseSummary.resolve()
      if (phase === 'discarded') {
        // Wait for the request to settle, then exit without crossing the boundary.
        const until = Date.now() + 3000
        while ((getModelUsage()[model]?.outputTokens ?? 0) < 48 && Date.now() < until) await Bun.sleep(10)
      } else {
        await submit('adopt', 'Report the findings without making changes.')
      }
      if (phase === 'twice') {
        await submit('arm2', 'In the second window, check the review scope again.')
        const started = await Promise.race([secondSummaryStarted.promise.then(() => true), Bun.sleep(3000).then(() => false)])
        if (!started) throw new Error('No background summary started in the second window')
        await submit('cross2', 'Another correction. Do not run any commands.')
        await submit('adopt2', 'Report the second review.')
      }
      if (phase === 'run') {
        await submit('follow-on', 'Confirm the current review scope before reopening.')
        await writeFile(transcriptPointer, join(archive, `${sessionId}.jsonl`))
      }
    }
  }
  await flushSessionStorage()
  await writeFile(join(root, `${phase}.json`), JSON.stringify({
    requests, sdkStatuses, sdkUsage, boundaries, duringPreparation, modelUsage: getModelUsage(), sessionId,
  }))
} finally {
  releaseSummary.resolve()
  session.dispose?.()
  await releaseActiveTranscriptLease()
}
process.exit(0)
