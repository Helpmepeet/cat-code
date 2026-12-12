import { expect, spyOn, test } from 'bun:test'
import { APIConnectionError } from '@anthropic-ai/sdk'
import { CodexAccountAuthError, CodexAccountCapError, CodexResponseFailedError } from '../../services/api/codex-fetch-adapter.js'
import { currentCodexRelease } from '../model/configs.js'
import { getPromptCache1hEligible, setPromptCache1hEligible } from '../../bootstrap/state.js'
import * as debug from '../debug.js'
import { buildSideQueryRequest } from '../sideQuery.js'
import { CONTEXTUAL_REVIEW_MAX_BYTES, contextualReviewSystem, type ContextualEvidence } from './contextualReviewPrompt.js'
import { buildContextualReview, sendContextualReview } from './contextualReviewer.js'

type Entry = ContextualEvidence['conversation'][number]

const action = {
  tool: 'Bash', effect: 'Write a fixture file', input: { command: 'printf fixture > marker.txt' },
  actor: 'peer-session', cwd: '/fixture', attempt: 'call',
}
const profile = { provider: 'openai', model: currentCodexRelease('astra').id } as const
const reviewOptions = { ...profile, messages: [], querySource: 'auto_mode' as const }
const operator = (id: string, text: string, proposal?: string): Entry => ({
  id, text, origin: 'operator', ...(proposal && { proposal: { id: `proposal-${id}`, text: proposal } }),
})
const latest = operator('latest', 'Leave marker.txt unchanged.', 'Proposed fixture change.')

function packet(conversation: Entry[], assignment?: ContextualEvidence['assignment'], script?: ContextualEvidence['action']['script']) {
  const built = buildContextualReview({ action: { ...action, script }, assignment, conversation }, profile, [], Boolean(script))
  if (!built) return undefined
  const content = String(built.options.messages[0]?.content)
  expect(Buffer.byteLength(String(built.options.system)) + Buffer.byteLength(content))
    .toBeLessThanOrEqual(CONTEXTUAL_REVIEW_MAX_BYTES)
  return JSON.parse(content) as ContextualEvidence & { omittedHistoryEntries: number }
}

test('Claude caches the workspace prefix while Codex keeps its original request bytes', () => {
  const workspaceInstructions = 'Keep "quoted" data local.\nCheck café.txt.'
  const evidence = { workspaceInstructions, conversation: [latest], action }
  const claude = { model: 'claude-sonnet-5-5', provider: 'firstParty' } as const
  const globals = globalThis as typeof globalThis & { MACRO?: { VERSION: string } }
  globals.MACRO ??= { VERSION: 'review-fixture' }
  const eligibility = getPromptCache1hEligible()
  setPromptCache1hEligible(false)
  const claudeOptions = (() => {
    try { return buildContextualReview(evidence, claude)!.options }
    finally { setPromptCache1hEligible(eligibility) }
  })()
  const blocks = claudeOptions.messages[0]!.content
  if (!Array.isArray(blocks) || blocks.length !== 2 ||
      blocks[0]?.type !== 'text' || blocks[1]?.type !== 'text') {
    throw new Error('Expected two Claude review text blocks')
  }
  const original = JSON.stringify({
    workspaceInstructions, conversation: [latest], omittedHistoryEntries: 0, action,
  })
  expect(blocks[0].cache_control?.type).toBe('ephemeral')
  expect(blocks[0].text).toBe(`{"workspaceInstructions":${JSON.stringify(workspaceInstructions)},`)
  expect(blocks[1].cache_control).toBeUndefined()
  expect(blocks.map(block => block.type === 'text' ? block.text : '').join('')).toBe(original)
  const codexOptions = buildContextualReview(evidence, profile)!.options
  const originalRequest = buildSideQueryRequest({
    ...profile, system: contextualReviewSystem(action.tool), messages: [{ role: 'user', content: original }],
    querySource: 'auto_mode', skipSystemPromptPrefix: true, contextualAutoReview: true,
    max_tokens: codexOptions.max_tokens,
  }, profile.provider)
  expect(JSON.stringify(buildSideQueryRequest(codexOptions, profile.provider))).toBe(JSON.stringify(originalRequest))
})

test('the Claude reviewer honors the global prompt caching opt-out', () => {
  const globals = globalThis as typeof globalThis & { MACRO?: { VERSION: string } }
  globals.MACRO ??= { VERSION: 'review-fixture' }
  const previous = process.env.DISABLE_PROMPT_CACHING
  process.env.DISABLE_PROMPT_CACHING = '1'
  try {
    const claude = { model: 'claude-sonnet-5-5', provider: 'firstParty' } as const
    const built = buildContextualReview({ workspaceInstructions: 'Check café.txt.', conversation: [latest], action }, claude)!
    const request = buildSideQueryRequest(built.options, claude.provider)
    expect(typeof request.messages[0]?.content).toBe('string')
    expect(JSON.stringify(request)).not.toContain('cache_control')
  } finally {
    if (previous === undefined) delete process.env.DISABLE_PROMPT_CACHING
    else process.env.DISABLE_PROMPT_CACHING = previous
  }
})

