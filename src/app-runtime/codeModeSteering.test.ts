import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scenarios = [
  'active', 'already-pending', 'queued', 'notification-first', 'human-wait',
  'explicit-foreground', 'capacity', 'ineligible', 'cancel',
  'stop-before-transfer', 'output-review',
] as const

async function runScenario(scenario: typeof scenarios[number]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-steering-')))
  try {
    const workspace = join(root, 'workspace')
    const config = join(root, 'config')
    await Promise.all([mkdir(workspace), mkdir(config)])
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', '--feature=TRANSCRIPT_CLASSIFIER',
      ...(scenario === 'queued' ? ['--feature=AUTO_MODE_CONTEXTUAL_REVIEW'] : []),
      new URL('./codeModeSteering.fixture.ts', import.meta.url).pathname], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config, ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential',
        CLAUDE_CODE_USE_OPENAI: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_STEERING_ROOT: root, CODE_MODE_STEERING_SCENARIO: scenario,
        ...(scenario === 'queued' && { CLAUDE_CODE_AUTO_MODE_MODEL: 'claude-sonnet-4-5' }),
      },
    })
    const timeout = setTimeout(() => child.kill(), 15_000)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timeout))
    if (exit !== 0) throw new Error(`Steering fixture failed (${exit}): ${stderr}\n${stdout}`)
    return JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test.each([...scenarios])('a Script responds to eligible input using its original run (%s)', async scenario => {
  const result = await runScenario(scenario)
  const queued = scenario === 'queued'
  const stopBeforeTransfer = scenario === 'stop-before-transfer'
  const inline = ['explicit-foreground', 'capacity', 'ineligible', 'output-review'].includes(scenario) || stopBeforeTransfer
  const cancelled = scenario === 'cancel' || stopBeforeTransfer
  const expectedTasks = inline ? 0 : queued ? 2 : 1
  expect(result.beforeRelease.requests).toBe(inline ? 1 : 2)
  expect(result.beforeRelease.tasks).toBe(expectedTasks)
  expect(result.beforeRelease.effects).toBe('x')
  if (scenario === 'human-wait') expect(result.beforeApproval).toEqual({ tasks: 0, requests: 1 })
  expect(result.requests).toHaveLength(stopBeforeTransfer ? 1 : 2)
  if (stopBeforeTransfer) {
    expect(result.remainingQueue).toContainEqual(expect.objectContaining({ value: result.inputText }))
    expect(result.effects).toBe('x')
    expect(result.taskIds).toEqual([])
    return
  }
  const nextInput = JSON.stringify(result.requests[1].messages)
  if (scenario === 'ineligible') {
    expect(nextInput).not.toContain('Worker input fixture')
    expect(nextInput).not.toContain('/help')
  } else {
    expect(nextInput.split(result.inputText)).toHaveLength(2)
  }
  expect(result.taskIds).toHaveLength(expectedTasks)
  expect(result.effects).toBe(cancelled ? 'x' : 'xy')
  for (const [rows, key] of [[result.events, 'tool_use_result'], [result.records, 'toolUseResult']] as const) {
    const cells = rows.map((row: any) => row[key]).filter((value: any) => value?.kind === 'code-mode')
    const first = cells.filter((cell: any) => cell.cellId === 'steered-first')
    expect(first.map((cell: any) => cell.status)).toEqual([
      ...(inline ? [] : ['running']), cancelled ? 'cancelled' : 'completed',
    ])
    if (inline) expect(first[0].taskId).toBeUndefined()
    else {
      expect(first[0].taskId).toBeTruthy()
      expect(first[1].taskId).toBe(first[0].taskId)
      expect(first[1].generation).toBe(first[0].generation)
    }
    if (queued) {
      const second = cells.filter((cell: any) => cell.cellId === 'steered-second')
      expect(second.map((cell: any) => cell.status)).toEqual(['running', 'completed'])
      expect(second[0].output).toContain('queued')
      expect(second[1].taskId).toBe(second[0].taskId)
      expect(second[1].output).toContain('SECOND_DONE')
    }
    const audit = rows.filter((row: any) => row[key]?.kind === 'code-mode' || row.codeMode || row.code_mode)
    expect(new Set(audit.map((row: any) => row.uuid)).size).toBe(audit.length)
  }
}, 20_000)
