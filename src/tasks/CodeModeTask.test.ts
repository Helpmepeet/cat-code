import { afterEach, expect, test } from 'bun:test'
import type { AppState } from '../state/AppState.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { applyTaskEvictions, evictTerminalTask, generateTaskAttachments } from '../utils/task/framework.js'
import { getCodeModeExecutionPhase, projectCodeModeTaskOutput, type CodeModeTaskState } from './CodeModeTask.js'
import type { ToolUseContext } from '../Tool.js'
const { registerCodeModeTask: registerOwnedCodeModeTask, CodeModeTask, drainCodeModeTasks, assertCodeModeTaskAccess, waitForCodeModeTaskSettlement } = await import('./CodeModeTask.js')
import type { CodeModeResult } from '../tools/REPLTool/codeModeHost.js'
import { cleanupTaskOutput, getTaskOutput } from '../utils/task/diskOutput.js'
const artifacts = new Set<string>()
function registerCodeModeTask<T>(options: Parameters<typeof registerOwnedCodeModeTask<T>>[0]) {
  const handle = registerOwnedCodeModeTask(options)
  artifacts.add(handle.taskId)
  return handle
}
afterEach(async () => {
  await Promise.all([...artifacts].map(id => cleanupTaskOutput(id)))
  artifacts.clear()
})

function fixture(agentId?: string, sessionId: string = crypto.randomUUID(), cellId = 'cell') {
  let state = getDefaultAppState()
  const owner = { sessionId, agentId, workerRunId: agentId ? crypto.randomUUID() : undefined }
  let resolve!: (value: { result: CodeModeResult; value: number }) => void
  const completion = new Promise<{ result: CodeModeResult; value: number }>(r => { resolve = r })
  let cancelled = 0
  const setAppState = (update: (prev: typeof state) => typeof state) => { state = update(state) }
  const handle = registerCodeModeTask({ owner, cellId, generation: 'gen', description: 'test', setAppState, completion, cancel: () => { cancelled++ } })
  const result: CodeModeResult = { kind: 'code-mode', cellId, generation: 'gen', description: 'test', code: 'write()', status: 'completed', output: 'selected', calls: [], changedFiles: [] }
  return { owner, handle, result, resolve, setAppState, state: () => state.tasks[handle.taskId] as CodeModeTaskState, cancelled: () => cancelled }
}

test('launch is running; cancellation does not claim host effects settled', async () => {
  const f = fixture()
  expect(f.state().status).toBe('running')
  expect(f.state().executionPhase).toBe('queued')
  await CodeModeTask.kill(f.handle.taskId, f.setAppState)
  await f.handle.cancel()
  expect(f.cancelled()).toBe(1)
  expect(f.state().cancellationRequested).toBe(true)
  f.handle.markExecuting()
  expect(f.state().executionPhase).toBe('queued')
  expect(f.state().settled).toBe(false)
  expect(f.state().status).toBe('running')
  f.resolve({ result: { ...f.result, status: 'cancelled' }, value: 1 })
  await f.handle.settled
  expect(f.state().status).toBe('killed')
  await f.handle.deliver(async () => {})
})

test('task output distinguishes a scheduler wait from interpreter admission and clears it at settlement', async () => {
  const f = fixture()
  const wait = { name: 'Read', blockingTaskId: 'script-a' }
  f.handle.setWaitingForTool(wait)
  expect(getCodeModeExecutionPhase(f.state())).toBe('queued')
  f.handle.markExecuting()
  expect(getCodeModeExecutionPhase(f.state())).toBe('executing')
  f.handle.setWaitingForTool(wait)
  expect(projectCodeModeTaskOutput(f.state())).toMatchObject({ executionPhase: 'waiting_for_tool', waitingForTool: wait })
  const previous = f.state()
  f.handle.setWaitingForTool({ ...wait })
  expect(f.state()).toBe(previous)
  f.handle.setWaitingForTool()
  expect(projectCodeModeTaskOutput(f.state()).executionPhase).toBe('executing')
  expect(projectCodeModeTaskOutput(f.state())).not.toHaveProperty('waitingForTool')
  f.handle.setWaitingForTool(wait)
  f.resolve({ result: f.result, value: 1 })
  await f.handle.settled
  f.handle.setWaitingForTool(wait)
  expect(projectCodeModeTaskOutput(f.state()).executionPhase).toBe('settled')
  expect(projectCodeModeTaskOutput(f.state())).not.toHaveProperty('waitingForTool')
  await f.handle.deliver(async () => {})
})

