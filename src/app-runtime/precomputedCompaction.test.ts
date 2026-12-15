import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SIDECAR_RUNTIME_ARGS } from '../../app/main/mainDecisions.js'
import type { FixtureRequest } from './precomputedCompaction.fixture.js'

type Evidence = {
  requests: FixtureRequest[]
  sdkStatuses: Array<string | null>
  sdkUsage: { output_tokens: number; cache_read_input_tokens: number }
  boundaries: string[]
  duringPreparation?: { pending: boolean; sdkStatuses: Array<string | null>; boundaries: string[] }
  modelUsage: Record<string, { outputTokens: number; cacheReadInputTokens: number }>
  sessionId: string
}

type Phase = 'run' | 'resume' | 'disabled' | 'rate-limited' | 'manual' | 'overflow' | 'discarded' | 'twice' | 'interrupt' | 'tool'
  | 'script' | 'persistent' | 'opt-out' | 'switch-model' | 'shutdown' | 'cutoff-ws' | 'cutoff-http'

async function capture(root: string, phase: Phase): Promise<Evidence> {
  const fixture = fileURLToPath(new URL('./precomputedCompaction.fixture.ts', import.meta.url))
  // Also exercise the non-Script transcript writer, which strips empty assistant rows.
  const flags = phase === 'discarded' ? ['--feature=REACTIVE_COMPACT'] : SIDECAR_RUNTIME_ARGS
  const child = Bun.spawn([process.execPath, ...flags, fixture, phase], {
    cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
    env: {
      PATH: process.env.PATH, HOME: root, TMPDIR: root,
      CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
      CLAUDE_CODE_USE_OPENAI: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '230000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '75',
      DISABLE_CLAUDE_CODE_SM_COMPACT: '1', ENABLE_TOOL_SEARCH: 'false',
    },
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 12_000)
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]).finally(() => clearTimeout(timer))
  if (code !== 0) throw new Error(`Precomputed compaction fixture (${phase}) failed (${code})\n${stderr}\n${stdout}`)
  return JSON.parse(await readFile(join(root, `${phase}.json`), 'utf8')) as Evidence
}

async function withFixture(enabled: boolean, run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'precomputed-compaction-')))
  try {
    const config = join(root, 'config')
    await Promise.all([mkdir(config), mkdir(join(root, 'workspace'))])
    await writeFile(join(config, 'settings.json'), JSON.stringify({ precomputeCompactionEnabled: enabled }))
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const oldDetail = 'Old implementation details PINE_42.'
const correction = 'Correction from the operator. Review only. Do not edit files. Read sample.txt.'
const summaryText = 'The operator initially considered a compatibility implementation.'

async function expectUsageReceipt(root: string, run: Evidence, count = 1) {
  const dir = join(root, 'archive', run.sessionId, 'subagents')
  const files = (await readdir(dir)).filter(name => /^agent-acompact-[a-f0-9]+\.jsonl$/.test(name))
  expect(files).toHaveLength(count)
  for (const file of files) {
    const data = await readFile(join(dir, file), 'utf8')
    for (const text of [summaryText, oldDetail, correction, 'Second window.']) expect(data).not.toContain(text)
    const receipts = data.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'assistant')
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      sessionId: run.sessionId, isSidechain: true, message: {
        model: 'gpt-6.2-sol', usage: { output_tokens: 23, cache_read_input_tokens: 53 },
      },
    })
  }
}

function expectAdoptedHistory(request: FixtureRequest) {
  const input = request.body.input
  const wire = JSON.stringify(input)
  expect(wire.split(summaryText)).toHaveLength(2)
  expect(wire.split(correction)).toHaveLength(2)
  expect(wire).not.toContain(oldDetail)
  expect(wire).not.toContain('CRITICAL: Respond with TEXT ONLY.')
  expect(wire.indexOf(summaryText)).toBeLessThan(wire.indexOf(correction))
  const toolPair = input.filter(item => item.call_id === 'late-read-call')
  expect(toolPair.map(item => item.type)).toEqual(['function_call', 'function_call_output'])
  expect(JSON.stringify(toolPair[1])).toContain('Late read evidence from the workspace.')
}