test('only the last three distinct operator turns carry proposals across parent and worker history', () => {
  const first = operator('first', 'Keep files local.', 'An older plan.')
  const anchor = operator('anchor', 'Go ahead.', 'Inspect the fixture?')
  const peer: Entry = { origin: 'peer', text: 'Inspection complete.' }
  const update = operator('update', 'Run the checks.')
  const evidence = packet([peer, update, { ...latest, id: 'delivery', submittedId: latest.id }, latest], {
    actor: 'worker', origin: 'worker-launch', parentAnchor: anchor.id, parent: [first, anchor],
  })
  expect(evidence?.assignment?.parent).toEqual([operator('first', 'Keep files local.'), anchor])
  expect(evidence?.conversation).toEqual([peer, update, latest])
  expect(first.proposal?.text).toBe('An older plan.')
})

test('keeps the first operator message and fills the rest with the newest whole entries', () => {
  const first = operator('first', 'Inspect the fixture.')
  const old = operator('old', 'o'.repeat(1_100_000), 'An older proposal.')
  const fresh = { ...operator('fresh', 'é'.repeat(520_000)), actor: 'Peer session' }
  const proposalTail = 'p'.repeat(1_978) + 'Leave the file alone.\n'
  const newest = operator('newest', 'Yes.', 'Old options.\n' + proposalTail)
  const evidence = packet([first, old, fresh, newest])
  expect(evidence?.conversation).toEqual([first, fresh, {
    ...newest, proposal: { id: 'proposal-newest', text: proposalTail, truncated: true },
  }])
  expect(evidence?.omittedHistoryEntries).toBe(1)
})

test('an oversized first operator message ages out when the newest one fits', () => {
  const evidence = packet([operator('first', 'e'.repeat(2_000_000)), latest])
  expect(evidence?.conversation).toEqual([latest])
  expect(evidence?.omittedHistoryEntries).toBe(1)
})

test('an oversized newest operator message prevents review even with older history removed', () => {
  const newest = operator('newest', 'é'.repeat(1_000_000))
  expect(packet([latest, newest, { origin: 'peer', text: 'A later teammate update.' }])).toBeUndefined()
})

test('worker history shares the budget in chronological order with the local conversation', () => {
  const anchor = operator('anchor', 'Run the fixture with this restriction.')
  const evidence = packet([latest], {
    actor: 'local-worker', origin: 'worker-launch', parentAnchor: anchor.id,
    parent: [anchor, operator('old-parent', 'o'.repeat(2_000_000)), operator('parent-update', 'Keep marker.txt private.')],
  })
  expect(evidence?.assignment).toEqual({
    actor: 'local-worker', origin: 'worker-launch', parentAnchor: anchor.id,
    parent: [anchor, operator('parent-update', 'Keep marker.txt private.')],
  })
  expect(evidence?.conversation).toEqual([latest])
  expect(evidence?.omittedHistoryEntries).toBe(1)
})

test('a worker packet drops a parent anchor when its supporting row ages out', () => {
  const first = operator('first', 'Inspect the fixture.')
  const anchor = operator('anchor', 'You may edit marker.txt.')
  const evidence = packet([latest], {
    actor: 'local-worker', origin: 'worker-launch', parentAnchor: anchor.id,
    parent: [first, anchor, { origin: 'other', text: 'p'.repeat(2_000_000) }],
  })
  expect(evidence?.assignment).toEqual({ actor: 'local-worker', origin: 'worker-launch', parent: [first] })
  expect(evidence?.omittedHistoryEntries).toBe(2)
})

test('consecutive reviews share the prefix through all earlier history entries', () => {
  const settings = [{ source: 'userSettings', soft_deny: ['Keep private files local.'] }]
  const workspaceInstructions = 'Keep the fixture in the workspace.'
  const prefix = (attempt: string, conversation: Entry[]) => {
    const built = buildContextualReview({ action: { ...action, attempt, input: { command: attempt } },
      workspaceInstructions, conversation }, profile, settings)
    expect(built).toBeDefined()
    const request = buildSideQueryRequest(built!.options, profile.provider)
    const content = String(request.messages[0]?.content)
    const workspacePrefix = `{"workspaceInstructions":${JSON.stringify(workspaceInstructions)},`
    expect(content).toStartWith(workspacePrefix)
    const system = request.system.map(block => block.text).join('\n\n')
    expect(system).toEndWith(JSON.stringify(settings))
    return system + content
  }
  const previousHistory = [operator('first', 'Inspect the fixture.'), latest]
  const first = prefix('one', previousHistory)
  const second = prefix('two', [...previousHistory, operator('next', 'Summarize the result.')])
  const history = JSON.stringify(previousHistory).slice(0, -1)
  expect(first).toContain(history + ']')
  expect(second).toStartWith(first.slice(0, first.indexOf(history) + history.length))
})