test('failed durable delivery retains exact outcome and retry never reruns effects', async () => {
  const f = fixture()
  f.handle.updateReceipt({ ...f.result, status: 'running', output: 'partial' })
  expect(f.state().receipt?.output).toBe('partial')
  f.resolve({ result: f.result, value: 42 })
  await f.handle.settled
  await expect(f.handle.deliver(async () => { throw new Error('disk failed') })).rejects.toThrow('disk failed')
  expect(f.state().delivery).toBe('failed')
  expect(f.handle.getOutcome()?.value).toBe(42)
  let received = 0
  await f.handle.deliver(async outcome => { received = outcome.value })
  expect(received).toBe(42)
  expect(f.state().delivery).toBe('delivered')
  expect(f.cancelled()).toBe(0)
})

test('owner drain closes only its incarnation and waits for settlement and delivery', async () => {
  const f = fixture('worker')
  const other = fixture('worker')
  let delivered = false
  const drain = drainCodeModeTasks(f.owner, async (_, outcome) => { expect(outcome.result.output).toBe('selected'); delivered = true }, true)
  await Promise.resolve()
  expect(delivered).toBe(false)
  expect(other.cancelled()).toBe(0)
  f.resolve({ result: f.result, value: 1 })
  await drain
  expect(delivered).toBe(true)
  expect(f.state().delivery).toBe('delivered')
  other.resolve({ result: other.result, value: 2 })
  await other.handle.deliver(async () => {})
})

test('normal task controls reject cross-session and sibling-worker access', async () => {
  const f = fixture('worker')
  expect(() => assertCodeModeTaskAccess(f.state(), f.owner.sessionId, 'other')).toThrow('another owner')
  expect(() => assertCodeModeTaskAccess(f.state(), 'other')).toThrow('another owner')
  expect(() => assertCodeModeTaskAccess(f.state(), f.owner.sessionId)).not.toThrow()
  expect(() => assertCodeModeTaskAccess(f.state(), f.owner.sessionId, 'worker')).not.toThrow()
  expect(() => assertCodeModeTaskAccess(f.state(), f.owner.sessionId, 'worker', 'old-run')).toThrow('another owner')
  expect(() => assertCodeModeTaskAccess(f.state(), f.owner.sessionId, 'worker', f.owner.workerRunId)).not.toThrow()
  f.resolve({ result: f.result, value: 1 })
  await f.handle.deliver(async () => {})
})

test('owner drain delivery failure retains ownership and can retry', async () => {
  const f = fixture('worker')
  f.resolve({ result: { ...f.result, status: 'failed', error: 'command failed' }, value: 7 })
  await expect(drainCodeModeTasks(f.owner, async () => { throw new Error('not durable') })).rejects.toThrow('not durable')
  expect(f.state().receipt?.error).toBe('command failed')
  expect(f.state().delivery).toBe('failed')
  await drainCodeModeTasks(f.owner, async (_, outcome) => { expect(outcome.value).toBe(7) })
  expect(f.state().delivery).toBe('delivered')
})

test('background adapter adopts the host promise and preserves messages on delivery', async () => {
  const { backgroundCodeModeCell } = await import('../tools/REPLTool/codeModeBackground.js')
  let state = getDefaultAppState()
  const context = { setAppState: (update: (s: AppState) => AppState) => { state = update(state) } } as ToolUseContext
  let resolve!: (value: import('../tools/REPLTool/codeModeBackground.js').CodeModeHostCompletion) => void
  const completion = new Promise<import('../tools/REPLTool/codeModeBackground.js').CodeModeHostCompletion>(r => { resolve = r })
  const handle = backgroundCodeModeCell({ owner: { sessionId: crypto.randomUUID() }, cellId: 'c', generation: 'g', description: 'adopt', context, completion, cancel: () => {} })
  artifacts.add(handle.taskId)
  expect(handle.receipt.status).toBe('running')
  expect(state.tasks[handle.taskId]?.status).toBe('running')
  const result: CodeModeResult = { kind: 'code-mode', cellId: 'c', generation: 'g', description: 'adopt', code: 'effect()', status: 'completed', output: 'done', calls: [], changedFiles: [] }
  const messages: import('../types/message.js').Message[] = []
  resolve({ result, messages })
  await handle.deliver(async value => {
    expect(value.messages).toBe(messages)
    expect(value.result.output).toBe('done')
  })
})

