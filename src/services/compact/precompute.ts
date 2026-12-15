import { createHash, randomUUID } from 'node:crypto'
import { statSync, unwatchFile, watchFile } from 'node:fs'
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { getSessionId, isSessionPersistenceDisabled } from '../../bootstrap/state.js'
import { getUserContextRevision } from '../../context.js'
import type { AppState } from '../../state/AppStateStore.js'
import type { Tools } from '../../Tool.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import { isPersistentClockTool } from '../../utils/clockToolNames.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import { logForDebugging } from '../../utils/debug.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { hasHookForEvent } from '../../utils/hooks.js'
import { isHumanTurn } from '../../utils/messagePredicates.js'
import { createUserMessage, getAssistantMessageText, getMessagesAfterCompactBoundary } from '../../utils/messages.js'
import { resolveRequestProvider } from '../../utils/model/providers.js'
import { recordSidechainTranscript } from '../../utils/sessionStorage.js'
import { createAgentId } from '../../utils/uuid.js'
import { subscribe as onSettingsChange } from '../../utils/settings/changeDetector.js'
import { getEnabledSettingSources } from '../../utils/settings/constants.js'
import { getInitialSettings, getSettingsFilePathForSource, parseSettingsFileUncached } from '../../utils/settings/settings.js'
import { queuedCommandOrigin } from '../../utils/taskNotification.js'
import type { SystemPrompt } from '../../utils/systemPromptType.js'
import { tokenCountFromLastAPIResponse } from '../../utils/tokens.js'
import { queryModelWithStreaming, updateUsage } from '../api/claude.js'
import { type CompactAccount, getCompactAccount } from '../api/client.js'
import { subscribeToCodexLeaseChanges } from '../api/codexAccountLeaseManager.js'
import { PROMPT_TOO_LONG_ERROR_MESSAGE, startsWithApiErrorPrefix } from '../api/errors.js'
import { buildProviderInstructionAssembly } from '../api/instructionAssembly.js'
import { EMPTY_USAGE, type NonNullableUsage } from '../api/logging.js'
import { getAutoCompactThreshold, getToolSchemaDefinitionId } from './autoCompact.js'
import { assembleCompactSummaryResponse } from './compact.js'
import { hasCompactToolUse } from './outputCutoff.js'
import { groupMessagesByApiRound } from './grouping.js'
import { getCompactPrompt } from './prompt.js'
import { getRapidRefillDecision } from './rapidRefill.js'
import { canPrefixCompact, estimateRetainedTokens, isReactiveCompactEnabled, planReactiveSplit } from './reactiveCompact.js'
import { adjustIndexToPreserveAPIInvariants } from './sessionMemoryCompact.js'

// Only the start of preparation moves. The normal automatic threshold and
// overflow checks still decide whether to change the active conversation.
const PREPARE_FRACTION = 0.9
const REQUEST_TIMEOUT_MS = 120_000
const MAX_FOREGROUND_WAIT_MS = 45_000

