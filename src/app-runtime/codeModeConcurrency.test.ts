import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

async function runScenario(scenario: 'bash' | 'active-failure' | 'read' | 'instructions' | 'hook' | 'worker' | 'named' | 'detached' | 'separate-cells' | 'separate-cells-instructions' | 'next-response' | 'protected-path' | 'auto-read-race' | 'auto-read-foreground' | 'auto-read-overlap' | 'auto-read-final-drain' | 'auto-read-final-drain-policy') {
  const autoRead = scenario.startsWith('auto-read-')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-concurrency-')))
  const workspace = join(root, 'workspace')
  const rg = Bun.which('rg')
  if (!rg) throw new Error('The installed rg binary is required')
  try {
    await mkdir(workspace)
    await mkdir(join(root, 'config'))
    const features = ['--feature=CODE_MODE']
    if (autoRead) features.push('--feature=TRANSCRIPT_CLASSIFIER', '--feature=AUTO_MODE_UPSTREAM_PORT', '--feature=AUTO_MODE_CONTEXTUAL_REVIEW')
    const child = Bun.spawn([process.execPath, ...features, new URL('./codeModeConcurrency.fixture.ts', import.meta.url).pathname], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: `${dirname(rg)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin`, HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
        ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential', CLAUDE_CODE_USE_OPENAI: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY: '2', CLAUDE_CODE_SHELL: '/bin/bash',
        CODE_MODE_TEST_ROOT: root, CODE_MODE_TEST_SCENARIO: scenario,
        ...(autoRead && { NODE_ENV: 'test', CLAUDE_CODE_AUTO_MODE_MODEL: 'claude-sonnet-5-5', CLAUDE_CODE_CONTEXTUAL_AUTO_MODE: 'experimental' }),
      },
    })
    const timer = setTimeout(() => child.kill(), 25_000)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (exit !== 0) throw new Error(`Concurrency fixture failed (${exit}): ${stderr}\n${stdout}`)
    const { trace, transcript, requests, workerRequests, permissionCommands, instruction, unrelatedInstruction, completed, pollOffered, readInstruction, readAdmissions } = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
    const result = completed ?? transcript.find((message: any) => message.toolUseResult?.kind === 'code-mode')?.toolUseResult
    if (scenario !== 'worker') {
      const status = scenario === 'active-failure' || scenario === 'auto-read-final-drain-policy' ? 'failed' : 'completed'
      expect(result?.status, JSON.stringify({ result, trace })).toBe(status)
    }
    if (scenario === 'named') expect(await Bun.file(join(workspace, 'forbidden.txt')).exists()).toBe(false)
    const other = transcript.find((message: any) => message.toolUseResult?.cellId === 'second-cell')?.toolUseResult
    if (scenario === 'separate-cells' || scenario === 'separate-cells-instructions' || scenario === 'next-response') {
      expect(await readFile(join(workspace, 'created.txt'), 'utf8')).toBe('second-marker\n')
    }
    return { result, trace, requests, workerRequests, permissionCommands, instruction, unrelatedInstruction, other, pollOffered, readInstruction, readAdmissions }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

for (const scenario of ['bash', 'detached'] as const) {
  test(`native ${scenario === 'detached' ? 'detached ' : ''}Script Bash searches overlap and a queued write drains them before a later search`, async () => {
    const { result, trace, permissionCommands } = await runScenario(scenario)
    expect(trace.slice(0, 2).sort()).toEqual(['start:definition', 'start:usage'])
    expect(trace.slice(2, 4).sort()).toEqual(['end:definition', 'end:usage'])
    expect(trace.slice(4)).toEqual(['hook:Write', 'start:after-write-marker', 'end:after-write-marker'])
    expect(result.calls.map(({ name, status }: { name: string; status: string }) => [name, status])).toEqual([
      ['Bash', 'completed'], ['Bash', 'completed'], ['Write', 'completed'], ['Bash', 'completed'],
    ])
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0])).toEqual({
      target: 'src/retry\npolicy.ts', callers: ['test/retry policy.test.ts'], later: 'created.txt',
    })
    expect(permissionCommands).toEqual([
      'rg -l -0 -F "function retryPolicy(" src',
      'rg -l -0 -F "retryPolicy(" src test',
    ])
  }, 30_000)
}

