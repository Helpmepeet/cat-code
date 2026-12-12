import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Scenario = 'bypass' | 'auto' | 'auto-permission' | 'stream-open' | 'stop' | 'quick' | 'explicit-foreground' | 'accept-edits' | 'default' | 'no-poll' | 'denied-poll' | 'direct-tools'

async function runScenario(scenario: Scenario) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-handoff-')))
  try {
    const workspace = join(root, 'workspace')
    const config = join(root, 'config')
    await Promise.all([mkdir(workspace), mkdir(config)])
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', '--feature=TRANSCRIPT_CLASSIFIER',
      new URL('./codeModeHandoff.fixture.ts', import.meta.url).pathname], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config, ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential',
        CLAUDE_CODE_USE_OPENAI: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_HANDOFF_ROOT: root, CODE_MODE_HANDOFF_SCENARIO: scenario,
      },
    })
    const timeout = setTimeout(() => child.kill(), 15_000)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timeout))
    if (exit !== 0) throw new Error(`Handoff fixture failed (${exit}): ${stderr}\n${stdout}`)
    return JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const audit = (records: any[], sdk: boolean) => records.flatMap(record => {
  const result = sdk ? record.tool_use_result : record.toolUseResult
  return result?.kind === 'code-mode' && result.cellId === 'handoff-script' ? [result] : []
})

function childRows(records: any[], sdk: boolean) {
  return records.flatMap((row, index) => {
    const metadata = sdk ? row.code_mode : row.codeMode
    if (metadata?.cellId !== 'handoff-script') return []
    return (Array.isArray(row.message?.content) ? row.message.content : []).flatMap((block: any) => {
      const identity = { uuid: row.uuid, index, generation: metadata.generation }
      if (block.type === 'tool_use') return [{ ...identity, id: block.id, phase: 'start' }]
      if (block.type === 'tool_result') return [{ ...identity, id: block.tool_use_id, phase: 'finish' }]
      return []
    })
  })
}

test.each(['bypass', 'auto'] as const)('slow %s Script hands off exactly once and Poll receives only the reviewed outcome', async scenario => {
  const result = await runScenario(scenario)
  expect(result.permissionRequests).toEqual([])
  expect(result.effects).toBe('x')
  expect(result.reviews).toBe('x')
  expect(result.requestsBeforeRelease).toBe(1)
  expect(result.requestsBeforeReviewRelease).toBe(1)
  expect(result.requests).toHaveLength(2)
  expect(result.requests[0].tools.map((tool: { name: string }) => tool.name)).toContain('Poll')
  expect(result.taskIds).toHaveLength(1)
  const saved = audit(result.records, false)
  const live = audit(result.events, true)
  for (const receipts of [saved, live]) {
    expect(receipts.map(receipt => receipt.status)).toEqual(['running', 'completed'])
    expect(receipts[0].taskId).toBe(result.taskIds[0])
    expect(receipts[1].taskId).toBe(result.taskIds[0])
    expect(receipts[1].generation).toBe(receipts[0].generation)
    expect(receipts[1].calls.map((call: any) => call.name)).toEqual(['Read', 'Bash', 'Read'])
  }
  expect(saved[1].output).toContain(result.marker)
  expect(saved[1].output).not.toContain(result.privateText)

  const launchIndex = result.events.findIndex((message: any) => message.tool_use_result?.kind === 'code-mode' &&
    message.tool_use_result.status === 'running')
  const savedChildren = childRows(result.records, false)
  const liveChildren = childRows(result.events, true)
  for (const children of [savedChildren, liveChildren]) {
    expect(children.filter(child => child.phase === 'start').map(child => child.id)).toEqual(saved[1].calls.map((call: any) => call.toolUseId))
    expect(children.filter(child => child.phase === 'finish').map(child => child.id)).toEqual(saved[1].calls.map((call: any) => call.toolUseId))
    expect(children.every(child => child.generation === saved[1].generation)).toBe(true)
  }
  expect(liveChildren.map(child => child.uuid)).toEqual(savedChildren.map(child => child.uuid))
  expect(new Set(liveChildren.map(child => child.uuid)).size).toBe(6)
  expect(liveChildren[0].index).toBeLessThan(launchIndex)
  expect(liveChildren.at(-1)!.index).toBeGreaterThan(launchIndex)

  const blocks = result.requests[1].messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
  const poll = blocks.find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'handoff-poll')
  expect(JSON.parse(poll.content.split('\n\n<system-reminder>')[0]).reason).toBe('script_completed')
  expect(JSON.stringify(result.requests[1].messages).split(result.marker)).toHaveLength(2)
  expect(JSON.stringify(result.requests[1].messages)).not.toContain(result.privateText)
}, 20_000)

test('the normal task stop cancels the handed-off run without replaying its earlier effect', async () => {
  const result = await runScenario('stop')
  expect(result.effects).toBe('x')
  expect(result.taskIds).toHaveLength(1)
  for (const receipts of [audit(result.records, false), audit(result.events, true)]) {
    expect(receipts.map(receipt => receipt.status)).toEqual(['running', 'cancelled'])
    expect(receipts[1].taskId).toBe(receipts[0].taskId)
    expect(receipts[1].calls.map((call: any) => call.name)).toEqual(['Read', 'Bash'])
  }
  expect(JSON.stringify(result.requests[1].messages)).not.toContain(result.privateText)
}, 20_000)

test('waiting for the user pauses the auto handoff clock', async () => {
  const result = await runScenario('auto-permission')
  expect(result.permissionRequests.length).toBeGreaterThanOrEqual(1)
  expect(result.taskCountBeforeApproval).toBe(0)
  expect(result.effects).toBe('x')
  expect(result.taskIds).toHaveLength(1)
  expect(audit(result.records, false).map(receipt => receipt.status)).toEqual(['running', 'completed'])
}, 20_000)

test('streaming Poll waits for the provider terminal after an early Script handoff', async () => {
  const result = await runScenario('stream-open')
  expect(result.taskIds).toHaveLength(1)
  expect(result.effects).toBe('x')
  expect(result.pollHookRan).toBe(true)
  expect(result.pollStartedBeforeTerminal).toBe(false)
  expect(result.requests).toHaveLength(2)
  expect(audit(result.records, false).map(receipt => receipt.status)).toEqual(['running', 'completed'])
}, 20_000)

test.each(['quick', 'explicit-foreground', 'accept-edits', 'default', 'no-poll', 'denied-poll', 'direct-tools'] as const)('%s Script stays foreground', async scenario => {
  const result = await runScenario(scenario)
  expect(result.permissionRequests).toEqual([])
  expect(result.taskIds).toEqual([])
  expect(result.effects).toBe(scenario === 'quick' ? '' : 'x')
  expect(result.reviews).toBe('x')
  expect(result.requests).toHaveLength(2)
  if (scenario === 'direct-tools') {
    const names = result.requests[0].tools.map((tool: { name: string }) => tool.name)
    expect(names).toContain('Bash')
    expect(names).not.toContain('Poll')
  }
  for (const receipts of [audit(result.records, false), audit(result.events, true)]) {
    expect(receipts.map(receipt => receipt.status)).toEqual(['completed'])
    expect(receipts[0].taskId).toBeUndefined()
    expect(receipts[0].output).toContain(result.marker)
  }
}, 20_000)