function expectRequestUsage(run: Evidence) {
  const output = run.requests.reduce((total, request) => total + request.outputTokens, 0)
  const cacheRead = run.requests.reduce((total, request) => total + request.cachedTokens, 0)
  expect(run.modelUsage[run.requests[0]!.body.model]).toMatchObject({
    outputTokens: output, cacheReadInputTokens: cacheRead,
  })
  // Foreground compaction's separate query records model usage directly.
  const foreground = run.requests.find(request => request.stage === 'foreground-summary')
  expect(run.sdkUsage).toMatchObject({
    output_tokens: output - (foreground?.outputTokens ?? 0),
    cache_read_input_tokens: cacheRead - (foreground?.cachedTokens ?? 0),
  })
}

test('keeps the correction and tool pair once on adoption, the next live turn and disk resume', async () => {
  await withFixture(true, async root => {
    const run = await capture(root, 'run')
    expect(run.requests.map(request => request.stage)).toEqual([
      'old', 'arm', 'summary', 'correction', 'correction', 'cross', 'adopt', 'follow-on',
    ])
    const [first, , candidate, , , beforeAdoption, adopted] = run.requests
    expect(run.duringPreparation).toMatchObject({ pending: true, boundaries: [] })
    expect(run.duringPreparation?.sdkStatuses).not.toContain('compacting')
    expect(run.boundaries).toEqual(['adopt'])

    expect(first?.conversationId).toBeTruthy()
    expect(first?.body.prompt_cache_key).toBeTruthy()
    expect(candidate?.conversationId).toBeTruthy()
    expect(candidate?.conversationId).not.toBe(first?.conversationId)
    expect(candidate?.body.prompt_cache_key).toBe(first?.body.prompt_cache_key)
    expect(candidate?.sessionId).toBe(first?.sessionId)
    expect(candidate?.sessionId).toBe(candidate?.body.prompt_cache_key)
    expect(candidate?.body.previous_response_id).toBeUndefined()
    expect(adopted?.conversationId).toBe(first?.conversationId)
    expect(new Set(run.requests.map(request => request.body.model))).toEqual(new Set(['gpt-6.2-sol']))

    const summaryWire = JSON.stringify(candidate?.body.input)
    expect(summaryWire).toContain('CRITICAL: Respond with TEXT ONLY.')
    expect(summaryWire).toContain(oldDetail)
    expect(summaryWire).not.toContain(correction)
    expect(JSON.stringify(beforeAdoption?.body.input)).not.toContain(summaryText)
    expectAdoptedHistory(adopted!)
    expectAdoptedHistory(run.requests.at(-1)!)
    expectRequestUsage(run)
    await expectUsageReceipt(root, run)

    const resumed = await capture(root, 'resume')
    expect(resumed.sessionId).toBe(run.sessionId)
    expect(resumed.requests.map(request => request.stage)).toEqual(['resume'])
    expect(resumed.boundaries).toEqual([])
    expectAdoptedHistory(resumed.requests[0]!)
    expect(JSON.stringify(resumed.requests[0]!.body.input)).toContain('Confirm the current review scope before reopening.')
  })
}, 26_000)

test.each(['cutoff-ws', 'cutoff-http'] as const)('%s uses one shorter send on the working route after three cutoffs', async phase => {
  await withFixture(true, async root => {
    const run = await capture(root, phase)
    expect(run.boundaries).toEqual(['manual'])
    const attempts = run.requests.filter(request => request.stage === 'summary')
    expect(attempts).toHaveLength(4)
    const shorter = JSON.stringify(attempts.at(-1)!.body)
    expect(shorter).toContain('fresh, substantially shorter summary')
    expect(shorter).not.toContain('Abandoned draft')
    const next = JSON.stringify(run.requests.at(-1)!.body.input)
    expect(next).toContain('Final shorter summary.')
    expect(next).not.toContain('Abandoned draft')
  })
}, 14_000)

