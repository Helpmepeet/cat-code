import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function scenario(name: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'code-mode-lifecycle-')))
  try {
    await mkdir(join(root, 'config'))
    await mkdir(join(root, 'workspace'))
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', '--feature=AUTO_MODE_UPSTREAM_PORT', '--feature=TRANSCRIPT_CLASSIFIER', new URL(name.startsWith('worker') ? './codeModeWorker.fixture.ts' : './codeMode.fixture.ts', import.meta.url).pathname], {
      cwd: join(root, 'workspace'), stdout: 'pipe', stderr: 'pipe',
      env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin', HOME: root, TMPDIR: root,
        CLAUDE_CONFIG_DIR: join(root, 'config'), XDG_CONFIG_HOME: join(root, 'config'),
        ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential', CLAUDE_CODE_USE_OPENAI: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CODE_MODE_TEST_ROOT: root, CODE_MODE_TEST_SCENARIO: name },
    })
    const timer = setTimeout(() => child.kill(), 25_000)
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    clearTimeout(timer)
    if (code !== 0) throw new Error(`Code Mode ${name} fixture failed (${code}): ${stderr}\n${stdout}`)
    return JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'))
  } finally { await rm(root, { recursive: true, force: true }) }
}

function scriptResults(evidence: any) {
  return evidence.transcript.filter((message: any) => message.toolUseResult?.kind === 'code-mode').map((message: any) => message.toolUseResult)
}

for (const mode of ['live-audit', 'live-audit-streamed']) {
  test(`${mode}: SDK receives the first Script child while a later child is still waiting`, async () => {
    const evidence = await scenario(mode)
    expect(evidence.auditFrameOrder).toEqual(['assistant', 'user', 'assistant', 'user', 'terminal'])
    const [result] = scriptResults(evidence)
    expect(result.status, result.output).toBe('completed')
    expect(result.output).toStartWith('observed')
    expect(evidence.transcript.filter((row: any) => row.codeMode)).toHaveLength(4)
    for (const child of result.calls) expect(JSON.stringify(evidence.modelBodies[1].messages)).not.toContain(child.toolUseId)
  }, 30_000)
}

function modelBlocks(evidence: any, index: number) {
  return evidence.modelBodies[index].messages
    .flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
}

function expectSingleModelContext(evidence: any, index: number, marker: string) {
  expect(evidence.modelBodies.length).toBeGreaterThan(index)
  expect(JSON.stringify(evidence.modelBodies[index - 1].messages)).not.toContain(marker)
  for (const request of evidence.modelBodies.slice(index)) {
    expect(JSON.stringify(request.messages).split(marker)).toHaveLength(2)
  }
}

for (const [name, pathKind] of [['instructions', 'an absolute'], ['instructions-home', 'a home-relative']] as const) {
  test(`new nested instructions reach the model without blocking ${pathKind} Read or its next Script child`, async () => {
    const evidence = await scenario(name)
    expect(scriptResults(evidence)[0]).toMatchObject({
      status: 'completed', output: expect.stringContaining('nested-read-content'),
      calls: [{ name: 'Read', status: 'completed' }, { name: 'Write', status: 'completed' }],
    })
    expect(evidence.continuedFile).toBe('continued')
    expect(evidence.transcript.filter((message: any) => message.type === 'attachment' && message.attachment.type === 'nested_memory')).toHaveLength(1)
    expectSingleModelContext(evidence, 1, 'NESTED-READ-RULE')
  }, 30_000)
}

test('instruction discovery does not reject a hook-rewritten compound cd and still discovers explicit paths', async () => {
  const evidence = await scenario('instructions-shell')
  const [rewritten, explicitPath] = scriptResults(evidence)
  expect(rewritten).toMatchObject({
    status: 'completed',
    calls: [{ name: 'Bash', status: 'completed', input: { command: 'cd nested && cat note.txt > changed.txt' } }],
  })
  expect(evidence.shellFolderEffects).toEqual([null, 'nested-file-content'])
  expect(explicitPath).toMatchObject({
    status: 'completed', output: expect.stringContaining('nested-file-content'),
    calls: [{ name: 'Bash', status: 'completed' }],
  })
  expectSingleModelContext(evidence, 1, 'SHELL-FOLDER-RULE')
}, 30_000)