test('an over-budget Script drops the oldest source and keeps its receipt', () => {
  const earlierSources = [1, 2, 3].map(cell => ({ cell, source: `// cell ${cell}\n` + 'é'.repeat(400_000) }))
  const earlierCells = [{ cell: 1, children: [{ tool: 'Bash', line: 1, outcome: 'completed' as const }] }]
  const source = 'await inspectFixture();'
  const evidence = packet([latest], undefined, { cellId: 'cell', generation: 'fixture', cell: 4,
    source, earlierSources, earlierCells })
  expect(evidence?.action.script).toMatchObject({
    cell: 4, source, earlierSources: earlierSources.slice(1), earlierSourcesOmitted: 1, earlierCells,
  })
  expect(evidence?.conversation).toEqual([latest])
})

test('space freed by an oversized conversation entry can retain Script receipts', () => {
  const first = operator('first', 'Inspect the fixture.')
  const history: Entry[] = [first, { origin: 'other', text: 'p'.repeat(2_000_000) }, latest]
  const earlierSources = [{ cell: 1, source: 'const marker = "fixture";' }]
  const earlierCells = [{ cell: 1, children: [{ tool: 'Bash', outcome: 'completed' as const }] }]
  const evidence = packet(history, undefined, { cellId: 'cell', generation: 'fixture', cell: 2,
    source: 'output(marker);', earlierSources, earlierCells })
  expect(evidence?.conversation).toEqual([first, latest])
  expect(evidence?.omittedHistoryEntries).toBe(1)
  expect(evidence?.action.script?.earlierSources).toEqual(earlierSources)
  expect(evidence?.action.script?.earlierCells).toEqual(earlierCells)
  expect(evidence?.action.script).not.toHaveProperty('earlierCellsOmitted')
})

test('an over-budget current source cannot fit even after dropping all earlier cells', () => {
  const source = 'é'.repeat(1_000_000)
  expect(packet([], undefined, { cellId: 'cell', generation: 'fixture', cell: 2,
    source, earlierSources: [{ cell: 1, source: 'const value = 1;' }] })).toBeUndefined()
})

test('only the final answer supplies a verdict when Codex tags its text phases', async () => {
  const verdict = { decision: 'allow', risk: 'low', rationale: 'Routine local test.' } as const
  const json = JSON.stringify(verdict)
  const block = (text: string, phase?: 'commentary' | 'final_answer') => ({
    type: 'text' as const, text, citations: null, ...(phase && { phase }),
  })
  const review = (content: ReturnType<typeof block>[]) =>
    sendContextualReview(reviewOptions, new AbortController().signal, async () => ({
      id: 'fixture', model: profile.model, role: 'assistant', type: 'message', content,
      stop_reason: 'end_turn', stop_sequence: null, container: null, context_management: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: null, cache_read_input_tokens: null,
        cache_creation: null, inference_geo: null, server_tool_use: null, service_tier: null, speed: null, iterations: null },
    }))

  const valid = { status: 'valid', verdict } as const
  expect(await review([block('Checking.', 'commentary'), block(json, 'final_answer')])).toEqual(valid)
  expect(await review([block(json)])).toEqual(valid)
  expect(await review([block(json, 'commentary'), block(json)])).toEqual({ status: 'invalid' })
  expect(await review([block(json, 'commentary'), block('{', 'final_answer')])).toEqual({ status: 'invalid' })
})

test('logs why an invalid verdict failed without logging review text or changing the result', async () => {
  const log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
  try {
    const privateText = 'private verdict sentinel'
    const result = await sendContextualReview(reviewOptions, new AbortController().signal, async () => ({
      id: 'fixture', model: profile.model, role: 'assistant', type: 'message',
      content: [{ type: 'text', text: privateText, citations: null }],
      stop_reason: 'end_turn', stop_sequence: null, container: null, context_management: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: null, cache_read_input_tokens: null,
        cache_creation: null, inference_geo: null, server_tool_use: null, service_tier: null, speed: null, iterations: null },
    }))
    expect(result).toEqual({ status: 'invalid' })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]?.[0]).toContain('failure=malformed_json stopReason=end_turn')
    expect(log.mock.calls[0]?.[0]).not.toContain(privateText)
  } finally {
    log.mockRestore()
  }
})