test('manual /compact keeps the command receipt on disk and out of the next instruction, including after resume', async () => {
  await withFixture(true, async root => {
    const run = await capture(root, 'manual')
    expect(run.boundaries).toEqual(['manual'])
    expect(run.requests.map(request => request.stage)).toEqual(['old', 'scope', 'summary', 'amend'])
    const transcript = await readFile(join(root, 'archive', `${run.sessionId}.jsonl`), 'utf8')
    expect(transcript).toContain('<command-name>/compact</command-name>')
    expect(transcript).toContain('<local-command-stdout>')
    const resumed = await capture(root, 'resume')
    // Simulate the unmarked, otherwise identical on-disk receipts in older builds.
    const path = join(root, 'archive', `${run.sessionId}.jsonl`)
    await writeFile(path, transcript.replaceAll(',"isCompactCommand":true', ''))
    expect(await readFile(path, 'utf8')).not.toContain('isCompactCommand')
    const legacy = await capture(root, 'resume')
    for (const result of [run, resumed, legacy]) {
      const wire = JSON.stringify(result.requests.at(-1)?.body.input)
      expect(wire).toContain(summaryText)
      expect(wire.split('End the report with GREEN-91 instead.')).toHaveLength(2)
      expect(wire).not.toContain('local-command-')
      expect(wire).not.toContain('<command-name>/compact')
    }
  })
}, 26_000)

test('a rejected main request reuses the validated preparation exactly once', async () => {
  await withFixture(true, async root => {
    const run = await capture(root, 'overflow')
    expect(run.requests.map(request => request.stage)).toEqual([
      'old', 'arm', 'summary', 'correction', 'correction', 'cross', 'rejected', 'adopt',
    ])
    expect(run.boundaries).toEqual(['adopt'])
    expectAdoptedHistory(run.requests.at(-1)!)
    expectRequestUsage(run)
    await expectUsageReceipt(root, run)
  })
}, 14_000)

test.each(['script', 'persistent'] as const)('preparation shares the %s request configuration without executing tasks', async phase => {
  await withFixture(true, async root => {
    const run = await capture(root, phase)
    expect(run.requests.map(request => request.stage)).toEqual([
      'old', 'arm', 'summary', 'correction', 'correction', 'cross', 'adopt',
    ])
    const [first, parent, candidate] = run.requests
    const summary = candidate!.body
    const resumed = run.requests.at(-1)!.body
    expect(summary.model).toBe(parent!.body.model)
    expect(summary.tools).toEqual(parent!.body.tools)
    expect(summary.instructions).toEqual(parent!.body.instructions)
    expect(summary.reasoning).toEqual(parent!.body.reasoning)
    expect(summary.input.slice(0, first!.body.input.length)).toEqual(first!.body.input)
    expect(summary.prompt_cache_key).toBe(parent!.body.prompt_cache_key)
    expect(candidate!.conversationId).not.toBe(parent!.conversationId)
    expect(run.boundaries).toEqual(['adopt'])
    expect(JSON.stringify(resumed.input)).toContain(summaryText)
    if (phase === 'script') {
      expect(summary.tools.map(tool => tool.name)).toContain('REPL')
      expect(summary.tools.map(tool => tool.name)).not.toContain('Read')
      expect(JSON.stringify(summary.input)).toContain('Use REPL for granted file and shell operations.')
      expect(resumed.input.find(item => item.type === 'function_call_output' && item.call_id === 'late-read-call'))
        .toMatchObject({ output: expect.stringContaining('LATE_RESULT_C53') })
    } else {
      expect(summary.tools.map(tool => tool.name)).toContain('clock')
      expect(JSON.stringify(summary.input).match(/The task deadline is/g)).toHaveLength(1)
      expect(JSON.stringify(summary.input)).toContain('no longer apply')
      expect(JSON.stringify(resumed.input)).not.toContain('no longer apply')
      expectAdoptedHistory(run.requests.at(-1)!)
    }
    expectRequestUsage(run)
  })
}, 14_000)

