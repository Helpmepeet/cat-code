import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ToolUseContext } from '../Tool.js'
import type { Message } from '../types/message.js'

type WireRequest = {
  model: string
  prompt_cache_key: string
  conversationId: string
  sessionId: string
  previous_response_id?: string
  reasoning?: { effort: string }
  tools: Array<{ name: string; tools?: Array<{ name: string }> }>
  input: Array<{ type: string; role?: string; call_id?: string; reasoning?: { effort: string } }>
}

type Evidence = {
  requests: WireRequest[]
  runningTaskId?: string
  reviews?: { conversation: { origin: string; text: string; proposal?: { text: string } }[] }[]
  effect?: boolean
  resumed?: Message[]
  result: { type: string; subtype: string; result?: string }
}

async function runFixture(scenario: 'instructions' | 'shell' | 'script' | 'persistent' |
  'approval-control' | 'approval-full' | 'approval-prefix', peerMessage?: string): Promise<Evidence> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-autocompact-')))
  try {
    await Promise.all([mkdir(join(root, 'config')), mkdir(join(root, 'workspace'))])
    const fixture = fileURLToPath(new URL('./codexAutoCompactInstructions.fixture.ts', import.meta.url))
    const flags = ['--feature=CODE_MODE']
    if (scenario.startsWith('approval-')) flags.push('--feature=TRANSCRIPT_CLASSIFIER',
      '--feature=AUTO_MODE_UPSTREAM_PORT', '--feature=AUTO_MODE_CONTEXTUAL_REVIEW')
    if (scenario === 'approval-prefix') flags.push('--feature=REACTIVE_COMPACT')
    const child = Bun.spawn([process.execPath, ...flags, fixture, scenario], {
      cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: process.env.PATH, HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
        CLAUDE_CODE_USE_OPENAI: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65',
        CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '95000', DISABLE_CLAUDE_CODE_SM_COMPACT: '1',
        ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_CONTEXTUAL_AUTO_MODE: 'experimental',
        CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt-6.2-sol',
        ...(peerMessage && { COMPACT_PEER_MESSAGE: peerMessage }),
      },
    })
    const timer = setTimeout(() => child.kill(), 15_000)
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (code !== 0) throw new Error(`Codex auto-compaction fixture failed (${code})\n${stderr}\n${stdout}`)
    return JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as Evidence
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function expectSummaryProjection(parent: WireRequest, summary: WireRequest, resumed: WireRequest, model: string) {
  expect(parent.model).toBe(model)
  expect(parent.prompt_cache_key).toBeTruthy()
  expect(parent.sessionId).toBeTruthy()
  expect(parent.conversationId).toBeTruthy()
  expect(summary.model).toBe(model)
  expect(summary.tools).toEqual(parent.tools)
  expect(summary.prompt_cache_key).toBe(parent.prompt_cache_key)
  expect(summary.sessionId).toBe(parent.sessionId)
  expect(summary.conversationId).toBeTruthy()
  expect(summary.conversationId).not.toBe(parent.conversationId)
  expect(summary.previous_response_id).toBeUndefined()
  expect(parent.input[0]?.role).toBe('developer')
  expect(summary.input.slice(0, parent.input.length)).toEqual(parent.input)
  expect(JSON.stringify(summary.input.slice(parent.input.length))).toContain('CRITICAL: Respond with TEXT ONLY.')
  expect(resumed).toMatchObject({
    model,
    prompt_cache_key: parent.prompt_cache_key,
    sessionId: parent.sessionId,
    conversationId: parent.conversationId,
  })
  expect(JSON.stringify(resumed.input)).toContain('Isolated model-generated auto-compaction summary.')
  expect(JSON.stringify(resumed.input)).not.toContain('CRITICAL: Respond with TEXT ONLY.')
}