for (const mode of ['worker', 'worker-legacy'] as const) {
test(`${mode}: untyped delegation starts fresh and inherits Code Mode without losing Auto review`, async () => {
  const evidence = await scenario(mode)
  const parent = evidence.transcript.find((message: any) => message.type === 'user' && message.message.content.some?.(
    (block: any) => block.type === 'tool_result' && block.tool_use_id === 'parent-0',
  ))?.toolUseResult
  expect(parent?.status, JSON.stringify({ requests: evidence.apiRequests, parent })).toBe('completed')
  expect(evidence.workerRequests).toHaveLength(3)
  expect(JSON.stringify(evidence.workerRequests[0].messages)).not.toContain('Parent-only conversation marker')
  for (const request of evidence.workerRequests) {
    const names = request.tools.map((tool: { name: string }) => tool.name)
    expect(names.includes('REPL')).toBe(mode !== 'worker-legacy')
    expect(names.includes('Bash')).toBe(mode === 'worker-legacy')
    expect(names.includes('Read')).toBe(mode === 'worker-legacy')
  }
  expect(JSON.stringify(evidence.workerRequests[1].messages)).toContain('model-visible-worker-read-marker')
  expect(evidence.workerOutput).toBe('ordinary-worker')
  expect(evidence.classifiers.some((request: any) => JSON.stringify(request.messages).includes('printf ordinary-worker > worker.txt'))).toBe(true)
}, 30_000)
}

test('an explicit worker permission mode permits consecutive scripts under an equivalent policy', async () => {
  const evidence = await scenario('worker-equivalent-policy')
  expect(evidence.workerRequests).toHaveLength(3)
  for (const index of [0, 1]) {
    const results = evidence.workerRequests[index + 1].messages.flatMap((message: any) =>
      Array.isArray(message.content) ? message.content.filter((block: any) => block.type === 'tool_result' && block.tool_use_id === `worker-${index}`) : [])
    expect(results).toHaveLength(1)
    expect(results[0].is_error).not.toBe(true)
    expect(results[0].content).toContain(`worker-policy-cell-${index}`)
  }
}, 30_000)

test('Skill instructions reach the next model request while the current Script continues', async () => {
  const evidence = await scenario('skill')
  const results = scriptResults(evidence)
  expect(results[0]).toMatchObject({
    status: 'completed', calls: [{ name: 'Skill', status: 'completed' }, { name: 'Write', status: 'completed' }],
  })
  expect(evidence.allowedFile).toBe('allowed')
  expectSingleModelContext(evidence, 1, 'SKILL-LIFECYCLE-INSTRUCTION')
  expect(evidence.modelBodies[1].model).toContain('haiku')
  expect(results[1].status).toBe('completed')
}, 30_000)

for (const name of ['skill-same-turn', 'background-skill']) {
  test(`${name}: fresh model context receives Skill effects while live variables survive`, async () => {
    const evidence = await scenario(name)
    const followUp = name === 'skill-same-turn' ? 1 : 2
    expect(evidence.modelBodies[followUp].model).toContain('haiku')
    expectSingleModelContext(evidence, followUp, 'SKILL-LIFECYCLE-INSTRUCTION')
    expect(evidence.allowedFile).toBe('allowed')
    const results = scriptResults(evidence)
    const result = results.find((result: any) => result.cellId === `cell-${followUp}`)
    expect(result.status).toBe('completed')
    expect(result.output).toContain('sticky-skill-state')
    expect(result.output).toContain('"stdout":"skill-grant-probe"')
    if (name === 'background-skill') {
      expect(evidence.modelBodies[1].model).not.toContain('haiku')
      expect(results).toContainEqual(expect.objectContaining({
        cellId: 'cell-0', status: 'completed',
        calls: [expect.objectContaining({ name: 'Bash', status: 'completed' }),
          expect.objectContaining({ name: 'Skill', status: 'completed' }),
          expect.objectContaining({ name: 'Write', status: 'completed' })],
      }))
    } else {
      expect(evidence.permissionRequests).toHaveLength(1)
      expect(evidence.permissionRequests[0].request).toMatchObject({
        tool_name: 'Bash', input: { command: "bash -c 'printf skill-grant-probe'" },
      })
      expect(results[0]).toMatchObject({
        status: 'completed', output: expect.stringContaining('Skill grant not yet active'),
        calls: [{ name: 'Skill', status: 'completed' }, { name: 'Bash', result: { isError: true } }, { name: 'Write', status: 'completed' }],
      })
      expect(result.calls).toMatchObject([{ name: 'Bash', status: 'completed', input: { command: "bash -c 'printf skill-grant-probe'" } }])
    }
  }, 30_000)
}

test('a queued Script from the same model response runs after Skill loads', async () => {
  const evidence = await scenario('skill-queued')
  expect(evidence.allowedFile).toBe('allowed')
  expect(evidence.continuedFile).toBe('continued')
  expect(evidence.modelBodies[1].model).toContain('haiku')
  expectSingleModelContext(evidence, 1, 'SKILL-LIFECYCLE-INSTRUCTION')
  expect(scriptResults(evidence).find((result: any) => result.cellId === 'queued-script')).toMatchObject({
    status: 'completed', calls: [{ name: 'Write', status: 'completed' }],
  })
}, 30_000)