test('host rejection requires durable failure delivery and never fabricates a receipt', async () => {
  let state = getDefaultAppState()
  const failure = new Error('host transport lost')
  const handle = registerCodeModeTask({ owner: { sessionId: crypto.randomUUID() }, cellId: 'c', generation: 'g', description: 'rejected', setAppState: update => { state = update(state) }, completion: Promise.reject(failure), cancel: () => {} })
  await handle.settled
  expect(handle.getOutcome()).toBeUndefined()
  expect(handle.getFailure()).toBe(failure)
  await expect(handle.deliver(async () => {})).rejects.toThrow('durable failure sink')
  expect((state.tasks[handle.taskId] as CodeModeTaskState).delivery).toBe('failed')
  await handle.deliver(async () => { throw new Error('unexpected success') }, async error => { expect(error).toBe(failure) })
  expect((state.tasks[handle.taskId] as CodeModeTaskState).delivery).toBe('delivered')
})

test('normal task garbage collection cannot drop a Code Mode receipt or its owner', async () => {
  const f = fixture()
  f.resolve({ result: f.result, value: 1 })
  await f.handle.settled
  f.setAppState(prev => ({ ...prev, tasks: { ...prev.tasks, [f.handle.taskId]: { ...prev.tasks[f.handle.taskId]!, notified: true } } }))
  let state = getDefaultAppState()
  state = { ...state, tasks: { [f.handle.taskId]: f.state() } }
  expect(generateTaskAttachments(state).evictedTaskIds).not.toContain(f.handle.taskId)
  const set = (update: (s: AppState) => AppState) => { state = update(state) }
  evictTerminalTask(f.handle.taskId, set)
  applyTaskEvictions(set, [f.handle.taskId])
  expect(state.tasks[f.handle.taskId]).toBeDefined()
  await f.handle.deliver(async () => {})
})

test('TaskOutput and TaskStop dispatch real Code Mode tasks without claiming cancellation settled', async () => {
  const { getSessionId } = await import('../bootstrap/state.js')
  const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
  const { TaskStopTool } = await import('../tools/TaskStopTool/TaskStopTool.js')
  let state = getDefaultAppState()
  const context = {
    getAppState: () => state,
    setAppState: (update: (s: AppState) => AppState) => { state = update(state) },
    abortController: new AbortController(),
  }
  let resolve!: (value: { result: CodeModeResult; value: null }) => void
  const completion = new Promise<{ result: CodeModeResult; value: null }>(r => { resolve = r })
  const handle = registerCodeModeTask({ owner: { sessionId: getSessionId() }, cellId: 'control', generation: 'gen', description: 'controlled cell', completion, cancel: () => {}, setAppState: context.setAppState })
  const read = () => TaskOutputTool.call({ task_id: handle.taskId, block: false, timeout: 0 }, context as never, undefined as never, undefined as never)
  expect((await read()).data.retrieval_status).toBe('not_ready')
  const stop = await TaskStopTool.call({ task_id: handle.taskId }, context as never)
  expect(stop.data.message).toContain('Cancellation requested')
  expect((await read()).data.task?.status).toBe('running')
  resolve({ result: { kind: 'code-mode', cellId: 'control', generation: 'gen', description: 'controlled cell', code: 'effect()', status: 'cancelled', output: 'partial effect receipt', calls: [], changedFiles: [] }, value: null })
  await handle.settled
  const output = (await read()).data
  expect(output.retrieval_status).toBe('success')
  expect(output.task?.output).toContain('partial effect receipt')
  expect(output.task?.output).toContain('\"settled\":true')
  await handle.deliver(async () => {})
})