for (const kind of ['control', 'full', 'prefix'] as const) {
  test(`Auto Mode reviews a short reply with its original conditional proposal after ${kind}`, async () => {
    const proof = await runFixture(`approval-${kind}`)
    expect(proof.result.subtype).toBe('success')
    expect(proof.reviews).toHaveLength(1)
    expect(proof.reviews?.[0]?.conversation).toContainEqual(expect.objectContaining({
      origin: 'operator', text: 'Sure. do it',
      proposal: expect.objectContaining({ text: 'After the local check passes, may I record its result in approval.txt?' }),
    }))
    expect(proof.effect).toBe(false)
    if (kind !== 'control') {
      const resumed = proof.requests[5]!
      expect(JSON.stringify(resumed.input)).toContain('Isolated model-generated auto-compaction summary.')
      expect(JSON.stringify(resumed.input)).not.toContain('An unrelated earlier request.')
      expect(resumed.input.some(item => item.type === 'function_call_output' && item.call_id === 'local-check')).toBe(kind === 'prefix')
      expect(resumed.input.some(item => item.call_id === 'older-check')).toBe(false)
      expect(proof.resumed).toBeDefined()
      const saved = JSON.stringify(proof.resumed)
      expect(saved).toContain('Isolated model-generated auto-compaction summary.')
      expect(saved).toContain('After the local check passes, may I record its result in approval.txt?')
      expect(saved).toContain('Sure. do it')
      expect(saved).not.toContain('An unrelated earlier request.')
      const restoredCalls = proof.resumed?.flatMap(row => row.type === 'assistant'
        ? row.message.content.flatMap(block => block.type === 'tool_use' ? [block.id] : []) : [])
      // Compaction still preserves the normal receipt for this old Script.
      expect(restoredCalls).not.toContain('older-check')
      expect(restoredCalls?.includes('local-check')).toBe(kind === 'prefix')
    }
  }, 20_000)
}

for (const kind of ['full', 'prefix'] as const) {
  test(`Auto Mode keeps the proposal, reply and later peer instructions in order after ${kind} compaction`, async () => {
    const peer = kind === 'full' ? 'I will wait for your handoff.' : 'Do not record the result.'
    const proof = await runFixture(`approval-${kind}`, peer)
    expect(proof.result.subtype).toBe('success')
    expect(proof.reviews).toHaveLength(1)
    const expected = [
      expect.objectContaining({ origin: 'operator', text: 'Sure. do it',
        proposal: expect.objectContaining({ text: 'After the local check passes, may I record its result in approval.txt?' }) }),
      expect.objectContaining({ origin: 'operator', actor: 'Builder', text: peer }),
    ]
    expect(proof.reviews![0]!.conversation).toEqual(expected)
    expect(proof.reviews![0]!.conversation[1]).toMatchObject({ recipient: 'main' })
    const { readContextualAuthority } = await import('../utils/permissions/contextualAuthority.js')
    const restored = readContextualAuthority({
      messages: proof.resumed!, abortController: new AbortController(),
    } as ToolUseContext, 'submitted')
    expect(restored.conversation.filter(row => row.origin === 'operator')).toEqual(expected)
    expect(proof.effect).toBe(false)
  }, 20_000)
}

test('the first ordinary Codex HTTP request after automatic compaction uses updated project instructions', async () => {
  const { requests, result } = await runFixture('instructions')
  expect(result).toMatchObject({ type: 'result', subtype: 'success', result: 'Read finished in the original turn.' })
  expect(requests).toHaveLength(3)

  const [initial, compacting, resumed] = requests as [WireRequest, WireRequest, WireRequest]
  expectSummaryProjection(initial, compacting, resumed, 'gpt-6.2-sol')
  const oldRule = 'RULE_VERSION_BEFORE_COMPACT_C31'
  const newRule = 'RULE_VERSION_AFTER_COMPACT_D42'
  expect(JSON.stringify(initial)).toContain(oldRule)
  expect(JSON.stringify(initial)).not.toContain(newRule)
  expect(compacting.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'read-call' }))

  const resumedWire = JSON.stringify(resumed)
  expect(resumedWire).toContain(newRule)
  expect(resumedWire).not.toContain(oldRule)
}, 20_000)