test('an uncaught failure identifies the unfinished search and still reports its actual outcome', async () => {
  const { result, trace, requests } = await runScenario('active-failure')
  expect(trace.slice(0, 2).sort()).toEqual(['start:first-marker', 'start:second-marker'])
  expect(trace.slice(2)).toEqual(['end:second-marker', 'end:first-marker'])
  expect(result.calls.map(({ status }: { status: string }) => status)).toEqual(['completed', 'completed'])
  expect(result.error).toContain('BROKEN_WITH_OUTSTANDING_READ')
  const notice = 'Awaiting results at failure: #1 Bash (line 1).'
  expect(result.output).toContain(notice)
  expect(JSON.stringify(requests[1])).toContain(notice)
}, 30_000)

test('a matching Bash hook keeps Script searches serial', async () => {
  const { trace } = await runScenario('hook')
  expect(trace).toEqual([
    'hook:Bash', 'start:definition', 'end:definition',
    'hook:Bash', 'start:usage', 'end:usage',
    'hook:Bash', 'start:after-write-marker', 'end:after-write-marker',
  ])
}, 30_000)

test('a protected ripgrep operand remains denied before execution', async () => {
  const { trace, result, permissionCommands } = await runScenario('protected-path')
  expect(trace).toEqual([])
  expect(permissionCommands).toEqual([])
  expect(result.calls).toMatchObject([{ name: 'Bash', started: false, error: expect.stringContaining('Blocked by permissions') }])
}, 30_000)

test('Script file helpers deliver independent native reads concurrently', async () => {
  const { result, trace } = await runScenario('read')
  expect(trace.slice(0, 2)).toEqual(['start:one.txt', 'start:two.txt'])
  expect(trace.slice(2).sort()).toEqual(['end:one.txt', 'end:two.txt'])
  expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0])).toEqual(['first-marker\n', 'second-marker\n'])
}, 30_000)

test.each(['auto-read-foreground', 'auto-read-race', 'auto-read-overlap', 'auto-read-final-drain'] as const)(
  'Auto Script preserves native Reads with Poll available (%s)', async scenario => {
    const { result, trace, requests, permissionCommands, pollOffered, readInstruction, readAdmissions } = await runScenario(scenario)
    expect(pollOffered).toBe(true)
    expect(readAdmissions).toEqual([['auto', 'experimental'], ['auto', 'experimental']])
    expect(permissionCommands).toEqual([])
    expect(result.calls.map(({ name, status, started }: any) => [name, status, started])).toEqual([
      ['Read', 'completed', true], ['Read', 'completed', true],
    ])
    expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0])).toEqual(['first-marker\n', 'second-marker\n'])
    if (scenario === 'auto-read-overlap') {
      expect(trace.slice(0, 5)).toEqual(['start:one.txt', 'validate:two.txt', 'validated:two.txt', 'pre-hook:two.txt', 'start:two.txt'])
    } else if (scenario === 'auto-read-final-drain') {
      expect(trace).toEqual([
        'start:one.txt', 'validate:two.txt', 'validated:two.txt', 'pre-hook:two.txt', 'verify:two.txt',
        'bookkept:one.txt', 'end:one.txt', 'reverify:two.txt', 'start:two.txt', 'end:two.txt',
      ])
    } else {
      const boundary = scenario === 'auto-read-race' ? ['end:one.txt', 'pre-hook:two.txt'] : ['pre-hook:two.txt', 'end:one.txt']
      expect(trace).toEqual([
        'start:one.txt', 'validate:two.txt', 'bookkept:one.txt', 'validated:two.txt', ...boundary, 'start:two.txt', 'end:two.txt',
      ])
      expect(JSON.stringify(requests[0])).not.toContain(readInstruction)
      expect(JSON.stringify(requests[1]).split(readInstruction)).toHaveLength(2)
    }
  }, 30_000,
)