test('an advisory Skill and its Script sibling can run in the same response', async () => {
  const evidence = await scenario('native-skill-queued')
  expect(evidence.continuedFile).toBe('continued')
  expect(scriptResults(evidence).find((result: any) => result.cellId === 'queued-script')).toMatchObject({
    status: 'completed', calls: [{ name: 'Write', status: 'completed' }],
  })
  expectSingleModelContext(evidence, 1, 'SKILL-LIFECYCLE-INSTRUCTION')
}, 30_000)

for (const scenarioName of ['native-skill-grant', 'native-skill-grant-streamed', 'skill-hooks']) {
  test(`${scenarioName} authorizes the probe only after the next request`, async () => {
    const evidence = await scenario(scenarioName)
    const [sameResponse, afterSkill] = scriptResults(evidence)
    expect(evidence.permissionRequests.map((request: any) => request.request.tool_name)).toEqual(['Bash'])
    expect(sameResponse.output).toContain('Skill grant not yet active')
    expect(sameResponse.calls.some((call: any) => call.name === 'Write' && call.status === 'completed')).toBe(true)
    expect(afterSkill.calls).toMatchObject([{ name: 'Bash', status: 'completed' }])
    expect(afterSkill.output).toContain('skill-grant-probe')
    expectSingleModelContext(evidence, 1, 'SKILL-LIFECYCLE-INSTRUCTION')
  }, 30_000)
}

test('a live detached Script publishes Skill text and model choice together', async () => {
  const evidence = await scenario('background-skill-midflight')
  expect(evidence.liveSkillRequest).toBeDefined()
  expect(evidence.modelBodies[evidence.liveSkillRequest].model).toContain('haiku')
  expect(JSON.stringify(evidence.modelBodies[evidence.liveSkillRequest].messages).split('SKILL-LIFECYCLE-INSTRUCTION')).toHaveLength(2)
  for (const body of evidence.modelBodies) {
    expect(body.model.includes('haiku')).toBe(JSON.stringify(body.messages).includes('SKILL-LIFECYCLE-INSTRUCTION'))
  }
}, 30_000)

test('worker finalization cancels and durably drains its actual background tool before releasing resources', async () => {
  const evidence = await scenario('worker-background')
  const task = Object.values(evidence.tasks).find((task: any) => task.type === 'code_mode') as any
  expect(task.owner.agentId).toBeDefined()
  expect(task.owner.workerRunId).toBeDefined()
  expect(task.status, JSON.stringify({ task, receipts: evidence.workerAuditChain.filter((row: any) => row.toolUseResult?.kind === 'code-mode') })).toBe('killed')
  expect(task.delivery).toBe('delivered')
  expect(evidence.workerForbidden).toBeNull()
  expect(evidence.workerActivityWasLive).toBe(true)
  expect(evidence.workerAuditChain.some((row: any) => row.codeMode && row.type === 'assistant')).toBe(true)
  expect(evidence.workerAuditChain.some((row: any) => row.codeMode && row.type === 'user')).toBe(true)
  expect(evidence.workerAuditChain.some((row: any) => row.toolUseResult?.kind === 'code-mode' && row.toolUseResult.status === 'cancelled')).toBe(true)
  const parent = evidence.transcript.find((message: any) => message.type === 'user' && message.message.content.some?.(
    (block: any) => block.type === 'tool_result' && block.tool_use_id === 'parent-0',
  ))?.toolUseResult
  expect(parent?.status).toBe('completed')
}, 30_000)

