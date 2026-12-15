import { afterEach, expect, test } from 'bun:test'
import { getSessionId, isSessionPersistenceDisabled, setSessionPersistenceDisabled } from '../../bootstrap/state.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { createAgentId } from '../../utils/uuid.js'
import { getAutoCompactThreshold } from './autoCompact.js'
import { CompactPreparation } from './precompute.js'

const model = 'gpt-6.2-sol'
const activePreparations: CompactPreparation[] = []
const autoDisabled = process.env.DISABLE_AUTO_COMPACT
afterEach(() => {
  for (const preparation of activePreparations.splice(0)) preparation.discard('test')
  if (autoDisabled === undefined) delete process.env.DISABLE_AUTO_COMPACT
  else process.env.DISABLE_AUTO_COMPACT = autoDisabled
})

function answer(text: string, tokens: number) {
  const result = createAssistantMessage({ content: text })
  result.message.model = model
  result.message.stop_reason = 'end_turn'
  result.message.usage!.input_tokens = tokens
  return result
}

function fixture() {
  const threshold = getAutoCompactThreshold(model)
  const start = Math.ceil(threshold * 0.9)
  const state = getDefaultAppState()
  const account = { accountId: 'first', generation: 1 }
  const first = createUserMessage({ content: 'Old request' })
  const reply = answer('Earlier work', 200)
  const correction = createUserMessage({ content: 'Latest correction' })
  const response = answer('Current response', start)
  const history: Message[] = [first, reply, correction]
  const context = {
    abortController: new AbortController(),
    getAppState: () => state,
    options: {
      mainLoopModel: model, mainLoopProvider: 'openai', tools: [],
      thinkingConfig: { type: 'disabled' },
    },
  } as unknown as ToolUseContext
  const params: CacheSafeParams = {
    systemPrompt: asSystemPrompt(['system']), userContext: {}, systemContext: {},
    forkContextMessages: history, toolUseContext: context,
  }
  const request = { params, response: [response], requestSystemPrompt: params.systemPrompt, tools: [] }
  const active = [...history, response]
  const started = Promise.withResolvers<AbortSignal>()
  const deferred = Promise.withResolvers<AssistantMessage | undefined>()
  const prefixes: Message[][] = []
  const preparation = new CompactPreparation(
    () => {},
    undefined,
    async (_request, prefix, _account, signal) => {
      prefixes.push(prefix)
      started.resolve(signal)
      return deferred.promise
    },
    () => account,
  )
  activePreparations.push(preparation)
  return {
    params, account, context, state, preparation, request, threshold, start, active,
    first, reply, correction, response, started: started.promise, deferred, prefixes,
  }
}

test('starts at 90% of the real threshold, keeps the latest human turn and runs once across ordinary prompts', async () => {
  const f = fixture()
  for (const tokens of [f.start - 1, f.threshold, f.threshold + 1]) {
    f.response.message.usage!.input_tokens = tokens
    f.preparation.consider(f.request)
  }
  f.response.message.usage!.input_tokens = f.start
  await Promise.resolve()
  expect(f.prefixes).toHaveLength(0)
  f.preparation.consider(f.request)
  const signal = await f.started
  f.context.abortController = new AbortController()
  f.preparation.check(f.params)
  f.preparation.consider(f.request)
  const later = createUserMessage({ content: 'Do not edit.' })
  const active = [...f.active, later]
  const waiting = f.preparation.take(f.params, active, 10000)
  f.deferred.resolve(answer('<summary>Earlier work</summary>', 12))
  const ready = await waiting
  expect(signal.aborted).toBe(false)
  expect(f.prefixes).toEqual([[f.first, f.reply]])
  expect(ready?.valid()).toBe(true)
  expect(active.slice(ready?.pivot)).toEqual([f.correction, f.response, later])
  f.account.generation++
  expect(ready?.valid()).toBe(false)
})

test('ephemeral sessions never send a speculative request', async () => {
  const f = fixture()
  const previous = isSessionPersistenceDisabled()
  try {
    setSessionPersistenceDisabled(true)
    f.preparation.consider(f.request)
    await Promise.resolve()
    expect(f.prefixes).toHaveLength(0)
  } finally {
    setSessionPersistenceDisabled(previous)
  }
})

test.each(['prompt', 'human', 'question-reply', 'peer', 'task-notification', 'meta'])(
  'retains queued human input without promoting notifications (%s)', async kind => {
    const f = fixture()
    const queued: Message = {
      type: 'attachment', uuid: 'queued', attachment: {
        type: 'queued_command', prompt: 'Stop edits.', commandMode: kind === 'task-notification' ? kind : 'prompt',
        origin: kind === 'prompt' || kind === 'meta' ? undefined : { kind },
        isMeta: kind === 'meta',
      },
    }
    f.params.forkContextMessages[2] = queued
    f.preparation.consider(f.request)
    await f.started
    const human = ['prompt', 'human', 'question-reply'].includes(kind)
    expect(f.prefixes[0]!.includes(queued)).toBe(!human)
    f.deferred.resolve(undefined)
  },
)