test('an Auto Script Read waiting for final overlap to drain is not started if permissions change', async () => {
  const { result, trace, pollOffered, readAdmissions } = await runScenario('auto-read-final-drain-policy')
  expect(pollOffered).toBe(true)
  expect(readAdmissions).toEqual([['auto', 'experimental']])
  expect(trace).toEqual([
    'start:one.txt', 'validate:two.txt', 'validated:two.txt', 'pre-hook:two.txt', 'verify:two.txt',
    'bookkept:one.txt', 'policy:changed', 'end:one.txt', 'reverify:two.txt',
  ])
  expect(result.calls).toMatchObject([
    { name: 'Read', status: 'completed', started: true },
    { name: 'Read', status: 'failed', started: false, error: expect.stringContaining('Tool permissions changed during preparation') },
  ])
}, 30_000)

test('named Script tools use native grants, discovery schemas, and structured results', async () => {
  const { result } = await runScenario('named')
  const output = JSON.parse(result.output.split('\n\n[Code Mode]')[0])
  expect(output.names).toContain('Read')
  expect(output.names).not.toContain('Write')
  expect(output.found[0]).toMatchObject({ name: 'Read', input: expect.stringContaining('file_path: string') })
  expect(output.described).toContain('file_path')
  expect(output.denied).toHaveProperty('error')
  expect(output.write).toBe('undefined')
  expect(output.values).toEqual(['first-marker\n', 'second-marker\n'])
  expect(output.invalid.error).toContain('file_path')
  expect(output.refused).toBe(true)
}, 30_000)

test('a read-only worker overlaps its Reads without inheriting the main session hook or shell grant', async () => {
  const { trace, workerRequests } = await runScenario('worker')
  expect(trace.slice(0, 2)).toEqual(['start:one.txt', 'start:two.txt'])
  expect(trace.slice(2).sort()).toEqual(['end:one.txt', 'end:two.txt'])
  expect(workerRequests).toHaveLength(2)
  const result = workerRequests[1].flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    .find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'worker-cell')
  expect(result?.is_error).toBeFalsy()
  expect(JSON.stringify(result?.content)).toContain('first-marker')
  expect(JSON.stringify(result?.content)).toContain('second-marker')
  expect(JSON.stringify(result?.content)).toContain('undefined')
}, 30_000)

test('native Bash preflight discovers instructions for a bare ripgrep directory operand', async () => {
  const { result, trace, requests, instruction, unrelatedInstruction } = await runScenario('instructions')
  expect(trace).toEqual(['start:definition', 'end:definition'])
  expect(JSON.parse(result.output.split('\n\n[Code Mode]')[0])).toEqual(['src/retry\npolicy.ts'])
  expect(JSON.stringify(requests[0])).not.toContain(instruction)
  expect(JSON.stringify(requests[1]).split(instruction)).toHaveLength(2)
  expect(JSON.stringify(requests[1])).not.toContain(unrelatedInstruction)
}, 30_000)

test.each(['separate-cells', 'next-response'] as const)(
  'a second Script overlaps native reads and waits for every reader before Write (%s)', async scenario => {
    const { trace, result, other } = await runScenario(scenario)
    expect(trace).toEqual(['start:one.txt', 'start:two.txt', 'end:two.txt', 'end:one.txt', 'write'])
    expect(result.cellId).toBe('cell')
    expect(result.output).toContain('first-marker')
    expect(result.output).not.toContain('second-marker')
    expect(result.calls.map((call: any) => call.name)).toEqual(['Read'])
    expect(other).toMatchObject({ cellId: 'second-cell', status: 'completed', generation: result.generation })
    expect(other.output).toContain('second-marker')
    expect(other.calls.map((call: any) => call.name)).toEqual(['Read', 'Write'])
    expect(other.changedFiles.map((change: any) => change.path.split('/').at(-1))).toEqual(['created.txt'])
  }, 30_000,
)

test('a second Script drains another cell’s active read when preflight discovers nested instructions', async () => {
  const { trace, result, other, requests, readInstruction } = await runScenario('separate-cells-instructions')
  expect(trace).toEqual(['start:one.txt', 'end:one.txt', 'start:two.txt', 'end:two.txt', 'write'])
  expect(result.cellId).toBe('cell')
  expect(other).toMatchObject({ cellId: 'second-cell', status: 'completed', generation: result.generation })
  expect(other.calls.map(({ name, status, started }: any) => [name, status, started])).toEqual([
    ['Read', 'completed', true], ['Write', 'completed', true],
  ])
  expect(JSON.stringify(requests[1])).toContain(readInstruction)
}, 30_000)