test('healthy background script returns a task receipt, permits a new turn, and durably delivers final output', async () => {
  const evidence = await scenario('background')
  expect(evidence.firstTurnFenced).toBe(false)
  expect(evidence.auditWasLive).toBe(true)
  const initial = Object.values(evidence.firstTurnTasks).filter((task: any) => task.type === 'code_mode') as any[]
  expect(initial).toHaveLength(1)
  expect(initial[0].settled).toBe(false)
  const task = Object.values(evidence.tasks).find((task: any) => task.type === 'code_mode') as any
  expect(task.delivery).toBe('delivered')
  expect(task.status).toBe('completed')
  expect(task.outputArchived).toBe(true)
  expect(task.receipt).toBeUndefined()
  expect(evidence.backgroundFile).toBe('background-done')
  const results = evidence.transcript.filter((message: any) => message.toolUseResult?.kind === 'code-mode').map((message: any) => message.toolUseResult)
  expect(results.some((result: any) => result.status === 'running' && result.taskId === task.id)).toBe(true)
  expect(results.some((result: any) => result.status === 'completed' && result.taskId === task.id)).toBe(true)
  expect(results.find((result: any) => result.status === 'completed' && result.taskId === task.id).output).toContain('selected-background')
  expect(results.find((result: any) => result.cellId === 'cell-2').output).toContain('background-state')
  const selected = evidence.transcript.find((message: any) =>
    message.toolUseResult?.taskId === task.id && message.toolUseResult?.status === 'completed')
  expect(selected.origin.kind).toBe('task-notification')
  expect(selected.toolUseResult.output).toContain(evidence.selectedBackground)
  const frame = /<background-code-mode-data>\n([^\n]*)\n<\/background-code-mode-data>/
  expect(JSON.parse(selected.message.content.match(frame)[1])).toBe(selected.toolUseResult.output)
  expect(selected.message.content.match(/<\/background-code-mode-data>/g)).toHaveLength(1)
  expect(evidence.classifierHistory).not.toContain('Background Code Mode selected output follows as JSON-encoded')
  expect(evidence.classifierHistory).toContain('User: HUMAN-FOLLOW-UP: explain the result, not approval.')
  const human = evidence.transcript.find((message: any) => message.message?.content === 'HUMAN-FOLLOW-UP: explain the result, not approval.')
  expect(human.origin).toBeUndefined()
  expect(human.isMeta).not.toBe(true)
  for (const provider of ['firstParty', 'openai']) {
    const text = evidence.normalized[provider].flatMap((message: any) =>
      typeof message.content === 'string' ? [message.content] : message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text)).join('\n')
    expect(text).toContain('SYSTEM NOTIFICATION (NOT USER INPUT)')
    expect(JSON.parse(text.match(frame)![1])).toBe(selected.toolUseResult.output)
    expect(text.indexOf('HUMAN-FOLLOW-UP:')).toBeGreaterThan(text.indexOf('</background-code-mode-data>'))
  }
  expect(JSON.stringify(evidence.modelBodies[4].messages)).toContain('SYSTEM NOTIFICATION (NOT USER INPUT)')
  expect(JSON.stringify(evidence.modelBodies[4].messages)).toContain('HUMAN-FOLLOW-UP:')
  expect(evidence.transcript.filter((message: any) => message.codeMode).every((message: any) => message.isVirtual)).toBe(true)
}, 30_000)

test('TaskStop cancels a real background Bash effect and fences until its receipt is accepted', async () => {
  const evidence = await scenario('background-cancel')
  const task = Object.values(evidence.tasks).find((task: any) => task.type === 'code_mode') as any
  expect(evidence.firstTurnFenced).toBe(false)
  expect(evidence.sawFence).toBe(true)
  expect(task.cancellationRequested).toBe(true)
  expect(task.status).toBe('killed')
  expect(evidence.transcript.some((message: any) => message.toolUseResult?.taskId === task.id && message.toolUseResult.status === 'cancelled')).toBe(true)
  expect(task.delivery).toBe('delivered')
  expect(evidence.forbidden).toBeNull()
  expect(evidence.finalFence).toBe(false)
  expect(evidence.requests).toBe(4)
  expect(evidence.selectedReceiptsOnSavedChain).toHaveLength(1)
  expect(JSON.stringify(evidence.modelBodies[3].messages)).toContain('Background Code Mode selected output')
  expect(JSON.stringify(evidence.transcript)).not.toContain('Some tool actions have not finished')
}, 30_000)

test('finished Scripts free their slots before the launching turn ends', async () => {
  const evidence = await scenario('background-mid-turn-quota')
  expect(evidence.midTurnTasks).toHaveLength(8)
  expect(evidence.midTurnTasks.map((task: any) => task.delivery)).toEqual(Array(8).fill('delivered'))
  expect(evidence.workspaceAdmission).not.toBe('stopping')
  expect(Object.values(evidence.tasks)).toHaveLength(9)
  expect(evidence.selectedReceiptsOnSavedChain).toHaveLength(9)
  expect(new Set(evidence.selectedReceiptsOnSavedChain).size).toBe(9)
  expect(JSON.stringify(evidence.modelBodies[16].messages)).toContain('mid-turn-7')
}, 30_000)

test('a Script outcome already seen by the model does not enqueue a follow-up turn', async () => {
  const evidence = await scenario('background-mid-turn-quota')
  expect(evidence.completionNotifications).toBe(0)
}, 30_000)