type Candidate = {
  controller: AbortController
  started: number
  scope: string
  prefix: string
  pivot: number
  result: Promise<AssistantMessage | undefined>
  unsubscribe: () => void
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function enabled(params: CacheSafeParams): boolean {
  const context = params.toolUseContext
  const state = context.getAppState()
  return !context.agentId && !isSessionPersistenceDisabled() && context.options.maxBudgetUsd === undefined &&
    !context.abortController.signal.aborted && isReactiveCompactEnabled() &&
    state.settings?.precomputeCompactionEnabled !== false &&
    getInitialSettings().precomputeCompactionEnabled !== false &&
    !hasHookForEvent('PreCompact', state, getSessionId())
}

// Keep only a digest of the covered input once the request completes. A UUID
// alone cannot detect a rewritten tool result or an updated instruction.
function scopeKey(params: CacheSafeParams, account: CompactAccount): string {
  const { toolUseContext: context, systemPrompt, userContext, systemContext } = params
  const { mainLoopModel: model, mainLoopProvider, tools, thinkingConfig } = context.options
  const state = context.getAppState()
  const { gitStatus: _git, cacheBreaker: _cache, ...instructions } = systemContext
  return hash([
    getSessionId(), getUserContextRevision(), model, resolveRequestProvider(model, mainLoopProvider),
    getAutoCompactThreshold(model), account, systemPrompt, userContext, instructions,
    state.toolPermissionContext.mode, state.codeModePreference?.enabled, state.effortValue,
    state.fastMode, state.persistentMode, thinkingConfig, !!params.persistentTools,
    tools.filter(tool => !isPersistentClockTool(tool.name)).map(tool => [
      tool.name, tool.isMcp || tool.mcpInfo ? getToolSchemaDefinitionId(tool) : undefined,
      tool.inputJSONSchema,
    ]),
    context.options.mcpClients?.map(client => [
      client.name, client.type, client.type === 'connected' ? client.instructions : undefined,
    ]),
  ])
}

// The desktop normally freezes settings at startup. Honor a later opt-out
// without changing that policy for unrelated options or resetting their cache.
function settingFiles(): string[] {
  return getEnabledSettingSources().flatMap(source => {
    const path = getSettingsFilePathForSource(source)
    return path ? [path] : []
  })
}

function optedOut(paths: string[]): boolean {
  return paths.some(path => {
    const stat = statSync(path, { throwIfNoEntry: false })
    return stat?.isFile() && parseSettingsFileUncached(path).settings?.precomputeCompactionEnabled === false
  })
}

function watchOptOut(paths: string[], disable: () => void): () => void {
  const changed = () => {
    try {
      if (optedOut(paths)) disable()
    } catch {
      disable()
    }
  }
  for (const path of paths) watchFile(path, { persistent: false, interval: 1000 }, changed)
  return () => { for (const path of paths) unwatchFile(path, changed) }
}

// A store publishes progress updates during streams. Compare only cheap
// control values here and leave full history validation to the handoff.
function controlsMatch(initial: AppState) {
  const { mainLoopModel, mainLoopModelForSession, fastMode, persistentMode, effortValue } = initial
  const script = initial.codeModePreference?.enabled
  const mode = initial.toolPermissionContext.mode
  const mcpTools = initial.mcp.tools
  const clients = initial.mcp.clients
  return (state: AppState) =>
    state.mainLoopModel === mainLoopModel && state.mainLoopModelForSession === mainLoopModelForSession &&
    state.effortValue === effortValue && state.fastMode === fastMode && state.persistentMode === persistentMode &&
    state.codeModePreference?.enabled === script && state.toolPermissionContext.mode === mode &&
    state.mcp.tools === mcpTools && state.mcp.clients === clients && state.settings.precomputeCompactionEnabled !== false
}

function isQueuedHumanInput(item: Message): boolean {
  if (item.type !== 'attachment') return false
  const data = item.attachment as { type?: string; commandMode?: string; isMeta?: boolean } | undefined
  if (data?.type !== 'queued_command' || data.isMeta || data.commandMode === 'task-notification') return false
  const origin = queuedCommandOrigin(data)
  return !origin || origin.kind === 'human' || origin.kind === 'question-reply'
}

function diagnostic(event: string, started: number, extra = ''): void {
  logForDebugging(`[compact-prepare] ${event} elapsed_ms=${Math.round(performance.now() - started)}${extra}`)
}

type PrepareRequest = {
  params: CacheSafeParams
  requestState?: AppState
  response: AssistantMessage[]
  requestSystemPrompt: SystemPrompt
  tools: Tools
}

// Make exactly one stateless request. Keeping the declarations helps prefix
// caching, but there is no tool executor, nested query, or UI sink.
async function generate(
  request: PrepareRequest,
  prefix: Message[],
  account: CompactAccount,
  signal: AbortSignal,
  reportUsage: (usage: NonNullableUsage) => void,
): Promise<AssistantMessage | undefined> {
  const { params, requestSystemPrompt, tools } = request
  const { toolUseContext: context, userContext, systemContext } = params
  const { mainLoopModel: model, mainLoopProvider, agentDefinitions } = context.options
  const provider = resolveRequestProvider(model, mainLoopProvider)
  const state = context.getAppState()
  const assembly = buildProviderInstructionAssembly({
    provider, systemPrompt: requestSystemPrompt, userContext, systemContext,
    messages: [...prefix, createUserMessage({ content: getCompactPrompt(undefined, provider) })],
  })
  const output: AssistantMessage[] = []
  const agentId = createAgentId('compact')
  const sessionId = getSessionId()
  const id = randomUUID()
  // Usage reporting already knows how to account for compact sidechains.
  // Never duplicate the prefix or persist an unadopted summary there.
  const record = async (message: Message) => {
    if (getSessionId() !== sessionId) return
    await recordSidechainTranscript([message], agentId).catch(() => {
      logForDebugging('[compact-prepare] could not record usage metadata')
    })
  }
  await record({ type: 'system', subtype: 'compact_preparation', uuid: id, timestamp: new Date().toISOString() })
  if (signal.aborted) return
  let completed = false
  let stop: string | null | undefined
  let usage = EMPTY_USAGE
  try {
    for await (const message of queryModelWithStreaming({
      ...assembly,
      signal,
      tools,
      thinkingConfig: context.options.thinkingConfig,
      options: {
        model, provider, querySource: 'compact_precompute', agentId,
        compactFromMain: true, singleAttempt: true, skipCacheWrite: true,
        pinnedCompactAccount: account, codexConversationIdOverride: randomUUID(),
        isNonInteractiveSession: context.options.isNonInteractiveSession,
        hasAppendSystemPrompt: !!context.options.appendSystemPrompt,
        getToolPermissionContext: async () => state.toolPermissionContext,
        agents: agentDefinitions.activeAgents,
        allowedAgentTypes: agentDefinitions.allowedAgentTypes,
        mcpTools: state.mcp.tools, effortValue: state.effortValue, fastMode: state.fastMode,
      },
    })) {
      if (message.type === 'assistant') {
        output.push(message as AssistantMessage)
      } else if (message.type === 'stream_event') {
        const event = message.event as BetaRawMessageStreamEvent
        if (event.type === 'message_start') usage = updateUsage(usage, event.message.usage)
        if (event.type === 'message_delta') {
          usage = updateUsage(usage, event.usage)
          if (event.delta.stop_reason) stop = event.delta.stop_reason
        }
        if (event.type === 'message_stop') completed = true
      } else {
        return
      }
    }
  } finally {
    // Model-level costs are already recorded by the provider. These stream
    // events never enter QueryEngine, so report their SDK usage exactly once.
    if (usage !== EMPTY_USAGE) {
      reportUsage(usage)
      // The non-Script transcript filter omits empty assistant messages.
      await record({
        type: 'assistant', uuid: randomUUID(), timestamp: new Date().toISOString(),
        message: {
          role: 'assistant', id: output.at(-1)?.message.id ?? id, model, usage,
          content: [{ type: 'text', text: '[Compaction preparation usage]' }],
        },
      })
    }
  }
  if (signal.aborted || !completed || stop !== 'end_turn' || hasCompactToolUse(output) ||
      output.some(message => message.isApiErrorMessage)) return
  const summary = assembleCompactSummaryResponse(output, true)
  const text = summary && getAssistantMessageText(summary)?.trim()
  if (!text || startsWithApiErrorPrefix(text) || text.startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE)) return
  return summary
}