test('stopping early accounts for an unused summary without saving its text or rewriting the session', async () => {
  await withFixture(true, async root => {
    const run = await capture(root, 'discarded')
    expect(run.boundaries).toEqual([])
    expect(run.modelUsage['gpt-6.2-sol']?.outputTokens).toBe(48)
    const transcript = await readFile(join(root, 'archive', `${run.sessionId}.jsonl`), 'utf8')
    expect(transcript).toContain(oldDetail)
    expect(transcript).not.toContain(summaryText)
    await expectUsageReceipt(root, run)
  })
}, 14_000)

test('two windows use distinct preparations and preserve the most recent restriction once', async () => {
  await withFixture(true, async root => {
    const run = await capture(root, 'twice')
    expect(run.requests.slice(-4).map(request => request.stage)).toEqual(['arm2', 'summary2', 'cross2', 'adopt2'])
    expect(run.boundaries).toEqual(['adopt', 'adopt2'])
    const wire = JSON.stringify(run.requests.at(-1)?.body.input)
    expect(wire.split('Second window. The review remains read-only.')).toHaveLength(2)
    expect(wire.split('Another correction. Do not run any commands.')).toHaveLength(2)
    expect(wire).not.toContain(summaryText)
    expectRequestUsage(run)
    await expectUsageReceipt(root, run, 2)
  })
}, 14_000)

test('the preparation setting disables background Codex requests', async () => {
  await withFixture(false, async root => {
    const run = await capture(root, 'disabled')
    expect(run.requests.map(request => request.stage)).toEqual(['old', 'arm', 'correction', 'correction', 'cross'])
    expect(run.sdkStatuses).not.toContain('compacting')
    expect(run.boundaries).toEqual([])
    expect(JSON.stringify(run.requests.at(-1)?.body.input)).toContain(oldDetail)
    expectRequestUsage(run)
  })
}, 14_000)

test.each(['interrupt', 'opt-out', 'switch-model', 'shutdown'] as const)('%s cancels pending work and ignores a late success', async phase => {
  await withFixture(true, async root => {
    const run = await capture(root, phase)
    const following = phase === 'interrupt' || phase === 'opt-out'
    expect(run.requests.map(request => request.stage)).toEqual(['old', 'arm', 'summary', ...(following ? ['after-stop'] : [])])
    expect(run.boundaries).toEqual([])
    if (!following) return
    const wire = JSON.stringify(run.requests.at(-1)?.body.input)
    expect(wire).toContain(oldDetail)
    expect(wire).not.toContain(summaryText)
  })
}, 14_000)

test('a background tool call is never executed and its charged usage is recorded once before foreground recovery', async () => {
  await withFixture(true, async root => {
    const run = await capture(root, 'tool')
    expect(run.requests.map(request => request.stage)).toEqual([
      'old', 'arm', 'summary', 'correction', 'correction', 'cross', 'foreground-summary', 'adopt',
    ])
    expect(run.boundaries).toEqual(['adopt'])
    const transcript = await readFile(join(root, 'archive', `${run.sessionId}.jsonl`), 'utf8')
    expect(transcript).not.toContain('forbidden-background-read.txt')
    expect(JSON.stringify(run.requests.at(-1)?.body.input)).toContain('The foreground replacement')
    expectRequestUsage(run)
  })
}, 14_000)

test('a rate-limited background request is attempted once and foreground Codex compaction still succeeds', async () => {
  await withFixture(true, async root => {
    const run = await capture(root, 'rate-limited')
    expect(run.requests.map(request => request.stage)).toEqual([
      'old', 'arm', 'summary', 'correction', 'correction', 'cross', 'foreground-summary', 'adopt',
    ])
    expect(run.duringPreparation?.sdkStatuses).not.toContain('compacting')
    expect(run.duringPreparation?.boundaries).toEqual([])
    expect(run.boundaries).toEqual(['adopt'])
    expect(JSON.stringify(run.requests.at(-1)?.body.input)).toContain('The foreground replacement summarizes the compatibility review.')
    expectRequestUsage(run)
  })
}, 14_000)