test('running Scripts still occupy their slots and fence workspace changes', async () => {
  const evidence = await scenario('background-running-quota')
  expect(evidence.midTurnTasks.map((task: any) => task.status)).toEqual(Array(8).fill('running'))
  expect(evidence.workspaceAdmission).toBe('stopping')
  expect(JSON.stringify(evidence.modelBodies[9].messages)).toContain('At most eight background cells may await delivery')
  expect(Object.values(evidence.tasks).every((task: any) => task.delivery === 'delivered')).toBe(true)
}, 30_000)

test('failed durable background publication retries original receipts without repeating effects', async () => {
  const evidence = await scenario('background-delivery-failure')
  const task = Object.values(evidence.tasks).find((task: any) => task.type === 'code_mode') as any
  expect(evidence.receiptFailures).toBeGreaterThan(0)
  expect(evidence.sawFence).toBe(true)
  expect(evidence.effects).toBe('x')
  expect(task.delivery).toBe('delivered')
  expect(task.status).toBe('completed')
  expect(evidence.finalFence).toBe(false)
  const uuids = evidence.transcript.map((message: any) => message.uuid)
  expect(new Set(uuids).size).toBe(uuids.length)
}, 30_000)

test('failed worker archive remains reachable from the parent retry after worker finalization', async () => {
  const evidence = await scenario('worker-background-archive')
  expect(evidence.workerEffects).toBe('x')
  expect(evidence.selectedDeliveries).toBe(1)
  expect(evidence.failedWorkerArchive.delivery).toBe('failed')
  expect(evidence.failedWorkerArchive.receipt.output).toContain('worker background finished')
  const task = Object.values(evidence.tasks).find((task: any) => task.type === 'code_mode') as any
  expect(task.delivery).toBe('delivered')
  expect(task.outputArchived).toBe(true)
  expect(task.receipt).toBeUndefined()
  expect(task.owner.agentId).toBeTruthy()
}, 30_000)

for (const mode of ['durable', 'ephemeral']) {
  test(`background Script receipts still settle after compaction in a ${mode} session`, async () => {
    const evidence = await scenario(mode === 'ephemeral' ? 'background-compaction-ephemeral' : 'background-compaction')
    const task = Object.values(evidence.tasks).find((task: any) => task.type === 'code_mode') as any
    expect(evidence.compactedLauncher).toBe(true)
    expect(evidence.effects).toBe('x')
    expect(task.delivery).toBe('delivered')
    expect(evidence.selectedSinkDeliveries).toBe(1)
    expect(evidence.postCompactionTurnFailure).toBeUndefined()
  }, 30_000)
}

test('durably delivered worker Scripts free their slots before the worker ends', async () => {
  const evidence = await scenario('worker-background-mid-run-quota')
  expect(evidence.workerRequests).toHaveLength(19)
  const beforeNinth = evidence.workerRequests[16].messages.flatMap((message: any) =>
    Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }])
  const selected = beforeNinth.filter((block: any) => block.type === 'text' && block.text.includes('<background-code-mode-data>'))
  expect(selected).toHaveLength(8)
  for (let index = 0; index < 8; index++) {
    expect(selected.filter((block: any) => block.text.includes(`worker-quota-result-${index}`))).toHaveLength(1)
  }
  expect(evidence.workerMidRunTasks.map((task: any) => task.status)).toEqual(Array(8).fill('completed'))
  expect(evidence.workerMidRunTasks.map((task: any) => task.delivery)).toEqual(Array(8).fill('delivered'))
  expect(evidence.workerMidRunReceipts).toHaveLength(8)
  expect(new Set(evidence.workerMidRunReceipts).size).toBe(8)
  expect(Object.values(evidence.tasks)).toHaveLength(9)
  expect(Object.values(evidence.tasks).every((task: any) => task.delivery === 'delivered')).toBe(true)
  expect(JSON.stringify(evidence.workerRequests[18].messages)).toContain('worker-quota-result-8')
  expect(evidence.workerDuplicateRows).toBe(0)
  expect(evidence.workerChainHitCycle).toBe(false)
  const chain = new Map(evidence.workerAuditChain.map((row: any) => [row.uuid, row]))
  const receipts = evidence.workerAuditChain.filter((row: any) => row.codeModeReceipt && row.toolUseResult?.status === 'completed' &&
    typeof row.message.content === 'string' && row.message.content.includes('<background-code-mode-data>'))
  expect(receipts).toHaveLength(9)
  expect(evidence.workerPublishedSelectedRows).toHaveLength(9)
  expect(new Set(evidence.workerPublishedSelectedRows)).toEqual(new Set(receipts.map((row: any) => row.uuid)))
  for (const receipt of receipts) {
    const launch = chain.get(receipt.sourceToolAssistantUUID) as any
    expect(launch?.type).toBe('assistant')
    expect(launch.message.content.some((block: any) => block.id === receipt.codeModeReceipt.cellId && block.input?.run_in_background)).toBe(true)
  }
}, 30_000)

