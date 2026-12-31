import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const queuedReviewScenarios = [
  'queued-reviewed', 'queued-reviewed-human', 'queued-reviewed-stop', 'queued-reviewed-policy',
  'queued-reviewed-reset', 'queued-reviewed-foreground', 'queued-reviewed-capacity',
] as const
const reviewedOverlapScenarios = [
  'queued-reviewed-overlap-read', 'queued-reviewed-overlap-shell', 'queued-reviewed-overlap-git', 'queued-reviewed-overlap-adaptive', 'queued-reviewed-overlap-cwd', 'queued-reviewed-overlap-write',
  'queued-reviewed-overlap-deny', 'queued-reviewed-overlap-rebind', 'queued-reviewed-overlap-binding', 'queued-reviewed-overlap-pending', 'queued-reviewed-overlap-private-sleep', 'queued-reviewed-overlap-handled-exit',
  'queued-reviewed-overlap-stop', 'queued-reviewed-overlap-policy',
] as const
type Scenario = typeof queuedReviewScenarios[number] | typeof reviewedOverlapScenarios[number] | 'queued-script' | 'live-shell' | 'live-shell-reviewed' | 'overlap-log' | 'nested-build' | 'overlap-resume' | 'overlap-spill' | 'overlap-save-failure' | 'overlap-cancel' | 'overlap-handoff' | 'overlap-auto' | 'overlap-explicit' | 'overlap-waiting-read' | 'bypass' | 'auto' | 'auto-permission' | 'stream-open' | 'stop' | 'quick' | 'explicit-foreground' | 'accept-edits' | 'default' | 'no-poll' | 'denied-poll' | 'direct-tools'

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
    if (!foreground) {
      const messages = JSON.stringify(result.requests[1].messages)
      expect(messages).toContain('Script is queued as task')
      expect(messages).toContain('No code has run. It will start automatically when the interpreter is free. Do not repeat it.')
    }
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