export class CompactPreparation {
  private current?: Candidate

  constructor(
    private readonly reportUsage: (usage: NonNullableUsage) => void,
    private readonly subscribeAppState?: (onChange: () => void) => () => void,
    private readonly run = generate,
    private readonly getAccount = getCompactAccount,
  ) {}

  discard(reason: string): void {
    const job = this.current
    if (!job) return
    this.current = undefined
    job.unsubscribe()
    job.controller.abort()
    diagnostic(reason, job.started)
  }

  private matches(job: Candidate, params: CacheSafeParams): boolean {
    try {
      if (job !== this.current || !enabled(params)) return false
      const options = params.toolUseContext.options
      const account = this.getAccount(resolveRequestProvider(options.mainLoopModel, options.mainLoopProvider))
      return !!account && scopeKey(params, account) === job.scope
    } catch {
      // A temporarily unavailable account or settings store cannot safely match.
      return false
    }
  }

  check(params: CacheSafeParams): void {
    if (this.current && !this.matches(this.current, params)) this.discard('changed')
  }

  consider(request: PrepareRequest): void {
    if (this.current) return
    try {
      this.start(request)
    } catch {
      // Preparation is optional. Never turn a successful user request into a
      // failed turn because local state could not be read or fingerprinted.
      logForDebugging('[compact-prepare] could not prepare request')
    }
  }