test('TaskOutput returns accurate phases and rejects guest waits on a cell behind the same host lane', async () => {
  const { getSessionId } = await import('../bootstrap/state.js')
  const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
  const sessionId = getSessionId()
  const active = fixture(undefined, sessionId)
  const later = fixture(undefined, sessionId, 'later-cell')
  active.handle.markExecuting()
  const tasks = () => ({ [active.handle.taskId]: active.state(), [later.handle.taskId]: later.state() })
  const context = {
    abortController: new AbortController(),
    getAppState: () => ({ ...getDefaultAppState(), tasks: tasks() }),
    setAppState: active.setAppState,
    codeModeHost: { isCodeModeTaskOnCellLane: (task: CodeModeTaskState) => !!tasks()[task.id] },
  } as unknown as ToolUseContext
  const parent = { codeMode: { cellId: active.state().cellId, generation: active.state().generation } } as never
  const guestRead = (task_id: string, block: boolean, timeout = 30000) =>
    TaskOutputTool.call({ task_id, block, timeout }, context, undefined as never, parent)
  try {
    for (const [id, phase] of [[active.handle.taskId, 'executing'], [later.handle.taskId, 'queued']] as const) {
      const { data } = await guestRead(id, false)
      expect(data.retrieval_status).toBe('not_ready')
      expect(data.task?.executionPhase).toBe(phase)
      await expect(guestRead(id, true)).rejects.toThrow('holds the interpreter')
      expect((await guestRead(id, true, 0)).data.retrieval_status).toBe('timeout')
    }
    const directWait = TaskOutputTool.call(
      { task_id: active.handle.taskId, block: true, timeout: 30000 },
      context, undefined as never, undefined as never,
    )
    active.resolve({ result: active.result, value: 1 })
    const { data } = await directWait
    expect(data.retrieval_status).toBe('success')
    expect(data.task?.executionPhase).toBe('settled')
    expect(data.task?.output).toContain('"delivery":"pending"')
  } finally {
    active.resolve({ result: active.result, value: 1 })
    later.resolve({ result: later.result, value: 1 })
    await Promise.all([active.handle.deliver(async () => {}), later.handle.deliver(async () => {})])
  }
})