test('a same-name MCP replacement invalidates the prepared schema', async () => {
  const f = fixture()
  const tool = (field: string) => ({
    name: 'mcp__example__search', isMcp: true, inputJSONSchema: { type: 'object', properties: { [field]: { type: 'string' } } },
  }) as unknown as ToolUseContext['options']['tools'][number]
  f.context.options.tools = [tool('query')]
  f.preparation.consider(f.request)
  const signal = await f.started
  f.context.options.tools = [tool('documentId')]
  f.preparation.check(f.params)
  expect(signal.aborted).toBe(true)
  f.deferred.resolve(answer('<summary>Obsolete</summary>', 8))
  expect(await f.preparation.take(f.params, f.active, 10000)).toBeUndefined()
})

test('workers, custom pre-compaction hooks, disabled automation and budget-limited sessions do not speculate', async () => {
  for (const reason of ['worker', 'hook', 'automation', 'setting', 'budget'] as const) {
    const f = fixture()
    if (reason === 'worker') f.context.agentId = createAgentId()
    if (reason === 'hook') f.state.sessionHooks.set(getSessionId(), { hooks: { PreCompact: [] } })
    if (reason === 'setting') f.state.settings = { ...f.state.settings, precomputeCompactionEnabled: false }
    if (reason === 'budget') f.context.options.maxBudgetUsd = 0
    if (reason === 'automation') process.env.DISABLE_AUTO_COMPACT = '1'
    f.preparation.consider(f.request)
    delete process.env.DISABLE_AUTO_COMPACT
    await Promise.resolve()
    expect(f.prefixes).toHaveLength(0)
  }
})

test('a rejected preparation cannot launch an automatic retry on each subsequent tool round', async () => {
  const f = fixture()
  f.preparation.consider(f.request)
  await f.started
  f.deferred.reject(new Error('provider temporarily unavailable'))
  await Bun.sleep(0)
  f.preparation.check(f.params)
  f.preparation.consider(f.request)
  expect(await f.preparation.take(f.params, f.active, 10000)).toBeUndefined()
  expect(f.prefixes).toHaveLength(1)
})

test('revalidates account, provider, model, settings, tools and project instructions on each turn', async () => {
  const changes: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => { f.account.accountId = 'another' },
    f => { f.account.generation++ },
    f => { f.context.options.mainLoopModel = 'gpt-6.3-astra' },
    f => { f.context.options.mainLoopProvider = 'firstParty'; f.context.options.mainLoopModel = 'claude-opus-4-6' },
    f => { f.params.userContext.claudeMd = 'Read only.' },
    f => { f.params.systemPrompt = asSystemPrompt(['changed']) },
    f => { f.params.persistentTools = true },
    f => { f.state.settings = { ...f.state.settings, precomputeCompactionEnabled: false } },
    f => { f.state.sessionHooks.set(getSessionId(), { hooks: { PreCompact: [] } }) },
  ]
  for (const change of changes) {
    const f = fixture()
    f.preparation.consider(f.request)
    const signal = await f.started
    change(f)
    f.preparation.check(f.params)
    expect(signal.aborted).toBe(true)
    f.deferred.resolve(answer('<summary>Stale</summary>', 8))
    expect(await f.preparation.take(f.params, f.active, 10000)).toBeUndefined()
  }
})

test('rejects changed content with the same UUID before and after waiting for a summary', async () => {
  for (const when of ['before', 'during', 'after'] as const) {
    const f = fixture()
    const mutate = () => { f.first.message.content = 'Another request' }
    f.preparation.consider(f.request)
    const signal = await f.started
    if (when === 'before') mutate()
    const waiting = f.preparation.take(f.params, f.active, 10000)
    if (when === 'during') mutate()
    f.deferred.resolve(answer('<summary>Wrong branch</summary>', 10))
    const ready = await waiting
    if (when === 'after') {
      expect(ready?.valid()).toBe(true)
      mutate()
      expect(ready?.valid()).toBe(false)
    } else {
      expect(ready).toBeUndefined()
      expect(signal.aborted).toBe(true)
    }
  }
})

test('an oversized tail, a late tool result crossing the cut, or cancellation never waits on a stuck transport', async () => {
  for (const reason of ['tail', 'pair', 'cancel', 'discard'] as const) {
    const f = fixture()
    if (reason === 'pair') {
      f.reply.message.content = [{ type: 'tool_use', name: 'Read', id: 'old-read', input: {} }]
    }
    f.preparation.consider(f.request)
    const signal = await f.started
    if (reason === 'pair') {
      f.active.push(createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'old-read', content: 'late' }] }))
    }
    const waiting = f.preparation.take(f.params, f.active, reason === 'tail' ? 1 : 10000)
    if (reason === 'cancel') f.context.abortController.abort()
    if (reason === 'discard') f.preparation.discard('manual')
    expect(await waiting).toBeUndefined()
    expect(signal.aborted).toBe(true)
    f.deferred.resolve(answer('<summary>Too late</summary>', 5))
    expect(await f.preparation.take(f.params, f.active, 10000)).toBeUndefined()
  }
}, 2000)

test('an unserializable local record disables preparation without failing the completed turn', async () => {
  const f = fixture()
  f.first.toolUseResult = { circular: f.first }
  expect(() => f.preparation.consider(f.request)).not.toThrow()
  await Promise.resolve()
  expect(f.prefixes).toEqual([])
})