  private start(request: PrepareRequest): void {
    const { params, response } = request
    const { mainLoopModel: model, mainLoopProvider } = params.toolUseContext.options
    const tokens = tokenCountFromLastAPIResponse(response)
    const threshold = getAutoCompactThreshold(model)
    if (tokens < threshold * PREPARE_FRACTION || tokens >= threshold || !enabled(params)) return
    const { getAppState } = params.toolUseContext
    const sameControls = controlsMatch(request.requestState ?? getAppState())
    if (!sameControls(getAppState())) return
    const paths = settingFiles()
    if (optedOut(paths)) return
    const account = this.getAccount(resolveRequestProvider(model, mainLoopProvider))
    if (!account) return
    const active = getMessagesAfterCompactBoundary([...params.forkContextMessages, ...response])
    if (getRapidRefillDecision(active).blocked || !canPrefixCompact(active)) return
    const pivot = planReactiveSplit(active, groupMessagesByApiRound(active), 1)
    if (!pivot) return
    // Keep an unanswered human prompt together with the reply just received.
    let cut = pivot
    for (let i = pivot - 1; i >= 0 && active[i]?.type !== 'assistant'; i--) {
      const item = active[i]!
      if ((isHumanTurn(item) && !item.isCompactSummary) || isQueuedHumanInput(item)) cut = i
    }
    cut = adjustIndexToPreserveAPIInvariants(active, cut)
    if (cut <= 0) return
    const prefix = active.slice(0, cut)
    const controller = new AbortController()
    const started = performance.now()
    const scope = scopeKey(params, account)
    const fingerprint = hash(prefix)
    const provider = resolveRequestProvider(model, mainLoopProvider)
    const stopWatching = watchOptOut(paths, () => this.discard('disabled'))
    const unsubscribeState = this.subscribeAppState?.(() => {
      if (!sameControls(getAppState())) this.discard('controls_changed')
    })
    const onChange = onSettingsChange(() => {
      if (getInitialSettings().precomputeCompactionEnabled === false || !isReactiveCompactEnabled()) {
        this.discard('disabled')
      }
    })
    const onLease = provider === 'openai' ? subscribeToCodexLeaseChanges(() => {
      try {
        const selected = this.getAccount(provider)
        if (selected?.accountId === account.accountId && selected.generation === account.generation) return
      } catch {
        // Revalidate against a later foreground request.
      }
      this.discard('account_changed')
    }) : undefined
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    timeout.unref()
    const result = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return
      const response = await this.run(request, prefix, account, controller.signal, usage => {
        this.reportUsage(usage)
        diagnostic('usage', started, ` input=${usage.input_tokens} cached=${usage.cache_read_input_tokens} output=${usage.output_tokens}`)
      })
      if (controller.signal.aborted) return
      diagnostic(response ? 'ready' : 'invalid', started)
      return response
    }).catch(() => {
      diagnostic(controller.signal.aborted ? 'cancelled' : 'failed', started)
      return undefined
    }).finally(() => {
      clearTimeout(timeout)
      stopWatching()
      unregisterCleanup()
    })
    const unregisterCleanup = registerCleanup(async () => {
      if (this.current?.controller === controller) this.discard('shutdown')
      await result
    })
    // Keep a failed slot until the next real compaction. Otherwise each tool
    // round could start another expensive attempt against the same history.
    this.current = {
      started, controller, pivot: cut, prefix: fingerprint, scope, result,
      unsubscribe: () => { onChange(); onLease?.(); unsubscribeState?.(); stopWatching() },
    }
    diagnostic('started', started, ` tokens=${tokens} threshold=${threshold}`)
  }

  async take(params: CacheSafeParams, active: Message[], maxTailTokens: number) {
    const job = this.current
    if (!job) return
    const valid = () => {
      try {
        return this.matches(job, params) && !job.controller.signal.aborted && !optedOut(settingFiles()) &&
          job.pivot < active.length && hash(active.slice(0, job.pivot)) === job.prefix &&
          adjustIndexToPreserveAPIInvariants(active, job.pivot) === job.pivot
      } catch {
        return false
      }
    }
    if (!valid() || estimateRetainedTokens(active, job.pivot) >= maxTailTokens) {
      this.discard('stale')
      return
    }
    const started = performance.now()
    const signal = params.toolUseContext.abortController.signal
    const cancel = () => job.controller.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const timeout = setTimeout(cancel, MAX_FOREGROUND_WAIT_MS)
    try {
      const response = await Promise.race([
        job.result,
        new Promise<undefined>(resolve => {
          job.controller.signal.addEventListener('abort', () => resolve(undefined), { once: true })
        }),
      ])
      if (!response || !valid()) {
        if (this.current === job) this.discard('unavailable')
        return
      }
      diagnostic('matched', started)
      return { response, pivot: job.pivot, valid }
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
    }
  }
}
