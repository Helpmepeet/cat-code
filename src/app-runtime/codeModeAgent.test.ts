import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function runScenario(scenario: 'sync' | 'async' | 'async-direct' | 'async-poll' | 'async-poll-input' | 'resume' | 'cancel' | 'fork' | 'remote' | 'team' | 'verification-resume') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-agent-')))
  const workspace = join(root, 'workspace')
  try {
    await mkdir(workspace)
    await mkdir(join(root, 'config'))
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', new URL('./codeModeAgent.fixture.ts', import.meta.url).pathname], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
        ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential', CLAUDE_CODE_USE_OPENAI: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_TEST_ROOT: root, CODE_MODE_TEST_SCENARIO: scenario,
        ...(scenario === 'team' ? { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } : {}),
      },
    })
    const timer = setTimeout(() => child.kill(), 25_000)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (exit !== 0) throw new Error(`Agent fixture failed (${exit}): ${stderr}\n${stdout}`)
    const evidence = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
    const result = evidence.transcript.find((message: any) => message.toolUseResult?.kind === 'code-mode')?.toolUseResult
    const toolName = scenario === 'verification-resume' ? 'ResumeAgent' : 'Agent'
    const virtual = evidence.transcript.find((message: any) => message.isVirtual &&
      message.type === 'assistant' && message.message.content[0]?.name === toolName)
    if (scenario === 'fork' || scenario === 'remote' || scenario === 'team') {
      expect(evidence.spawned).toEqual([])
      expect(evidence.workerRequests).toEqual([])
    } else {
      expect(evidence.spawned).toHaveLength(scenario === 'resume' ? 2 : 1)
      expect(evidence.spawned[0]).toMatchObject({
        agentType: scenario === 'verification-resume' ? 'verification' : 'Explore',
        toolUseId: virtual?.message.content[0]?.id,
        script: { cellId: virtual?.codeMode.cellId, generation: virtual?.codeMode.generation },
      })
      expect(virtual?.codeMode.cellId).toBe('main-0')
      expect(virtual?.codeMode.generation).toBeDefined()
    }
    return { ...evidence, result }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('a recorded verifier can resume and read with Script without gaining project edit tools', async () => {
  const evidence = await runScenario('verification-resume')
  expect(evidence.result.calls[0]).toMatchObject({ name: 'ResumeAgent', status: 'completed' })
  expect(evidence.spawned[0].agentId).toBe('a0123456789abcdef')
  expect(evidence.finishedBeforeParent).toBe(false)
  expect(evidence.workerRequests).toHaveLength(2)
  expect(evidence.workerToolNames[0]).toContain('REPL')
  const result = evidence.workerRequests[1]
    .flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    .find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'worker-0')
  expect(result?.is_error).toBeFalsy()
  const selected = JSON.parse(result.content.split('\n\n[Code Mode]')[0])
  expect(selected.text).toBe('isolated worker text')
  expect(selected.names).toContain('Read')
  expect(selected.names).toContain('Bash')
  for (const name of ['Edit', 'apply_patch', 'Write', 'NotebookEdit', 'ask_parent_session']) {
    expect(selected.names).not.toContain(name)
    expect(evidence.workerToolNames[0]).not.toContain(name)
  }
}, 30_000)

test('worker Poll wakes for its own Script without waiting for sidechain shutdown', async () => {
  const evidence = await runScenario('async-poll')
  expect(evidence.workerRequests, JSON.stringify(evidence.workerFrames)).toHaveLength(3)
  expect(evidence.workerToolNames[1]).toContain('Poll')
  const request = evidence.workerRequests[2]
  const poll = request.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    .find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'worker-1')
  expect(JSON.parse(poll.content.split('\n\n<system-reminder>')[0])).toEqual({ reason: 'script_completed', pending: [] })
  expect(JSON.stringify(request).split('isolated worker text')).toHaveLength(2)
  expect(JSON.stringify(evidence.requests)).not.toContain('isolated worker text')
}, 30_000)

