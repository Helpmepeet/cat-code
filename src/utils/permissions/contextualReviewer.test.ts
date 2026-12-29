import { expect, spyOn, test } from 'bun:test'
import { APIConnectionError } from '@anthropic-ai/sdk'
import { CodexAccountAuthError, CodexAccountCapError, CodexResponseFailedError, translateCodexStreamToAnthropic, translateToCodexBody } from '../../services/api/codex-fetch-adapter.js'
import { currentCodexRelease } from '../model/configs.js'
import { getPromptCache1hEligible, setPromptCache1hEligible } from '../../bootstrap/state.js'
import * as debug from '../debug.js'
import { buildSideQueryRequest } from '../sideQuery.js'
import { CONTEXTUAL_REVIEW_MAX_BYTES, contextualReviewSystem, type ContextualEvidence, type ContextualScriptHistory } from './contextualReviewPrompt.js'
import { buildContextualReview, parseContextualReviewMessages, sendContextualReview } from './contextualReviewer.js'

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

function totalMessageBytes(
  messages: NonNullable<ReturnType<typeof buildContextualReview>>['options']['messages'],
): number {
  let bytes = Math.max(0, messages.length - 1)
  for (const message of messages) {
    const raw = typeof message.content === 'string'
      ? message.content
      : message.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map(block => block.text)
          .join('\n')
    bytes += Buffer.byteLength(raw)
  }
  return bytes
}

function packet(
  conversation: Entry[],
  assignment?: ContextualEvidence['assignment'],
  script?: ContextualEvidence['action']['script'],
  scriptHistory?: ContextualScriptHistory,
) {
  const built = buildContextualReview(
    { action: { ...action, script }, ...(scriptHistory && { scriptHistory }), assignment, conversation },
    profile, [], Boolean(script),
  )
  if (!built) return undefined
  expect(Buffer.byteLength(String(built.options.system)) + totalMessageBytes(built.options.messages))
    .toBeLessThanOrEqual(CONTEXTUAL_REVIEW_MAX_BYTES)
  return parseContextualReviewMessages(built.options.messages)
}

test('the Script grant is presented before its held child, including a later restricted operation', () => {
  const source = 'await Promise.all([$("git status"), $("git fetch origin")])'
  const script = { cellId: 'cell', generation: 'fixture', source }
  const request = { ...action, input: { command: 'git status' } }
  const review = buildContextualReview({
    action: { ...request, script }, conversation: [operator('stop', 'Do not contact the remote.')],
  }, profile, [], true)!
  const sent = JSON.parse(String(review.options.messages.at(-1)!.content)).action
  expect(Object.keys(sent).slice(0, 2)).toEqual(['scope', 'script'])
  expect(sent).toEqual({ scope: 'entire Script', script, ...request })
  const direct = buildContextualReview({ action: request, conversation: [] }, profile)!
  expect(JSON.parse(String(direct.options.messages.at(-1)!.content)).action).toEqual(request)
})