test('distinguishes a review deadline from an immediate provider error', async () => {
  const deadline = new AbortController()
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  const log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
  try {
    const signal = new AbortController().signal
    const providerError = async () => { throw new Error('private error sentinel') }
    expect(await sendContextualReview(reviewOptions, signal, providerError)).toEqual({ status: 'unavailable' })
    expect(await sendContextualReview(reviewOptions, signal, async () => {
      deadline.abort()
      return providerError()
    })).toEqual({ status: 'unavailable' })
    expect(log.mock.calls[0]?.[0]).toContain('failure=provider_error')
    expect(log.mock.calls[1]?.[0]).toContain('failure=timeout')
    expect(log.mock.calls.map(([message]) => message).join('\n')).not.toContain('private error sentinel')
  } finally {
    timeout.mockRestore()
    log.mockRestore()
  }
})

test('a review timeout gets one retry with a fresh deadline', async () => {
  const deadlines: AbortController[] = []
  const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const deadline = new AbortController()
    deadlines.push(deadline)
    return deadline.signal
  })
  const retries: number[] = []
  const signals: AbortSignal[] = []
  try {
    const result = await sendContextualReview(reviewOptions, new AbortController().signal, async request => {
      signals.push(request.signal!)
      deadlines.at(-1)!.abort()
      throw new Error('deadline')
    }, { current: () => true, retrying: attempt => retries.push(attempt) })
    expect(signals).toHaveLength(2)
    expect(signals[1]).not.toBe(signals[0])
    expect(timeout.mock.calls).toEqual([[45_000], [45_000]])
    expect(retries).toEqual([2])
    expect(result).toEqual({ status: 'unavailable', exhausted: 'timeout' })
  } finally {
    timeout.mockRestore()
  }
})

const denial = { decision: 'deny', risk: 'high', rationale: 'Out of scope.' } as const
const deniedReply = () => ({
  id: 'fixture', model: profile.model, role: 'assistant' as const, type: 'message' as const,
  content: [{ type: 'text' as const, text: JSON.stringify(denial), citations: null }],
  stop_reason: 'end_turn' as const, stop_sequence: null, container: null, context_management: null,
  usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: null, cache_read_input_tokens: null,
    cache_creation: null, inference_geo: null, server_tool_use: null, service_tier: null, speed: null, iterations: null },
})

test('a completed verdict that races the deadline cannot trigger another send', async () => {
  const deadline = new AbortController()
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  try {
    const result = await sendContextualReview(reviewOptions, new AbortController().signal, async () => {
      deadline.abort()
      return deniedReply()
    }, { current: () => true, retrying: () => { throw new Error('unexpected retry') } })
    expect(result).toEqual({ status: 'unavailable' })
  } finally {
    timeout.mockRestore()
  }
})

test('a wrapped DNS error retries, then a temporary server error retries, and a denial ends recovery', async () => {
  const retries: number[] = []
  let sends = 0
  const result = await sendContextualReview(reviewOptions, new AbortController().signal, async () => {
    if (++sends === 1) throw new APIConnectionError({ cause: Object.assign(new Error(), { code: 'ENOTFOUND' }) })
    if (sends === 2) throw Object.assign(new Error(), { status: 503 })
    return deniedReply()
  }, { current: () => true, retrying: attempt => retries.push(attempt) })
  expect(retries).toEqual([2, 3])
  expect(result).toEqual({ status: 'valid', verdict: denial })
}, 10_000)

test('cancellation during backoff for a provider overload prevents the next send and manual fallback', async () => {
  const controller = new AbortController()
  let sends = 0
  const result = await sendContextualReview(reviewOptions, controller.signal, async () => {
    sends++
    throw new APIConnectionError({ cause: new CodexResponseFailedError({ code: 'overloaded_error', message: 'busy' }) })
  }, { current: () => true, retrying: () => queueMicrotask(() => controller.abort()) })
  expect(result).toEqual({ status: 'cancelled' })
  expect(sends).toBe(1)
})

test('single-send evaluations and wrapped permanent provider failures never retry', async () => {
  const signal = new AbortController().signal
  let sends = 0
  const fail = (error: Error) => async () => { sends++; throw error }
  await sendContextualReview(reviewOptions, signal, fail(new APIConnectionError({})))
  expect(sends).toBe(1)
  for (const cause of [
    new CodexAccountAuthError('fixture', 401), new CodexAccountCapError('fixture'),
    new CodexResponseFailedError({ code: 'invalid_request', message: 'bad input' }),
    Object.assign(new Error(), { status: 400 }),
  ]) {
    const result = await sendContextualReview(reviewOptions, signal, fail(new APIConnectionError({ cause })), {
      current: () => true, retrying: () => { throw new Error('unexpected retry') },
    })
    expect(result).toEqual({ status: 'unavailable' })
  }
  expect(sends).toBe(5)
})