test('worker retries an unsuccessful sidechain sync before releasing the receipt', async () => {
  const evidence = await scenario('worker-background-checkpoint-retry')
  expect(evidence.failedCheckpoint).toEqual({ delivery: 'delivering', fenced: true })
  expect(evidence.checkpointAttempts).toBeGreaterThanOrEqual(2)
  expect(evidence.workerRequests).toHaveLength(3)
  expect(JSON.stringify(evidence.workerRequests[2].messages)).toContain('worker checkpoint retry result')
  const [task] = Object.values(evidence.tasks) as any[]
  expect(task.delivery).toBe('delivered')
  expect(task.outputArchived).toBe(true)
  expect(evidence.workerDuplicateRows).toBe(0)
  expect(evidence.workerChainHitCycle).toBe(false)
  expect(evidence.workerPublishedSelectedRows).toHaveLength(1)
  expect(evidence.workerFinalizedRows).toEqual([{ stopReason: 'end_turn', outputTokens: 12 }])
}, 30_000)

test('worker saves each background Script receipt once when its query loop already recorded it', async () => {
  const evidence = await scenario('worker-background-ancestry')
  expect(evidence.workerEffects).toBe('x')
  expect(evidence.workerRequests).toHaveLength(3)
  expect(JSON.stringify(evidence.workerRequests[2].messages)).toContain('worker background finished')
  expect(evidence.workerDuplicateRows).toBe(0)
  expect(evidence.workerChainHitCycle).toBe(false)
  expect(evidence.workerAuditChain.some((row: any) => row.type === 'assistant' &&
    row.message.content.some((block: any) => block.type === 'tool_use' && block.id === 'worker-0'))).toBe(true)
  expect(evidence.recoveredLegacyWorkerLaunch).toBe(true)
  const savedAuditIds = evidence.workerAuditChain.filter((row: any) => row.codeMode).map((row: any) => row.uuid)
  expect(evidence.workerPublishedAuditRows).toHaveLength(savedAuditIds.length)
  expect(new Set(evidence.workerPublishedAuditRows)).toEqual(new Set(savedAuditIds))
}, 30_000)

test('rewinding a desktop conversation discards the old Script bindings', async () => {
  const evidence = await scenario('rewind')
  const result = evidence.transcript.find((row: any) => row.toolUseResult?.cellId === 'cell-2').toolUseResult
  expect(result.status).toBe('completed')
  expect(result.output).toContain('{"value":null}')
  expect(evidence.transcript.some((row: any) => row.toolUseResult?.cellId === 'cell-0')).toBe(false)
}, 30_000)

test('rewind and Clear preserve the running Script until its outcome is saved', async () => {
  const evidence = await scenario('background-rewind')
  expect(evidence.backgroundRewindRefusal).toContain('Finish or stop background Scripts')
  expect(evidence.backgroundClearRefusal).toContain('Finish or stop background Scripts')
  expect(evidence.effects).toBe('x')
  expect(evidence.selectedSinkDeliveries).toBe(1)
}, 30_000)

test('background quota ignores legacy receipts from an earlier session and still limits the current session', async () => {
  const foreign = await scenario('background-quota-foreign')
  expect(foreign.selectedSinkDeliveries).toBe(1)
  const current = await scenario('background-quota-current')
  expect(current.selectedSinkDeliveries).toBe(0)
  expect(JSON.stringify(current.transcript)).toContain('Background script receipts are awaiting delivery')
}, 30_000)

test('separate stream-json inputs share one Script interpreter in the same headless session', async () => {
  const evidence = await scenario('headless-persistence')
  const results = evidence.frames.flatMap((frame: any) => frame.tool_use_result?.kind === 'code-mode' ? [frame.tool_use_result] : [])
  expect(evidence.frames.filter((frame: any) => frame.type === 'result')).toHaveLength(2)
  expect(results).toHaveLength(2)
  expect(results[1].output).toContain('{"value":"saved"}')
  expect(results[1].generation).toBe(results[0].generation)
}, 30_000)