test('TaskOutput bypasses a held detached tool gate without waiting on its own cell lane', async () => {
  const { getSessionId } = await import('../bootstrap/state.js')
  const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
  const { acquireCodeModeToolLane, ownBackgroundToolLane } = await import('../services/tools/codeModeToolScheduling.js')
  const { runToolUse } = await import('../services/tools/toolExecution.js')
  const { createAssistantMessage } = await import('../utils/messages.js')
  const f = fixture(undefined, getSessionId(), 'gate-cell')
  f.handle.markExecuting()
  const context = {
    abortController: new AbortController(),
    readFileState: new Map(),
    getAppState: () => ({ ...getDefaultAppState(), tasks: { [f.handle.taskId]: f.state() } }),
    setAppState: f.setAppState,
    codeModeHost: { isCodeModeTaskOnCellLane: () => true, commitModelContext: () => {} },
    messages: [],
    options: {
      commands: [], debug: false, isNonInteractiveSession: true, mainLoopModel: 'test',
      tools: [TaskOutputTool], verbose: false, mcpClients: [], mcpResources: {},
    },
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as ToolUseContext
  const allow: Parameters<typeof runToolUse>[2] = async (_, input) => ({ behavior: 'allow', updatedInput: input })
  const execute = async (block: boolean, guest: boolean, onToolExecutionStart?: () => void) => {
    const use = {
      type: 'tool_use' as const, id: crypto.randomUUID(), name: 'TaskOutput',
      input: { task_id: f.handle.taskId, block, timeout: 30000 }, caller: { type: 'direct' as const },
    }
    const message = Object.assign(createAssistantMessage({ content: [use], isVirtual: guest ? true : undefined }),
      guest ? { codeMode: { cellId: f.state().cellId, generation: f.state().generation } } : {})
    const updates = []
    for await (const update of runToolUse(use, message, allow, { ...context, onToolExecutionStart })) {
      if (update.message) updates.push(update.message)
    }
    return JSON.stringify(updates)
  }
  const releaseOwner = ownBackgroundToolLane(context)
  const releaseGate = await acquireCodeModeToolLane(context)
  let directWait: Promise<string> | undefined
  async function beforeGateRelease<T>(operation: Promise<T>): Promise<T> {
    const deadline = Promise.withResolvers<never>()
    const timeout = setTimeout(() => deadline.reject(new Error('TaskOutput waited on the detached tool gate')), 1000)
    try {
      return await Promise.race([operation, deadline.promise])
    } finally {
      clearTimeout(timeout)
    }
  }
  try {
    expect(await beforeGateRelease(execute(false, true))).toContain('not_ready')
    expect(await beforeGateRelease(execute(true, true))).toContain('holds the interpreter')
    const started = Promise.withResolvers<void>()
    directWait = execute(true, false, started.resolve)
    await beforeGateRelease(started.promise)
    releaseGate?.release()
    f.resolve({ result: f.result, value: 1 })
    expect(await directWait).toContain('selected')
  } finally {
    releaseGate?.release()
    releaseOwner()
    f.resolve({ result: f.result, value: 1 })
    await directWait?.catch(() => {})
    await f.handle.deliver(async () => {})
  }
})

test('a subscriber can wait immediately at registration and settlement is bound to the exact task owner', async () => {
  let state = getDefaultAppState()
  const owner = { sessionId: crypto.randomUUID(), agentId: 'worker', workerRunId: 'current-worker-run' }
  const completion = Promise.withResolvers<{ result: CodeModeResult; value: null }>()
  const wait = Promise.withResolvers<void>()
  const abort = new AbortController()
  const result: CodeModeResult = {
    kind: 'code-mode', cellId: 'early-cell', generation: 'early-generation', description: 'test', code: 'effect()',
    status: 'completed', output: 'selected', calls: [], changedFiles: [],
  }
  const handle = registerCodeModeTask({
    owner, cellId: 'early-cell', generation: 'early-generation', description: 'test early waiter',
    setAppState: update => {
      const empty = !Object.keys(state.tasks).length
      state = update(state)
      if (!empty) return
      const task = Object.values(state.tasks)[0] as CodeModeTaskState
      waitForCodeModeTaskSettlement(task, owner.sessionId, owner.agentId, owner.workerRunId, 30000, abort.signal)
        .then(wait.resolve, wait.reject)
    },
    completion: completion.promise, cancel: () => {},
  })
  try {
    const row = state.tasks[handle.taskId] as CodeModeTaskState
    await expect(waitForCodeModeTaskSettlement(row, owner.sessionId, owner.agentId, 'old-run', 30000, abort.signal))
      .rejects.toThrow('another owner')
    await expect(waitForCodeModeTaskSettlement(row, 'other-session', undefined, undefined, 30000, abort.signal))
      .rejects.toThrow('another owner')
    let woke = false
    void wait.promise.then(() => { woke = true }, () => {})
    await Promise.resolve()
    expect(woke).toBe(false)
    handle.markExecuting()
    expect(woke).toBe(false)
    completion.resolve({ result, value: null })
    await wait.promise
    expect((state.tasks[handle.taskId] as CodeModeTaskState).settled).toBe(true)
  } finally {
    abort.abort()
    completion.resolve({ result, value: null })
    await handle.deliver(async () => {})
  }
})

test('published running audit is a snapshot; yielded is genuinely terminal evidence', async () => {
  const f = fixture()
  const running = { ...f.result, status: 'running' as const }
  f.handle.updateReceipt(running)
  const published = f.state().receipt!
  running.output = 'mutated later'
  running.changedFiles.push({ path: 'later.ts' })
  expect(published.output).toBe('selected')
  expect(published.changedFiles).toEqual([])
  f.resolve({ result: { ...f.result, status: 'yielded' }, value: 1 })
  await f.handle.settled
  expect(f.state().status).toBe('completed')
  expect(f.state().receipt?.status).toBe('yielded')
  expect(published.status).toBe('running')
  expect(f.state().receipt).not.toBe(published)
  await f.handle.deliver(async () => {})
})

test('many delivered cells across worker incarnations retain zero large payloads and old selected output stays addressable', async () => {
  const { getSessionId } = await import('../bootstrap/state.js')
  const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
  let state = getDefaultAppState()
  const setAppState = (update: (s: AppState) => AppState) => { state = update(state) }
  const sessionId = getSessionId()
  const bigAudit = 'PRIVATE_AUDIT_'.repeat(10_000)
  const selected = 'Selected result '.repeat(1000)
  const result: CodeModeResult = {
    kind: 'code-mode', cellId: 'cell', generation: 'generation', description: 'test',
    code: bigAudit, status: 'completed', output: selected,
    calls: [{ toolUseId: 'private-child', name: 'Read', input: bigAudit, result: bigAudit, status: 'completed' }],
    changedFiles: [{ path: 'selected.txt', additions: 1 }],
  }
  let finishRunning!: (value: { result: CodeModeResult; value: null }) => void
  const running = registerCodeModeTask({
    owner: { sessionId, agentId: 'live-worker', workerRunId: 'live-run' },
    cellId: 'cell', generation: 'generation', description: 'live', setAppState,
    completion: new Promise<{ result: CodeModeResult; value: null }>(resolve => { finishRunning = resolve }),
    cancel: () => {},
  })
  running.updateReceipt({ ...result, status: 'running' })
  const failedDelivery = registerCodeModeTask({
    owner: { sessionId, agentId: 'retry-worker', workerRunId: 'retry-run' },
    cellId: 'cell', generation: 'generation', description: 'retry', setAppState,
    completion: Promise.resolve({ result, value: null }), cancel: () => {},
  })
  await expect(failedDelivery.deliver(async () => { throw new Error('history unavailable') })).rejects.toThrow('history unavailable')
  const deliveredIds: string[] = []
  for (let i = 0; i < 48; i++) {
    const handle = registerCodeModeTask({
      owner: { sessionId, agentId: `worker-${i % 4}`, workerRunId: `incarnation-${i}` },
      cellId: 'cell', generation: 'generation', description: 'archived', setAppState,
      completion: Promise.resolve({ result, value: bigAudit }), cancel: () => {},
    })
    await handle.deliver(async outcome => { expect(outcome.result.calls[0]!.result).toBe(bigAudit) })
    deliveredIds.push(handle.taskId)
    expect(handle.getOutcome()).toBeUndefined()
    const tasks = Object.values(state.tasks) as CodeModeTaskState[]
    expect(tasks.filter(task => task.receipt !== undefined)).toHaveLength(2)
    const row = state.tasks[handle.taskId] as CodeModeTaskState
    expect(row.outputArchived).toBe(true)
    expect(JSON.stringify(row).length).toBeLessThan(1000)
  }
  expect((state.tasks[running.taskId] as CodeModeTaskState).settled).toBe(false)
  expect((state.tasks[failedDelivery.taskId] as CodeModeTaskState).receipt?.code).toBe(bigAudit)
  expect(failedDelivery.getOutcome()?.result.calls[0]!.result).toBe(bigAudit)
  const context = { getAppState: () => state, setAppState, abortController: new AbortController() }
  for (const block of [false, true]) {
    const read = await TaskOutputTool.call({ task_id: deliveredIds[0]!, block, timeout: 0 }, context as never, undefined as never, undefined as never)
    expect(read.data.retrieval_status).toBe('success')
    expect(JSON.parse(read.data.task!.output)).toMatchObject({
      output: selected, status: 'completed', delivery: 'delivered', partial: false,
      changedFiles: [{ path: 'selected.txt', additions: 1 }],
    })
    expect(read.data.task!.output).not.toContain('PRIVATE_AUDIT_')
  }
  finishRunning({ result, value: null })
  await running.deliver(async () => {})
  await failedDelivery.deliver(async () => {})
  expect((Object.values(state.tasks) as CodeModeTaskState[]).filter(task => task.receipt)).toHaveLength(0)
})

test('failed selected-output archival keeps the exact outcome owned and retryable', async () => {
  const { mkdir, rmdir } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  const f = fixture()
  f.resolve({ result: f.result, value: 9 })
  await f.handle.settled
  const path = f.state().outputFile
  await mkdir(dirname(path), { recursive: true })
  await mkdir(path)
  let accepted = 0
  try {
    await expect(f.handle.deliver(async () => { accepted++ })).rejects.toThrow()
    expect(f.state().delivery).toBe('failed')
    expect(f.state().outputArchived).not.toBe(true)
    expect(f.state().receipt?.output).toBe('selected')
    expect(f.handle.getOutcome()?.value).toBe(9)
    expect(accepted).toBe(1)
  } finally {
    await rmdir(path)
  }
  await f.handle.deliver(async () => { accepted++ })
  expect(accepted).toBe(1)
  expect(f.state().receipt).toBeUndefined()
  expect(f.handle.getOutcome()).toBeUndefined()
  expect(JSON.parse(await getTaskOutput(f.handle.taskId)).output).toBe('selected')
  await f.handle.deliver(async () => { throw new Error('must not redeliver') })
})

for (const kind of ['hardlink', 'symlink'] as const) {
  test(`archiving replaces a substituted ${kind} without modifying its unrelated target`, async () => {
    const { link, symlink, mkdir, mkdtemp, writeFile, readFile, stat, lstat, unlink, rmdir } = await import('node:fs/promises')
    const { dirname, join } = await import('node:path')
    const f = fixture()
    f.resolve({ result: f.result, value: 11 })
    await f.handle.settled
    const destination = f.state().outputFile
    await mkdir(dirname(destination), { recursive: true })
    const dir = await mkdtemp(join(dirname(destination), 'code-mode-archive-link-test-'))
    const target = join(dir, 'unrelated.txt')
    const original = 'Unrelated target must survive archive publication.\n'
    try {
      await writeFile(target, original, { flag: 'wx', mode: 0o600 })
      if (kind === 'hardlink') await link(target, destination)
      else await symlink(target, destination)
      expect(await readFile(destination, 'utf8')).toBe(original)
      await f.handle.deliver(async outcome => { expect(outcome.value).toBe(11) })
      expect(await readFile(target, 'utf8')).toBe(original)
      expect((await lstat(destination)).isSymbolicLink()).toBe(false)
      expect((await stat(destination)).ino).not.toBe((await stat(target)).ino)
      expect(JSON.parse(await getTaskOutput(f.handle.taskId)).output).toBe('selected')
      expect(f.state().delivery).toBe('delivered')
      expect(f.state().receipt).toBeUndefined()
    } finally {
      await unlink(target)
      await rmdir(dir)
    }
  })
}

for (const kind of ['symlink', 'hardlink', 'same-size-file'] as const) {
  test(`archived TaskOutput rejects a post-delivery ${kind} swap without exposing private bytes`, async () => {
    const { getSessionId } = await import('../bootstrap/state.js')
    const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
    const { link, symlink, mkdtemp, writeFile, readFile, unlink, rmdir } = await import('node:fs/promises')
    const { dirname, join } = await import('node:path')
    const f = fixture(undefined, getSessionId())
    f.resolve({ result: f.result, value: 1 })
    await f.handle.deliver(async () => {})
    const context = {
      getAppState: () => ({ ...getDefaultAppState(), tasks: { [f.handle.taskId]: f.state() } }),
      setAppState: f.setAppState,
      abortController: new AbortController(),
    }
    const read = (block: boolean) => TaskOutputTool.call(
      { task_id: f.handle.taskId, block, timeout: 0 }, context as never, undefined as never, undefined as never,
    )
    expect(JSON.parse((await read(false)).data.task!.output).output).toBe('selected')
    const identity = f.state().archiveIntegrity!
    expect(identity.sha256).toHaveLength(64)
    expect(f.state().receipt).toBeUndefined()
    const path = f.state().outputFile
    const dir = await mkdtemp(join(dirname(path), 'code-mode-private-read-test-'))
    const target = join(dir, 'private.txt')
    const marker = 'PRIVATE_ARTIFACT_SWAP_MARKER'
    const privateContent = marker.padEnd(identity.bytes, 'x')
    try {
      await writeFile(target, privateContent, { flag: 'wx', mode: 0o600 })
      await unlink(path)
      if (kind === 'symlink') await symlink(target, path)
      else if (kind === 'hardlink') await link(target, path)
      else await writeFile(path, privateContent, { flag: 'wx', mode: 0o600 })
      for (const block of [false, true]) {
        const result = await read(block)
        expect(result.data.task!.output).toBe('')
        expect(result.data.task!.error).toBe('Archived Code Mode output is unavailable.')
        const mapped = TaskOutputTool.mapToolResultToToolResultBlockParam(result.data, 'collect')
        expect(mapped.content).not.toContain(marker)
        expect(mapped.content).toContain('Archived Code Mode output is unavailable.')
      }
      expect(f.state().archiveIntegrity).toBe(identity)
      expect(await readFile(target, 'utf8')).toBe(privateContent)
    } finally {
      await unlink(path)
      await unlink(target)
      await rmdir(dir)
    }
  })
}