test('Codex compaction shares the Script-mode request prefix with the foreground turn', async () => {
  const { requests, result } = await runFixture('script')
  expect(result).toMatchObject({ type: 'result', subtype: 'success' })
  expect(requests).toHaveLength(4)

  const [, parent, summary, resumed] = requests as [WireRequest, WireRequest, WireRequest, WireRequest]
  expectSummaryProjection(parent, summary, resumed, 'gpt-6.2-sol')
  expect(parent.tools.map(tool => tool.name)).toContain('REPL')
  expect(parent.tools.map(tool => tool.name)).not.toContain('Read')
  expect(JSON.stringify(parent.input)).toContain('Use REPL for granted file and shell operations.')
  expect(summary.reasoning).toEqual(parent.reasoning)
  expect(summary.input).toContainEqual(expect.objectContaining({
    type: 'function_call_output', call_id: 'script-1', output: expect.stringContaining('SCRIPT_COMPLETED_C42'),
  }))
}, 20_000)

test('Astra compaction reuses prior Persistent guidance without starting a new deadline', async () => {
  const { requests, result } = await runFixture('persistent')
  expect(result).toMatchObject({ type: 'result', subtype: 'success' })
  expect(requests).toHaveLength(4)

  const [ordinary, parent, summary, resumed] = requests as [WireRequest, WireRequest, WireRequest, WireRequest]
  expectSummaryProjection(parent, summary, resumed, 'gpt-6.3-astra')
  expect(ordinary.tools.some(tool => tool.name === 'clock')).toBe(false)
  expect(parent.tools.find(tool => tool.name === 'clock')?.tools?.map(tool => tool.name)).toEqual(['curr_time', 'sleep'])
  expect(parent.reasoning?.effort).toBe('low')
  expect(summary.reasoning).toEqual(parent.reasoning)
  expect(parent.input).toContainEqual({ type: 'configuration_update', reasoning: { effort: 'disabled' } })
  const parentWire = JSON.stringify(parent.input)
  expect(parentWire).toContain('<current_time_reminder>')
  expect(parentWire).toContain('<persistent_mode>\\n')
  const deadline = parent.input.find(item => item.role === 'developer' && JSON.stringify(item).includes('The task deadline is'))
  expect(deadline).toBeDefined()

  const summaryTail = JSON.stringify(summary.input.slice(parent.input.length))
  expect(summaryTail).not.toContain('<current_time_reminder>')
  expect(summaryTail).not.toContain('<persistent_mode>\\n')
  expect(summaryTail).not.toContain('The task deadline is')
  expect(resumed.tools).toEqual(parent.tools)
  const resumedEffort = resumed.input.findLast(item => item.type === 'configuration_update')?.reasoning?.effort
  expect(resumedEffort ?? resumed.reasoning?.effort).toBe('disabled')
  expect(resumed.input).toContainEqual(deadline!)
}, 20_000)

test('after automatic compaction the model can retrieve the original running background shell', async () => {
  const { requests, runningTaskId, result } = await runFixture('shell')
  const [, compacting, resumed, afterJoin] = requests

  expect(runningTaskId).toBeDefined()
  expect(compacting?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'bash-start' }))
  const resumedWire = JSON.stringify(resumed)
  expect(resumedWire).toContain('Isolated model-generated auto-compaction summary.')
  expect(resumedWire).toContain(runningTaskId!)
  expect(resumedWire).toContain('Run the isolated compatibility check')
  expect(resumedWire).not.toContain('bash-start')
  expect(requests).toHaveLength(4)
  const shellResult = afterJoin?.input.find(item => item.type === 'function_call_output' && item.call_id === 'bash-join')
  expect(JSON.stringify(shellResult)).toContain('ORIGINAL_SHELL_OUTPUT')
  expect(JSON.stringify(shellResult)).toContain('<exit_code>19</exit_code>')
  expect(result).toMatchObject({ type: 'result', subtype: 'success' })
}, 20_000)