for (const recovery of ['retry', 'newturn', 'close']) {
  test(`background archive failure retains host ownership and recovers through production ${recovery} without replay`, async () => {
    const evidence = await scenario(`background-archive-${recovery}`)
    expect(evidence.effects).toBe('x')
    expect(evidence.selectedSinkDeliveries).toBe(1)
    expect(evidence.failedArchiveTask.delivery).toBe('failed')
    expect(evidence.failedArchiveTask.cancellationRequested).toBe(false)
    expect(evidence.failedArchiveTask.receipt.output).toContain('selected-background')
    expect(evidence.failedArchiveTask.outputArchived).not.toBe(true)
    expect(evidence.failedHostTracking).toEqual({ deliveries: 1, cancellations: 1, active: 0 })
    expect(evidence.finalHostTracking).toEqual({ deliveries: 0, cancellations: 0, active: 0 })
    const task = Object.values(evidence.tasks).find((task: any) => task.type === 'code_mode') as any
    expect(task.delivery).toBe('delivered')
    expect(task.outputArchived).toBe(true)
    expect(task.receipt).toBeUndefined()
    expect(task.cancellationRequested).toBe(false)
    expect(task.archiveIntegrity.bytes).toBeGreaterThan(0)
    expect(evidence.firstTurnFenced).toBe(false)
    expect(evidence.finalFence).toBe(false)
    if (recovery === 'close') {
      expect(evidence.closeFailure).toContain('Error')
      expect(evidence.failedCloseTracking).toEqual({ deliveries: 1, cancellations: 1, active: 0 })
      // Closed incarnations do not enqueue notifications into a later conversation.
      expect(evidence.completionNotifications).toBe(0)
    } else {
      expect(evidence.completionNotifications).toBe(recovery === 'newturn' ? 0 : 1)
      if (recovery === 'newturn') expect(JSON.stringify(evidence.modelBodies.at(-1).messages)).toContain('selected-background')
      expect(evidence.sawFence).toBe(false)
    }
  }, 30_000)
}

test('direct unsafe tools and detached guest tools share serialization without holding the outer REPL lane', async () => {
  const evidence = await scenario('background-direct')
  expect(evidence.firstTurnFenced).toBe(false)
  expect(evidence.effectOrder).toBe('background-startbackground-endforeground')
  expect(evidence.sawFence).toBe(false)
  expect(evidence.finalFence).toBe(false)
}, 30_000)

test('an explicit background ask retains the real permission UI after its launching turn ends', async () => {
  const evidence = await scenario('background-approval')
  expect(evidence.approvalWasAfterTurn).toBe(true)
  expect(evidence.permissionRequests).toHaveLength(1)
  expect(evidence.approvalFile).toBe('approved')
  const task = Object.values(evidence.tasks).find((task: any) => task.type === 'code_mode') as any
  expect(task.status).toBe('completed')
  expect(task.delivery).toBe('delivered')
}, 30_000)

test('approval feedback reaches the model separately while the approved Bash and next child run', async () => {
  const evidence = await scenario('feedback')
  expect(evidence.permissionRequests).toHaveLength(1)
  const [result] = scriptResults(evidence)
  expect(result).toMatchObject({
    status: 'completed', calls: [{ name: 'Bash', status: 'completed' }, { name: 'Write', status: 'completed' }],
  })
  expect(evidence.requestedFile).toBe('requested')
  expect(evidence.continuedFile).toBe('continued')
  expect(result.output).not.toContain('APPROVAL-FEEDBACK-INSTRUCTION')
  expectSingleModelContext(evidence, 1, 'APPROVAL-FEEDBACK-INSTRUCTION')
}, 30_000)

test('a commented human refusal remains authenticated and blocks only its own Script child', async () => {
  const evidence = await scenario('refusal')
  expect(scriptResults(evidence)[0]).toMatchObject({
    status: 'completed', output: expect.stringContaining('Caught the refused call'),
    calls: [{ name: 'Bash', result: { isError: true } }, { name: 'Write', status: 'completed' }],
  })
  expect(evidence.permissionRequests).toHaveLength(1)
  expect(evidence.requestedFile).toBeNull()
  expect(evidence.continuedFile).toBe('continued')
  const refusal = evidence.transcript.find((message: any) => message.permissionDecision?.outcome === 'rejected-by-user')
  expect(refusal).toMatchObject({
    isVirtual: true,
    permissionDecision: { humanDisposition: 'correction', humanFeedback: 'REFUSAL-COMMENT: Use the other local file.' },
  })
  expect(evidence.transcript.some((message: any) => message.uuid === refusal.permissionDecision.assistantUuid && message.codeMode)).toBe(true)
  expect(modelBlocks(evidence, 1).filter((block: any) => block.type === 'text' && block.text.includes('REFUSAL-COMMENT'))).toHaveLength(1)
  expect(evidence.requestRefusals[0]).toEqual([])
  expect(evidence.requestRefusals[1]).toEqual([refusal.permissionDecision])
  expect(modelBlocks(evidence, 1).some((block: any) =>
    block.id === refusal.permissionDecision.toolUseId || block.tool_use_id === refusal.permissionDecision.toolUseId)).toBe(false)
}, 30_000)

