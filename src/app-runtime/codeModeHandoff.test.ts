import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const queuedReviewScenarios = [
  'queued-reviewed', 'queued-reviewed-human', 'queued-reviewed-stop', 'queued-reviewed-policy',
  'queued-reviewed-reset', 'queued-reviewed-foreground', 'queued-reviewed-capacity',
] as const
type Scenario = typeof queuedReviewScenarios[number] | 'queued-script' | 'live-shell' | 'live-shell-reviewed' | 'overlap-log' | 'nested-build' | 'overlap-resume' | 'overlap-spill' | 'overlap-save-failure' | 'overlap-cancel' | 'overlap-handoff' | 'overlap-auto' | 'overlap-explicit' | 'bypass' | 'auto' | 'auto-permission' | 'stream-open' | 'stop' | 'quick' | 'explicit-foreground' | 'accept-edits' | 'default' | 'no-poll' | 'denied-poll' | 'direct-tools'

async function runScenario(scenario: Scenario) {
  const contextual = scenario.startsWith('queued-reviewed')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-handoff-')))
  try {
    const workspace = join(root, 'workspace')
    const config = join(root, 'config')
    await Promise.all([mkdir(workspace), mkdir(config)])
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', '--feature=TRANSCRIPT_CLASSIFIER',
      ...(contextual ? ['--feature=AUTO_MODE_CONTEXTUAL_REVIEW'] : []),
      new URL('./codeModeHandoff.fixture.ts', import.meta.url).pathname], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config, ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential',
        CLAUDE_CODE_USE_OPENAI: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_HANDOFF_ROOT: root, CODE_MODE_HANDOFF_SCENARIO: scenario,
        ...(contextual && { CLAUDE_CODE_AUTO_MODE_MODEL: 'claude-sonnet-4-5' }),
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

test('a later turn reports a Script as queued until the detached predecessor releases the interpreter', async () => {
  const result = await runScenario('queued-script')
  const phases = (activities: { toolUseId: string; phase: string }[], id: string) =>
    activities.filter(event => event.toolUseId === id).map(event => event.phase)
  expect(phases(result.activitiesBeforeRelease, 'handoff-script')).toEqual(['executing'])
  expect(phases(result.activitiesBeforeRelease, 'independent-script')).toEqual(['queued'])
  expect(phases(result.activities, 'independent-script')).toEqual(['queued', 'executing'])
  expect(result.events.find((message: any) => message.tool_use_result?.cellId === 'independent-script')?.tool_use_result)
    .toMatchObject({ status: 'completed', calls: [] })
}, 20_000)

test.each([...queuedReviewScenarios])(
  'a reviewed predecessor keeps its lane while the later Script reports its own state (%s)', async scenario => {
    const result = await runScenario(scenario)
    const foreground = scenario === 'queued-reviewed-foreground' || scenario === 'queued-reviewed-capacity'
    const human = scenario === 'queued-reviewed-human'
    const stop = scenario === 'queued-reviewed-stop'
    const policy = scenario === 'queued-reviewed-policy'
    const reset = scenario === 'queued-reviewed-reset'
    const cancelled = stop || reset
    const neverStarts = cancelled || policy
    expect(result.requestsBeforeRelease).toBe(foreground ? 1 : 2)
    expect(result.requests).toHaveLength(2)
    expect(result.requests[0].tools.map((tool: { name: string }) => tool.name)).toContain('Poll')
    expect(result.contextualReviews).toHaveLength(1)
    expect(result.contextualReviews[0].action).toMatchObject({
      tool: 'Bash', script: { source: expect.stringContaining('printf x >> effects.txt') },
    })
    expect(result.permissionRequests).toHaveLength(human ? 1 : 0)
    if (human) expect(result.effectsBeforeHumanReply).toBe('')
    expect(result.effects).toBe(reset ? 'x' : 'xy')
    if (reset) expect(result.workspaceReset).toBe('stopping')
    const phases = (activities: { toolUseId: string; phase: string }[]) =>
      activities.filter(event => event.toolUseId === 'independent-script').map(event => event.phase)
    expect(phases(result.activitiesBeforeRelease)).toEqual(['reviewing', 'queued'])
    expect(phases(result.activities)).toEqual(neverStarts ? ['reviewing', 'queued'] : ['reviewing', 'queued', 'executing'])
    expect(result.secondTaskPhasesBeforeRelease).toEqual(foreground ? [] : ['queued'])
    expect(result.secondTaskPhases).toEqual(foreground ? [] : neverStarts ? ['queued', 'settled'] : ['queued', 'executing', 'settled'])
    expect(result.taskIds).toHaveLength(foreground ? 1 : 2)
    if (!foreground) expect(JSON.stringify(result.requests[1].messages)).toContain('Script is queued as task')
    for (const [records, key] of [[result.events, 'tool_use_result'], [result.records, 'toolUseResult']] as const) {
      const cells = records.map((row: any) => row[key]).filter((value: any) => value?.kind === 'code-mode')
      const first = cells.filter((cell: any) => cell.cellId === 'handoff-script')
      const second = cells.filter((cell: any) => cell.cellId === 'independent-script')
      const final = second.at(-1)
      expect(first.map((cell: any) => cell.status)).toEqual(['running', reset ? 'cancelled' : policy ? 'blocked' : 'completed'])
      expect(second.map((cell: any) => cell.status)).toEqual([
        ...(foreground ? [] : ['running']), cancelled ? 'cancelled' : policy ? 'blocked' : 'completed',
      ])
      if (!foreground) {
        expect(second[0].output).toContain('Script is queued as task')
        expect(final.taskId).toBe(second[0].taskId)
        expect(final.generation).toBe(second[0].generation)
      } else expect(final.taskId).toBeUndefined()
      expect(final.calls.map((call: any) => call.name)).toEqual(neverStarts ? [] : ['Read'])
      if (!neverStarts) expect(final.output).toContain('B saw xy')
      if (policy) expect(final.output).toContain('Script permission changed while this script was queued')
      if (stop) expect(cells.indexOf(final)).toBeLessThan(cells.indexOf(first[1]))
      const children = childRows(records, key === 'tool_use_result', 'independent-script')
      expect(children.map(child => [child.id, child.phase])).toEqual(neverStarts ? [] : [
        [final.calls[0].toolUseId, 'start'], [final.calls[0].toolUseId, 'finish'],
      ])
      expect(new Set(records.map((row: any) => row.uuid)).size).toBe(records.length)
    }
  }, 20_000,
)

const audit = (records: any[], sdk: boolean) => records.flatMap(record => {
  const result = sdk ? record.tool_use_result : record.toolUseResult
  return result?.kind === 'code-mode' && result.cellId === 'handoff-script' ? [result] : []
})

function childRows(records: any[], sdk: boolean, cellId = 'handoff-script') {
  return records.flatMap((row, index) => {
    const metadata = sdk ? row.code_mode : row.codeMode
    if (metadata?.cellId !== cellId) return []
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

test.each(['overlap-handoff', 'overlap-auto', 'overlap-explicit'] as const)(
  'separate Scripts share completed bindings while a shell child is still running (%s)', async scenario => {
    const result = await runScenario(scenario)
    expect(result.permissionRequests).toEqual([])
    expect(result.effects).toBe('x')
    expect(result.taskIds).toHaveLength(1)
    for (const [records, key] of [[result.events, 'tool_use_result'], [result.records, 'toolUseResult']] as const) {
      const scripts = records.map((row: any) => row[key]).filter((value: any) => value?.kind === 'code-mode')
      expect(scripts.map((value: any) => [value.cellId, value.status])).toEqual([
        ['handoff-script', 'running'], ['independent-script', 'completed'], ['handoff-script', 'completed'],
      ])
      expect(new Set(scripts.map((value: any) => value.generation)).size).toBe(1)
      expect(scripts[1].output).toContain('BEFORE')
      expect(scripts[1].calls).toEqual([])
      expect(scripts[2].calls.map((call: any) => call.name)).toEqual(['Read', 'Bash', 'Read'])
      expect(scripts[2].output).toContain(result.marker)
      expect(scripts[2].output).not.toContain(result.privateText)
    }
    expect(JSON.parse(result.combined)).toEqual([result.privateText, 'BEFORE'])
    expect(result.requests).toHaveLength(2)
    expect(JSON.stringify(result.requests[1].messages)).not.toContain(result.privateText)
  }, 20_000,
)

test('a build with a late log lets another Script work and publishes its outcome exactly once', async () => {
  const result = await runScenario('overlap-log')
  expect(result.effects).toBe('x')
  expect(result.reviews).toBe('x')
  expect(result.taskIds).toHaveLength(1)
  expect(JSON.parse(result.combined)).toEqual(['started', 'late build 0 built'])
  const description = result.requests[0].tools.find((tool: {name: string}) => tool.name === 'REPL').description
  expect(description).toMatch(/\.nothrow\(\)\.then\(.+self\.log\(.+exitCode.+preview\(/)
  for (const [records, key] of [[result.events, 'tool_use_result'], [result.records, 'toolUseResult']] as const) {
    const cells = records.map((row: any) => row[key]).filter((value: any) => value?.kind === 'code-mode')
    expect(cells.map((cell: any) => [cell.cellId, cell.status])).toEqual([
      ['handoff-script', 'running'], ['independent-script', 'completed'], ['handoff-script', 'completed'],
    ])
    expect(cells[0].output).not.toContain('late build')
    expect(cells[1].output).toContain('BEFORE')
    expect(cells[2].output).toContain('late build 0 built')
    expect(cells[2].output).toContain(result.marker)
    expect(cells[2].calls.map((call: any) => call.name)).toEqual(['Read', 'Bash'])
  }
  expect(result.requests).toHaveLength(2)
  expect(JSON.stringify(result.requests[1].messages).match(/late build 0 built/g)).toHaveLength(1)
}, 20_000)

test('a returned pending build promise is part of the requested result and stays inline', async () => {
  const result = await runScenario('nested-build')
  expect(result.effects).toBe('x')
  expect(result.taskIds).toEqual([])
  expect(JSON.parse(result.combined)).toEqual([{ test: 0 }, 'late build 0 built'])
  expect(audit(result.records, false).map(s => s.status)).toEqual(['completed'])
}, 20_000)

test.each(['live-shell', 'live-shell-reviewed'] as const)('pending Bash progress uses only bounded desktop activity in %s', async scenario => {
  const result = await runScenario(scenario)
  const [receipt] = audit(result.records, false)
  expect(receipt.status).toBe('completed')
  expect(receipt.calls.map((call: any) => call.name)).toEqual(['Bash'])
  expect(result.requestsBeforeRelease).toBe(1)
  const activity = result.activities.filter((event: any) => event.output !== undefined)
  if (scenario === 'live-shell') {
    expect(activity).toHaveLength(1)
    expect(activity[0].toolUseId).toBe(receipt.calls[0].toolUseId)
    expect(activity[0].output).toContain('progress from a running build')
    expect(Buffer.byteLength(activity[0].output)).toBeLessThanOrEqual(2048)
    expect(receipt.output).toContain('"exit":0')
  } else {
    expect(activity).toEqual([])
    expect(receipt.output).toContain(result.marker)
  }
  expect(JSON.stringify(result.requests)).not.toContain('progress from a running build')
  expect(result.records.some((row: any) => row.type === 'tool.activity')).toBe(false)
}, 15_000)

test('another Script cannot read a retained shell range before the owning output review', async () => {
  const result = await runScenario('overlap-spill')
  expect(result.effects).toBe('x')
  expect(JSON.parse(result.combined)).toEqual([result.privateText, expect.stringContaining('output review')])
  expect(result.requests).toHaveLength(2)
  expect(JSON.stringify(result.requests[1].messages)).not.toContain('HIDE')
  expect(audit(result.records, false).map(s => s.status)).toEqual(['running', 'completed'])
}, 20_000)

test('TaskStop retires the detached Script without cancelling a current Script waiting to read', async () => {
  const result = await runScenario('overlap-cancel')
  expect(result.blockedBeforeRetry).toBe(false)
  expect(result.taskIds).toHaveLength(1)
  expect(result.effects).toBe('x')
  expect(result.permissionRequests).toEqual([])
  for (const [records, key] of [[result.events, 'tool_use_result'], [result.records, 'toolUseResult']] as const) {
    const scripts = records.map((row: any) => row[key]).filter((value: any) => value?.kind === 'code-mode')
    const first = scripts.filter((s: any) => s.cellId === 'handoff-script')
    const second = scripts.filter((s: any) => s.cellId === 'independent-script')
    expect(first.map((s: any) => s.status)).toEqual(['running', 'cancelled'])
    expect(first[1].calls.map((call: any) => call.name)).toEqual(['Read', 'Bash'])
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ status: 'completed', generation: first[0].generation })
    expect(second[0].output).toContain('["BEFORE","before"]')
    expect(second[0].calls.map((call: any) => [call.name, call.status])).toEqual([['Read', 'completed']])
    expect(scripts.indexOf(first[1])).toBeLessThan(scripts.indexOf(second[0]))
    expect(new Set(records.map((row: any) => row.uuid)).size).toBe(records.length)
  }
}, 20_000)

test('a failed mid-turn cancellation save fences the waiting Script until a durable retry', async () => {
  const result = await runScenario('overlap-save-failure')
  expect(result.storageFailures).toBe(1)
  expect(result.storageError).toContain('Isolated cancellation storage failure')
  expect(result.blockedBeforeRetry).toBe(true)
  expect(result.blockedAfterRetry).toBe(false)
  expect(result.effects).toBe('x')
  expect(result.requests).toHaveLength(1)
  for (const [records, key] of [[result.events, 'tool_use_result'], [result.records, 'toolUseResult']] as const) {
    const scripts = records.map((row: any) => row[key]).filter((value: any) => value?.kind === 'code-mode')
    const first = scripts.filter((s: any) => s.cellId === 'handoff-script')
    const second = scripts.filter((s: any) => s.cellId === 'independent-script')
    expect(first.map((s: any) => s.status)).toEqual(['running', 'cancelled'])
    expect(second).toHaveLength(1)
    expect(second[0].status).toBe('failed')
    expect(second[0].calls.map((call: any) => call.name)).toEqual(['Read'])
    expect(second[0].calls[0].error).toContain('New work is blocked')
    expect(new Set(records.map((row: any) => row.uuid)).size).toBe(records.length)
  }
}, 20_000)

test('resuming the session during a cancellation save retires the queued child from the earlier turn', async () => {
  const result = await runScenario('overlap-resume')
  expect(result.storageError).toContain('Tool receipt owner changed')
  expect(result.resumedDeliveries).toBe(1)
  expect(result.effects).toBe('x')
  expect(result.requests).toHaveLength(3)
  expect(audit(result.records, false).map(s => s.status)).toEqual(['running', 'cancelled'])
  const later = result.events.map((row: any) => row.tool_use_result).find((item: any) => item?.cellId === 'independent-script')
  expect(later.calls.map((call: any) => call.name), JSON.stringify(later)).toEqual(['Bash'])
  expect(later.calls[0].error).toContain('transcript owner changed')
}, 20_000)