test.each([
  'queued-reviewed-overlap-read', 'queued-reviewed-overlap-shell', 'queued-reviewed-overlap-git', 'queued-reviewed-overlap-adaptive',
  'queued-reviewed-overlap-cwd', 'queued-reviewed-overlap-rebind', 'queued-reviewed-overlap-stop', 'queued-reviewed-overlap-policy',
] as const)('a held reviewed shell admits an independent inspection before release (%s)', async scenario => {
  const result = await runScenario(scenario)
  const shell = scenario === 'queued-reviewed-overlap-shell'
  const git = scenario === 'queued-reviewed-overlap-git'
  const rebound = scenario === 'queued-reviewed-overlap-rebind'
  const stopped = scenario === 'queued-reviewed-overlap-stop'
  const policy = scenario === 'queued-reviewed-overlap-policy'
  expect(result.effectsBeforeRelease).toBe('x')
  expect(result.effects).toBe(stopped ? 'x' : 'xy')
  expect(result.resumedValue).toBe(rebound ? 'b' : '')
  expect(result.permissionRequests).toEqual([])
  expect(result.requestsBeforeRelease).toBe(2)
  expect(result.requests).toHaveLength(2)
  expect(result.taskIds).toHaveLength(1)
  expect(result.contextualReviews[0].action).toMatchObject({
    tool: 'Bash', script: { source: expect.stringContaining('printf x >>') },
  })
  if (rebound) {
    expect(result.contextualReviews).toHaveLength(2)
    const renewed = result.contextualReviews[1]
    expect(renewed.action.input.command).toContain("printf %s 'b' >> resumed.txt")
    expect(renewed.action.script.cellId).toBe('handoff-script')
    expect(renewed.scriptHistory?.earlierSources?.map((cell: any) => cell.source))
      .toContainEqual(expect.stringContaining('notebookMark = "b"'))
  }
  const before = scriptResults(result.eventsBeforeRelease, true)
  expect(before.map(cell => [cell.cellId, cell.status])).toEqual([
    ['handoff-script', 'running'], ['independent-script', 'completed'],
  ])
  expect(before[1].output).toContain(shell ? 'B saw 1:x\nxscoped-before' : git ? 'B saw A  tracked.txt\n?? effects.txt' : 'B saw x')
  if (shell) {
    expect(result.phasesBeforeOverlap.filter((event: { toolUseId: string }) => event.toolUseId === 'independent-script'))
      .toEqual([expect.objectContaining({ phase: 'reviewing' }), expect.objectContaining({ phase: 'queued' })])
    expect(result.admissionDelayMs).toBeGreaterThanOrEqual(690)
  }
  expect(result.cwdUnchanged).toBe(true)
  if (git) expect(result.gitIndexUnchanged).toBe(true)
  const heldChildBefore = childRows(result.eventsBeforeRelease, true)
  expect(heldChildBefore.map(child => child.phase)).toEqual(['start'])
  for (const [records, sdk] of [[result.events, true], [result.records, false]] as const) {
    const cells = scriptResults(records, sdk)
    expect(cells.map(cell => [cell.cellId, cell.status])).toEqual([
      ['handoff-script', 'running'], ['independent-script', 'completed'],
      ['handoff-script', stopped ? 'cancelled' : policy ? 'blocked' : 'completed'],
    ])
    expect(cells[2].taskId).toBe(cells[0].taskId)
    expect(new Set(cells.map(cell => cell.generation)).size).toBe(1)
    expect(cells[1].calls.map((call: any) => call.name)).toEqual([shell || git ? 'Bash' : 'Read'])
    if (!stopped && !policy) expect(cells[2].output).toContain(scenario === 'queued-reviewed-overlap-cwd' ? 'A exit 0 build-finished' : 'A exit 7 build-finished')
    if (scenario === 'queued-reviewed-overlap-cwd') expect(cells[2].output).toContain('shared working directory stayed unchanged')
    const children = childRows(records, sdk)
    expect(children.map(child => child.phase).slice(0, 2)).toEqual(['start', 'finish'])
    expect(children[1].id).toBe(children[0].id)
    expect(new Set(records.map((row: any) => row.uuid)).size).toBe(records.length)
  }
}, 20_000)

test.each(['queued-reviewed-overlap-private-sleep', 'queued-reviewed-overlap-handled-exit'] as const)(
  'a reviewed Script yields during a private sleep and re-reviews its next action (%s)', async scenario => {
    const result = await runScenario(scenario)
    expect(result.admissionDelayMs).toBeGreaterThanOrEqual(690)
    expect(result.effectsBeforeRelease).toBe('x')
    const before = scriptResults(result.eventsBeforeRelease, true)
    expect(before.map(cell => [cell.cellId, cell.status])).toEqual([
      ['handoff-script', 'running'], ['independent-script', 'completed'],
    ])
    expect(before[1].output).toContain('B saw x')
    // The detached child's result may still be buffered for transcript delivery.
    expect(childRows(result.eventsBeforeRelease, true).filter(child => child.phase === 'start')).toHaveLength(1)
    expect(result.contextualReviews.map((review: any) => review.action.input.command)).toEqual([
      expect.stringContaining('printf x >> effects.txt'),
      expect.stringContaining("printf %s 'b' >> resumed.txt"),
    ])
    expect(result.resumedValue).toBe('')
    expect(scriptResults(result.events, true).at(-1)).toMatchObject({
      cellId: 'handoff-script', status: 'blocked', calls: [
        expect.objectContaining({ name: 'Bash', status: scenario.endsWith('handled-exit') ? 'failed' : 'completed', started: true }),
        expect.objectContaining({ name: 'Bash', started: false }),
      ],
    })
  }, 20_000)

test('a later writer waits for a static template-key assignment that has not yet entered the runtime pending set', async () => {
  const result = await runScenario('queued-reviewed-overlap-binding')
  expect(result.activitiesBeforeRelease.filter((event: { toolUseId: string }) => event.toolUseId === 'independent-script'))
    .toEqual([expect.objectContaining({ phase: 'reviewing' }), expect.objectContaining({ phase: 'queued' })])
  expect(result.effectsBeforeRelease).toBe('x')
  expect(result.effects).toBe('xy')
  const later = scriptResults(result.events, true).find(cell => cell.cellId === 'independent-script')
  expect(later.status).toBe('completed')
  expect(later.output).toContain('a finished')
}, 20_000)