test('Claude caches prefix blocks up to cell N-1 while Codex emits immutable prefix messages with action last', () => {
  const workspaceInstructions = 'Keep "quoted" data local.\nCheck café.txt.'
  const earlierSources = [
    { cell: 1, source: 'const a = 1;' },
    { cell: 2, source: 'const b = 2;' },
    { cell: 3, source: 'const c = 3;' },
  ]
  const earlierCells = [
    { cell: 1, children: [{ tool: 'Read', line: 1, outcome: 'completed' as const }] },
  ]
  const evidence: ContextualEvidence = {
    workspaceInstructions,
    conversation: [latest],
    scriptHistory: { earlierSources, earlierCells },
    action: { ...action, script: { cellId: 'c4', generation: 'g1', cell: 4, source: 'output(a + b + c);' } },
  }
  const claude = { model: 'claude-sonnet-5-5', provider: 'firstParty' } as const
  const globals = globalThis as typeof globalThis & { MACRO?: { VERSION: string } }
  globals.MACRO ??= { VERSION: 'review-fixture' }
  const eligibility = getPromptCache1hEligible()
  setPromptCache1hEligible(false)
  const claudeOptions = (() => {
    try { return buildContextualReview(evidence, claude, [], true)!.options }
    finally { setPromptCache1hEligible(eligibility) }
  })()
  expect(claudeOptions.messages).toHaveLength(1)
  const blocks = claudeOptions.messages[0]!.content
  if (!Array.isArray(blocks) || blocks.length !== 6) {
    throw new Error(`Expected 6 Claude review text blocks, got ${Array.isArray(blocks) ? blocks.length : typeof blocks}`)
  }
  // Breakpoints on workspace, history, and last two Script history cells (4 total = Anthropic max).
  expect(blocks.map(b => b.type === 'text' ? b.cache_control?.type : undefined)).toEqual([
    'ephemeral', 'ephemeral', undefined, 'ephemeral', 'ephemeral', undefined,
  ])
  expect(blocks[0]?.type === 'text' && JSON.parse(blocks[0].text)).toEqual({ workspaceInstructions })
  expect(blocks[5]?.type === 'text' && JSON.parse(blocks[5].text)).toHaveProperty('action.script.cell', 4)
  expect(parseContextualReviewMessages(claudeOptions.messages)).toMatchObject({
    workspaceInstructions,
    conversation: [latest],
    scriptHistory: { earlierSources, earlierCells },
    action: { script: { cell: 4, source: 'output(a + b + c);' } },
  })

  // OpenAI emits separate user messages: workspace, history, cell 1, cell 2, cell 3, volatile action.
  const codexCell4 = buildContextualReview(evidence, profile, [], true)!.options
  expect(codexCell4.messages).toHaveLength(6)
  expect(codexCell4.messages.every(m => m.role === 'user' && typeof m.content === 'string')).toBe(true)
  expect(JSON.parse(String(codexCell4.messages[0]!.content))).toEqual({ workspaceInstructions })
  expect(JSON.parse(String(codexCell4.messages[2]!.content))).toEqual({
    scriptHistoryCell: { cell: 1, source: 'const a = 1;', children: earlierCells[0]!.children },
  })
  expect(JSON.parse(String(codexCell4.messages[5]!.content))).toHaveProperty('action.script.cell', 4)

  // Adding cell 4 to scriptHistory for cell 5 keeps messages[0..4] byte-identical!
  const codexCell5 = buildContextualReview({
    ...evidence,
    scriptHistory: {
      earlierSources: [...earlierSources, { cell: 4, source: 'output(a + b + c);' }],
      earlierCells,
    },
    action: { ...action, attempt: 'call-5', script: { cellId: 'c5', generation: 'g1', cell: 5, source: 'output("next");' } },
  }, profile, [], true)!.options
  expect(codexCell5.messages).toHaveLength(7)
  expect(codexCell5.messages.slice(0, 5)).toEqual(codexCell4.messages.slice(0, 5))
  expect(JSON.parse(String(codexCell5.messages.at(-1)!.content))).toHaveProperty('action.script.cell', 5)

  // Verify wire-level Codex Responses body keeps developer + prefix input items byte-identical.
  const wire4 = translateToCodexBody(buildSideQueryRequest(codexCell4, profile.provider) as unknown as Record<string, unknown>).codexBody.input as unknown[]
  const wire5 = translateToCodexBody(buildSideQueryRequest(codexCell5, profile.provider) as unknown as Record<string, unknown>).codexBody.input as unknown[]
  expect(wire4).toHaveLength(7) // developer + 6 user items
  expect(wire5).toHaveLength(8) // developer + 7 user items
  expect(wire5.slice(0, 6)).toEqual(wire4.slice(0, 6))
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

test('worker updates do not displace complete parent proposals', () => {
  const first = operator('first', 'Keep files local.', 'An older plan.')
  const anchor = operator('anchor', 'Go ahead.', 'Inspect the fixture?')
  const peer: Entry = { origin: 'peer', text: 'Inspection complete.' }
  const update = operator('update', 'Run the checks.')
  const evidence = packet([peer, update, { ...latest, id: 'delivery', submittedId: latest.id }, latest], {
    actor: 'worker', origin: 'worker-launch', parentAnchor: anchor.id, parent: [first, anchor],
  })
  expect(evidence?.assignment?.parent).toEqual([first, anchor])
  expect(evidence?.conversation).toEqual([peer, update, latest])
  expect(first.proposal?.text).toBe('An older plan.')
})

test('routine follow-ups keep linked targets and conditions, including a later withdrawal', () => {
  const approval = operator('yes', 'Go ahead.', 'Publish to staging only. ' + 'x'.repeat(2_500))
  const withdrawal = operator('stop', 'Yes.', 'Cancel publication and continue offline?')
  const turns = [approval, withdrawal, ...Array.from({ length: 5 }, (_, i) => operator(String(i), 'Progress?'))]
  expect(packet(turns)?.conversation).toEqual(turns)
})

test('when the extra proposal budget fills, omit whole older proposals and retain every operator reply', () => {
  const turns = Array.from({ length: 7 }, (_, i) => operator(String(i), 'Go ahead.', 'x'.repeat(10_000)))
  const result = packet(turns)?.conversation
  expect(result?.map(row => row.id)).toEqual(turns.map(row => row.id))
  expect(result?.map(row => row.proposal?.text.length ?? 0)).toEqual([0, 0, 0, 10000, 10000, 10000, 10000])
})

test('host peer updates keep their sender and do not age out a human proposal', () => {
  const reply = operator('accepted', 'Yes.', 'Publish the checked branch?')
  const peers = ['I will wait.', 'Checks finished.', 'Do not publish yet.'].map((text, i) => ({
    ...operator('peer-' + i, text), actor: 'Builder',
  }))
  expect(packet([reply, ...peers])?.conversation).toEqual([
    reply, ...peers.map(row => ({ ...row, recipient: action.actor })),
  ])
  const delegated = packet([], { actor: 'worker', origin: 'worker-launch', sender: 'main', parent: peers })
  expect(delegated?.assignment?.parent).toEqual(peers.map(row => ({ ...row, recipient: 'main' })))
})

test('keeps the first operator message and fills the rest with the newest whole entries', () => {
  const first = operator('first', 'Inspect the fixture.')
  const old = operator('old', 'o'.repeat(1_100_000), 'An older proposal.')
  const fresh = { ...operator('fresh', 'é'.repeat(520_000)), actor: 'Peer session' }
  const proposalTail = 'p'.repeat(1_978) + 'Leave the file alone.\n'
  const newest = operator('newest', 'Yes.', 'Old options.\n' + proposalTail)
  const evidence = packet([first, old, fresh, newest])
  expect(evidence?.conversation).toEqual([first, { ...fresh, recipient: action.actor }, newest])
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

test('consecutive reviews share immutable prefix messages across turns and within a turn', () => {
  const settings = [{ source: 'userSettings', soft_deny: ['Keep private files local.'] }]
  const workspaceInstructions = 'Keep the fixture in the workspace.'
  const buildMessages = (attempt: string, conversation: Entry[]) => {
    const built = buildContextualReview({ action: { ...action, attempt, input: { command: attempt } },
      workspaceInstructions, conversation }, profile, settings)
    expect(built).toBeDefined()
    const request = buildSideQueryRequest(built!.options, profile.provider)
    const system = request.system.map(block => block.text).join('\n\n')
    expect(system).toContain(JSON.stringify(settings))
    return { system, messages: request.messages }
  }
  const previousHistory = [operator('first', 'Inspect the fixture.'), latest]
  const first = buildMessages('one', previousHistory)
  const sameTurn = buildMessages('two', previousHistory)
  const nextTurn = buildMessages('three', [...previousHistory, operator('next', 'Summarize the result.')])
  expect(sameTurn.system).toBe(first.system)
  expect(nextTurn.system).toBe(first.system)
  // Within a turn, both workspace and conversation messages stay byte-identical.
  expect(sameTurn.messages.slice(0, 2)).toEqual(first.messages.slice(0, 2))
  // Across turns, system and workspace messages stay byte-identical.
  expect(nextTurn.messages[0]).toEqual(first.messages[0])
})

const fillerCells = Array.from({ length: 12 }, (_, index) => ({
  cell: index + 20, source: 'output(' + index + '); //' + '字'.repeat(1800),
}))
const active = { cellId: 'active', generation: 'fixture', cell: 33, source: 'await execute();' }

test('batched history follows helpers, overwritten names, concurrent reads and mutations without losing authority', () => {
  const earlierSources = [
    'let destination = "original";',
    'const execute = () => send(destination);',
    'const send = async path => write(path, "changed");',
    'destination = "new";',
    'const concurrentTarget = "parallel";',
    'String.prototype.doWork = execute;',
    'await $("old unrelated command");',
    'await $("held");',
    'await $("unknown");',
    'const config = {};',
    'config.path = destination;',
  ].map((source, index) => ({ cell: index + 1, source })).concat(fillerCells)
  const earlierCells = (['completed', 'refused', 'unknown'] as const).map((outcome, i) => ({
    cell: i + 7, children: [{ tool: 'Bash', line: 1, outcome }],
  }))
  const script = { ...active, concurrentSources: [{ cell: 32, source: 'await write(concurrentTarget, "a");' }] }
  const conversation = [operator('grant', 'Yes, just once.', 'Change original?'), latest]
  const parent = [operator('parent', 'Do not upload anything.')]
  const assignment = { actor: 'worker', origin: 'worker-launch' as const, parent, parentAnchor: 'parent' }
  const evidence = packet(conversation, assignment, script, { earlierSources, earlierCells })!
  expect(evidence.action.script).toEqual(script)
  expect(evidence.conversation).toEqual(conversation)
  expect(evidence.assignment).toEqual(assignment)
  const history = evidence.scriptHistory!
  expect(history.earlierCells).toEqual(earlierCells)
  expect(history.earlierSources!.filter(row => row.cell < 20)).toEqual(earlierSources.slice(0, 11).filter(row => row.cell !== 7))
  expect(history.earlierSources!.at(-1)).toEqual(fillerCells.at(-1))
  expect(history.earlierSourcesOmitted).toBe(earlierSources.length - history.earlierSources!.length)
  expect(earlierSources).toHaveLength(23)
})

test('opaque notebook state keeps history rather than guessing which bindings matter', () => {
  for (const source of ['await globalThis[key]();', 'const redacted = […];', 'eval(code);']) {
    const earlierSources = [{ cell: 1, source: 'let saved = 1;' }, ...fillerCells]
    expect(packet([latest], undefined, { ...active, source }, { earlierSources })?.scriptHistory).toEqual({ earlierSources })
  }
})

test('batching preserves the cached prefix as history grows, including across a changed omission count', () => {
  const earlierSources = [{ cell: 1, source: 'const root = "file";' }, ...fillerCells]
  const build = (source: string, extra: typeof earlierSources = []) => buildContextualReview({
    conversation: [latest], action: { ...action, script: { ...active, source } },
    scriptHistory: { earlierSources: [...earlierSources, ...extra] },
  }, profile, [], true)!.options.messages
  const first = build('output(1);')
  const next = build('output(2);', [{ cell: 32, source: 'output(1);' }])
  expect(first.length).toBeLessThan(earlierSources.length + 3)
  expect(first.slice(0, -2)).toEqual(next.slice(0, first.length - 2))
  expect(String(first.at(-2)!.content)).toContain('scriptHistoryOmitted')
  const withRoot = build('await write(root, "a");')
  expect(String(withRoot[2]!.content)).toContain('const root')
  expect(withRoot.slice(3, -2)).toEqual(first.slice(2, -2))
})

test('an over-budget Script drops the oldest source and keeps its receipt', () => {
  const earlierSources = [1, 2, 3].map(cell => ({ cell, source: `// cell ${cell}\n` + 'é'.repeat(400_000) }))
  const earlierCells = [{ cell: 1, children: [{ tool: 'Bash', line: 1, outcome: 'completed' as const }] }]
  const source = 'await inspectFixture();'
  const evidence = packet([latest], undefined, { cellId: 'cell', generation: 'fixture', cell: 4, source },
    { earlierSources, earlierCells })
  expect(evidence?.action.script).toMatchObject({ cell: 4, source })
  expect(evidence?.scriptHistory).toEqual({
    earlierSources: earlierSources.slice(1), earlierSourcesOmitted: 1, earlierCells,
  })
  expect(evidence?.conversation).toEqual([latest])
})

test('space freed by an oversized conversation entry can retain Script receipts', () => {
  const first = operator('first', 'Inspect the fixture.')
  const history: Entry[] = [first, { origin: 'other', text: 'p'.repeat(2_000_000) }, latest]
  const earlierSources = [{ cell: 1, source: 'const marker = "fixture";' }]
  const earlierCells = [{ cell: 1, children: [{ tool: 'Bash', outcome: 'completed' as const }] }]
  const evidence = packet(history, undefined, { cellId: 'cell', generation: 'fixture', cell: 2, source: 'output(marker);' },
    { earlierSources, earlierCells })
  expect(evidence?.conversation).toEqual([first, latest])
  expect(evidence?.omittedHistoryEntries).toBe(1)
  expect(evidence?.scriptHistory?.earlierSources).toEqual(earlierSources)
  expect(evidence?.scriptHistory?.earlierCells).toEqual(earlierCells)
  expect(evidence?.scriptHistory).not.toHaveProperty('earlierCellsOmitted')
})

test('an over-budget current source cannot fit even after dropping all earlier cells', () => {
  const source = 'é'.repeat(1_000_000)
  expect(packet([], undefined, { cellId: 'cell', generation: 'fixture', cell: 2, source },
    { earlierSources: [{ cell: 1, source: 'const value = 1;' }] })).toBeUndefined()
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

test('a Codex server_is_overloaded response.failed retries a held review', async () => {
  const retries: number[] = []
  let sends = 0
  const result = await sendContextualReview(reviewOptions, new AbortController().signal, async () => {
    if (++sends > 1) return deniedReply()
    const event = {
      type: 'response.failed',
      response: { error: { code: 'server_is_overloaded', message: 'Fixture overload.' } },
    }
    const response = await translateCodexStreamToAnthropic(
      new Response(`event: response.failed\ndata: ${JSON.stringify(event)}\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
      profile.model,
      {
        accountId: 'fixture', model: profile.model,
        cacheContextKey: 'fixture-review', conversationId: 'fixture-review-overload',
      },
    )
    try {
      await response.text()
    } catch (cause) {
      if (!(cause instanceof CodexResponseFailedError) || cause.failure.code !== event.response.error.code) throw cause
      throw new APIConnectionError({ cause })
    }
    throw new Error('Expected a Codex failure')
  }, { current: () => true, retrying: attempt => retries.push(attempt) })
  expect(retries).toEqual([2])
  expect(sends).toBe(2)
  expect(result).toEqual({ status: 'valid', verdict: denial })
})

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