test('Stop at the permission prompt still prevents later children despite a guest catch', async () => {
  const evidence = await scenario('refusal-stop')
  expect(evidence.permissionRequests).toHaveLength(1)
  expect(evidence.requestedFile).toBeNull()
  expect(evidence.continuedFile).toBeNull()
  expect(scriptResults(evidence)[0]).toMatchObject({
    status: 'blocked', calls: [{ name: 'Bash', status: 'blocked' }, { name: 'Write', status: 'blocked' }],
  })
  const refusal = evidence.transcript.find((message: any) => message.permissionDecision?.outcome === 'rejected-by-user')
  expect(refusal).toMatchObject({ isVirtual: true, permissionDecision: { version: 1, outcome: 'rejected-by-user' } })
  expect(refusal.permissionDecision).not.toHaveProperty('humanDisposition')
}, 30_000)

test('stdout-only tool hook output remains audit data without stopping later Script children', async () => {
  const evidence = await scenario('hook-stdout')
  const [result] = scriptResults(evidence)
  expect(result).toMatchObject({
    status: 'completed', calls: [{ name: 'Bash', status: 'completed' }, { name: 'Write', status: 'completed' }],
  })
  expect(evidence.requestedFile).toBe('hook-triggered')
  expect(evidence.continuedFile).toBe('continued')
  expect(result.output).not.toContain('FIXTURE-HOOK-STDOUT')
  expect(evidence.transcript.filter((message: any) => message.type === 'attachment' &&
    message.attachment.type === 'hook_success' && message.attachment.content === 'FIXTURE-HOOK-STDOUT')).toHaveLength(1)
  expect(JSON.stringify(evidence.modelBodies[1].messages)).not.toContain('FIXTURE-HOOK-STDOUT')
}, 30_000)

test('a tool hook context note reaches the model once without stopping later Script children', async () => {
  const evidence = await scenario('hook-context')
  expect(evidence.continuedFile).toBe('continued')
  expect(scriptResults(evidence)[0].status).toBe('completed')
  expectSingleModelContext(evidence, 1, 'FIXTURE-HOOK-CONTEXT')
}, 30_000)

test('a tool hook with continue:false stops later Script children', async () => {
  const evidence = await scenario('hook-stop')
  expect(evidence.requestedFile).toBe('hook-triggered')
  expect(evidence.continuedFile).toBeNull()
  expect(scriptResults(evidence)[0]).toMatchObject({
    status: 'yielded', calls: [{ name: 'Bash', status: 'completed' }, { name: 'Write', status: 'blocked' }],
  })
  expect(evidence.transcript.filter((message: any) => message.type === 'attachment' &&
    message.attachment.type === 'hook_stopped_continuation' && message.attachment.message === 'FIXTURE-HOOK-STOP')).toHaveLength(1)
}, 30_000)

for (const scenarioName of ['hook-stop-queued', 'hook-stop-streamed', 'hook-failure-stop']) {
  test(`${scenarioName} settles the current batch without another model request`, async () => {
    const evidence = await scenario(scenarioName)
    expect(evidence.firstTurnRequests).toBe(1)
    expect(evidence.requestedFile).toBe('hook-triggered')
    expect(evidence.continuedFile).toBeNull()
    expect(evidence.forbidden).toBeNull()
    expect(evidence.transcript.filter((message: any) => message.type === 'attachment' &&
      message.attachment.type === 'hook_stopped_continuation')).toHaveLength(1)
    if (scenarioName !== 'hook-failure-stop') {
      expect(evidence.transcript.some((message: any) => message.type === 'user' &&
        message.message.content.some?.((block: any) => block.tool_use_id === 'queued-script' && block.is_error))).toBe(true)
    }
    if (scenarioName === 'hook-stop-streamed') expect(evidence.earlyHookStop).toBe(true)
  }, 30_000)
}

test('oversized Auto source is rejected before review or effects rather than reviewed as a truncated prefix', async () => {
  const evidence = await scenario('auto-limit')
  expect(evidence.forbidden).toBeNull()
  expect(evidence.modelBodies).toHaveLength(2)
  expect(evidence.modelBodies.some((body: any) => body.tool_choice?.name)).toBe(false)
  expect(JSON.stringify(evidence.transcript.filter((message: any) => message.type === 'user'))).toContain('too large for one automatic review')
  expect(evidence.transcript.some((message: any) => message.codeMode)).toBe(false)
}, 30_000)