test('a pending notebook binding retains the head of the admission queue', async () => {
  const result = await runScenario('queued-reviewed-overlap-pending')
  const laterPhases = (events: { toolUseId: string; phase: string }[], phase: string) =>
    events.filter(event => ['independent-script', 'third-script'].includes(event.toolUseId) && event.phase === phase)
      .map(event => event.toolUseId)
  expect(laterPhases(result.activitiesBeforeRelease, 'queued')).toEqual(['independent-script', 'third-script'])
  expect(laterPhases(result.activitiesBeforeRelease, 'executing')).toEqual([])
  expect(laterPhases(result.activities, 'executing')).toEqual(['independent-script', 'third-script'])
  const later = scriptResults(result.events, true).find(cell => cell.cellId === 'independent-script' && cell.status !== 'running')
  expect(later).toMatchObject({ status: 'completed', calls: [] })
  expect(later.output).toStartWith('7\n')
  expect(result.effects).toBe('xy')
}, 20_000)

test.each(['queued-reviewed-overlap-write', 'queued-reviewed-overlap-deny'] as const)(
  'a conflicting write waits and an overlapped Script re-reviews the actual next write (%s)', async scenario => {
    const result = await runScenario(scenario)
    const denied = scenario === 'queued-reviewed-overlap-deny'
    expect(result.effectsBeforeRelease).toBe('x')
    expect(result.effects).toBe('xyb')
    expect(result.resumedValue).toBe(denied ? '' : 'b')
    expect(result.permissionRequests).toEqual([])
    expect(result.requestsBeforeRelease).toBe(1)
    expect(result.requests).toHaveLength(2)
    expect(result.taskIds).toHaveLength(1)
    expect(scriptResults(result.eventsBeforeRelease, true).map(cell => [cell.cellId, cell.status]))
      .toEqual([['handoff-script', 'running']])
    expect(childRows(result.eventsBeforeRelease, true).some(child => child.phase === 'finish')).toBe(false)
    expect(childRows(result.eventsBeforeRelease, true, 'independent-script').map(child => child.phase))
      .toEqual(['start', 'finish', 'start'])
    const reviewedActions = result.contextualReviews.map((review: any) => review.action)
    expect(reviewedActions).toHaveLength(3)
    expect(reviewedActions[0].input.command).toContain('printf x >> effects.txt')
    expect(reviewedActions).toContainEqual(expect.objectContaining({
      input: expect.objectContaining({ command: 'printf b >> effects.txt' }),
      script: expect.objectContaining({ cellId: 'independent-script' }),
    }))
    const renewedReview = result.contextualReviews.find((review: any) => review.action.input.command.includes('resumed.txt'))
    expect(renewedReview.action.input.command).toContain("printf %s 'b' >> resumed.txt")
    expect(renewedReview.action.script.cellId).toBe('handoff-script')
    const otherSources = [
      ...(renewedReview.scriptHistory?.earlierSources ?? []),
      ...(renewedReview.action.script.concurrentSources ?? []),
    ].map((cell: any) => cell.source)
    expect(otherSources).toContainEqual(expect.stringContaining('notebookMark = "b"'))
    for (const [records, sdk] of [[result.events, true], [result.records, false]] as const) {
      const cells = scriptResults(records, sdk)
      const first = cells.filter(cell => cell.cellId === 'handoff-script')
      const second = cells.filter(cell => cell.cellId === 'independent-script')
      expect(first.map(cell => cell.status)).toEqual(['running', denied ? 'blocked' : 'completed'])
      expect(second.map(cell => cell.status)).toEqual(['completed'])
      expect(first[1].calls.map((call: any) => call.name)).toEqual(['Bash', 'Bash'])
      expect(second[0].calls.map((call: any) => call.name)).toEqual(['Read', 'Bash'])
      expect(second[0].output).toContain('B saw x')
      expect(second[0].output).toContain('B wrote')
      expect(first[1].output).toContain('A exit 7 build-finished')
      expect(new Set(cells.map(cell => cell.generation)).size).toBe(1)
      for (const cell of [first[1], second[0]]) {
        const children = childRows(records, sdk, cell.cellId)
        expect(children.filter(child => child.phase === 'start').map(child => child.id))
          .toEqual(cell.calls.map((call: any) => call.toolUseId))
        expect(children.filter(child => child.phase === 'finish').map(child => child.id))
          .toEqual(cell.calls.map((call: any) => call.toolUseId))
      }
      expect(new Set(records.map((row: any) => row.uuid)).size).toBe(records.length)
    }
  }, 20_000)