test('worker Poll wakes for an accepted instruction before its pending Script completes', async () => {
  const evidence = await runScenario('async-poll-input')
  expect(evidence.workerRequests).toHaveLength(3)
  const request = evidence.workerRequests[2]
  const poll = request.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    .find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'worker-1')
  expect(JSON.parse(poll.content.split('\n\n<system-reminder>')[0])).toMatchObject({
    reason: 'input',
    pending: [expect.objectContaining({ phase: 'executing' })],
  })
  expect(JSON.stringify(request).split(evidence.workerInput)).toHaveLength(2)
  expect(JSON.stringify(request)).not.toContain('isolated worker text')
}, 30_000)

test('Script can resume a worker immediately after its foreground launch returns', async () => {
  const evidence = await runScenario('resume')
  expect(evidence.workerRequests).toHaveLength(2)
  expect(JSON.stringify(evidence.workerRequests[1])).toContain('Resume this isolated worker.')
  const resume = evidence.transcript.find((entry: any) => entry.toolUseResult?.kind === 'code-mode' &&
    entry.toolUseResult?.cellId === 'main-1')?.toolUseResult
  expect(resume.calls[0]).toMatchObject({ name: 'ResumeAgent', result: { data: { success: true } } })
  expect(evidence.spawned[1]).toMatchObject({
    agentId: evidence.spawned[0].agentId,
    toolUseId: resume.calls[0].toolUseId,
    script: { cellId: 'main-1', generation: resume.generation },
  })
  expect(evidence.workerFrames.some((frame: any) => frame.parent_tool_use_id === evidence.spawned[1].toolUseId)).toBe(true)
}, 30_000)

for (const scenario of ['sync', 'async', 'async-direct'] as const) {
  test(`Script ${scenario} Agent uses a separate real worker and binds its durable receipt`, async () => {
    const evidence = await runScenario(scenario)
    expect(evidence.result?.status, JSON.stringify(evidence.result)).toBe('completed')
    expect(evidence.result.calls[0]).toMatchObject({ name: 'Agent', status: 'completed' })
    const output = JSON.parse(evidence.result.output.split('\n\n[Code Mode]')[0])
    expect(output.worker).toBe(evidence.spawned[0].agentId)
    expect(evidence.finishedBeforeParent).toBe(scenario === 'sync')
    expect(output.status).toBe(scenario === 'sync' ? 'completed' : 'async_launched')
    expect(evidence.workerRequests, JSON.stringify(evidence.workerFrames)).toHaveLength(2)
    const workerResult = evidence.workerRequests[1].flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
      .find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'worker-0')
    expect(workerResult?.is_error).toBeFalsy()
    if (scenario !== 'async-direct') {
      const selected = JSON.parse(workerResult.content.split('\n\n[Code Mode]')[0])
      expect(selected).toEqual({ parent: 'undefined', names: ['Read'], text: 'isolated worker text' })
    } else {
      expect(workerResult.content).toContain('isolated worker text')
      expect(evidence.workerToolNames[0]).toEqual(['Read'])
    }
    expect(evidence.workerFrames.some((frame: any) => frame.parent_tool_use_id === evidence.spawned[0].toolUseId)).toBe(true)
    expect(evidence.permissionRequests).toHaveLength(scenario === 'sync' ? 1 : 0)
    if (scenario === 'sync') expect(evidence.permissionRequests[0].request.agent_id).toBe(output.worker)
  }, 30_000)
}

test('stopping a Script settles its synchronous worker waiting for authorization', async () => {
  const evidence = await runScenario('cancel')
  expect(evidence.permissionRequests).toHaveLength(1)
  expect(evidence.workerRequests).toHaveLength(1)
  expect(evidence.abort.status).toBe('aborted')
  expect(evidence.terminal).toContainEqual(expect.objectContaining({
    agentId: evidence.spawned[0].agentId,
    toolUseId: evidence.spawned[0].toolUseId,
  }))
}, 30_000)

for (const [scenario, message] of [
  ['fork', 'Specify subagent_type'],
  ['remote', 'Launch remote workers with the standalone Agent tool'],
  ['team', 'Launch team members with the standalone Agent tool'],
] as const) {
  test(`Script Agent refuses the effective ${scenario} launch before starting a worker`, async () => {
    const evidence = await runScenario(scenario)
    const output = JSON.parse(evidence.result.output.split('\n\n[Code Mode]')[0])
    expect(output.error).toContain(message)
  }, 30_000)
}