function scriptResults(records: any[], sdk: boolean): any[] {
  return records.map(row => sdk ? row.tool_use_result : row.toolUseResult)
    .filter(result => result?.kind === 'code-mode')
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

test('Code Mode off rejects a stale Script without dispatching any children', async () => {
  const result = await runScenario('direct-tools')
  const names = result.requests[0].tools.map((tool: { name: string }) => tool.name)
  expect(names).toContain('Bash')
  expect(names).not.toContain('REPL')
  expect(names).not.toContain('Poll')
  expect(JSON.stringify(result.events)).toContain('No such tool available: REPL')
  expect(result.effects).toBe('')
  expect(result.reviews).toBe('')
  expect(result.taskIds).toEqual([])
  expect(audit(result.records, false)).toEqual([])
}, 20_000)

test.each(['quick', 'explicit-foreground', 'accept-edits', 'default', 'no-poll', 'denied-poll'] as const)('%s Script stays foreground', async scenario => {
  const result = await runScenario(scenario)
  expect(result.permissionRequests).toEqual([])
  expect(result.taskIds).toEqual([])
  expect(result.effects).toBe(scenario === 'quick' ? '' : 'x')
  expect(result.reviews).toBe('x')
  expect(result.requests).toHaveLength(2)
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

test('the model sees when a started Script is blocked waiting for another Script’s tool', async () => {
  const result = await runScenario('overlap-waiting-read')
  expect(result.effectsBeforeRelease).toBe('x')
  expect(result.requestsBeforeRelease).toBe(2)
  const accepted = result.eventsBeforeRelease.map((row: any) => row.tool_use_result)
    .filter((value: any) => value?.kind === 'code-mode')
  expect(accepted.map((value: any) => [value.cellId, value.status])).toEqual([
    ['handoff-script', 'running'], ['independent-script', 'running'],
  ])
  const [blocker, waiter] = accepted
  expect(waiter.output).toContain(`Script started as task ${waiter.taskId}. Its Read call is waiting for the shared tool scheduler behind Script task ${blocker.taskId}. That call has not run.`)
  expect(JSON.stringify(result.requests[1].messages)).toContain(waiter.output)
  expect(JSON.parse(result.pollBeforeRelease)).toEqual({
    reason: 'timeout', pending: [
      { task_id: blocker.taskId, phase: 'executing', cancellation_requested: false },
      { task_id: waiter.taskId, phase: 'waiting_for_tool', waiting_tool: 'Read', blocking_task_id: blocker.taskId, cancellation_requested: false },
    ],
  })
  expect(childRows(result.eventsBeforeRelease, true, 'independent-script').map(row => row.phase)).toEqual(['start'])
  for (const [records, key] of [[result.events, 'tool_use_result'], [result.records, 'toolUseResult']] as const) {
    const scripts = records.map((row: any) => row[key]).filter((value: any) => value?.kind === 'code-mode')
    for (const receipt of [blocker, waiter]) {
      expect(scripts.filter((script: any) => script.taskId === receipt.taskId).map((script: any) => script.status)).toEqual(['running', 'completed'])
    }
  }
}, 20_000)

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
