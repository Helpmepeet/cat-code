import { expect, test } from 'bun:test'
import type { ToolUseContext } from '../../Tool.js'
import { createStore } from '../../state/store.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { CodeModeOwner, CodeModeTaskState } from '../../tasks/CodeModeTask.js'
import { enqueueAgentNotification } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { killTask } from '../../tasks/LocalShellTask/killShellTasks.js'
import type { TaskState } from '../../tasks/types.js'
import { createSignal } from '../../utils/signal.js'
import { updateTaskState } from '../../utils/task/framework.js'
import { TaskOutputTool } from '../TaskOutputTool/TaskOutputTool.js'
import { getPollQuietWaitMs, POLL_TOOL_NAME } from './constants.js'
import { PollTool, pollCodeMode } from './PollTool.js'

function testContext(agentId?: string) {
  const output = createSignal()
  const abortController = new AbortController()
  let owner: CodeModeOwner | undefined = { sessionId: 'app-session', workerRunId: 'current-run', agentId }
  const store = createStore(getDefaultAppState())
  let ready: CodeModeOwner | undefined
  let event: 'input' | 'notification' | undefined
  let subscribers = 0
  const context = {
    abortController,
    getAppState: store.getState,
    setAppState: store.setState,
    codeModePoll: {
      getQueuedEvent: () => event,
      getQuietWaitMs: () => getPollQuietWaitMs(undefined),
      getEarlierScriptCalls: () => [],
    },
    codeModeHost: {
      getPollOwner: () => owner,
      hasPendingBackgroundModelOutput: (caller: CodeModeOwner) => ready === caller,
      subscribeBackgroundModelOutput(listener: () => void) {
        subscribers++
        const unsubscribe = output.subscribe(listener)
        return () => { subscribers--; unsubscribe() }
      },
    },
  } as unknown as ToolUseContext

  const scriptTask = (id: string, taskOwner = owner!, patch: Partial<CodeModeTaskState> = {}) => {
    const row: CodeModeTaskState = {
      id, owner: taskOwner, cellId: 'cell', generation: 'generation', type: 'code_mode',
      description: 'private description', startTime: 0, outputFile: 'private file', outputOffset: 0,
      status: 'running', notified: false, settled: false, executionPhase: 'queued',
      delivery: 'pending', cancellationRequested: false, ...patch,
    }
    store.getState().tasks[id] = row
    return row
  }
  return {
    context, get tasks() { return store.getState().tasks },
    scriptTask, subscribers: () => subscribers,
    ready(taskOwner = owner!) { ready = taskOwner; output.emit() },
    rotate() { owner = { ...owner!, workerRunId: 'new-run' }; output.emit() },
    event(next: typeof event) { event = next; output.emit() },
  }
}

test('Poll takes an empty object and stays idle without owned work or a deliverable event', async () => {
  expect(PollTool.name).toBe(POLL_TOOL_NAME)
  expect(PollTool.inputSchema.safeParse({}).success).toBe(true)
  expect(PollTool.inputSchema.safeParse({ timeout_ms: 1 }).success).toBe(false)
  const f = testContext()
  f.scriptTask('foreign-session', { sessionId: 'foreign' })
  f.scriptTask('old-host', { sessionId: 'app-session', workerRunId: 'old' })
  f.scriptTask('worker-private', { sessionId: 'app-session', agentId: 'worker', workerRunId: 'current-run' })
  f.tasks.previous = {
    id: 'previous', type: 'local_agent', status: 'completed', isBackgrounded: true, notified: false,
  } as TaskState
  f.ready({ sessionId: 'app-session', workerRunId: 'old' })
  expect(await pollCodeMode(f.context)).toEqual({ reason: 'idle', pending: [] })
  expect(f.subscribers()).toBe(0)
})

test('Poll waits through output review and reports only owner-matched pending status', async () => {
  const f = testContext()
  f.scriptTask('settling', undefined, { status: 'completed', settled: true, delivery: 'pending' })
  f.scriptTask('next', undefined, { cancellationRequested: true })
  f.scriptTask('sibling', { sessionId: 'app-session', agentId: 'worker', workerRunId: 'current-run' })
  const pending = pollCodeMode(f.context, 1000)
  expect(f.subscribers()).toBe(1)
  f.ready({ sessionId: 'app-session', workerRunId: 'stale' })
  expect(f.subscribers()).toBe(1)
  f.ready()
  expect(await pending).toEqual({
    reason: 'script_completed', pending: [{ task_id: 'next', phase: 'queued', cancellation_requested: true }],
  })
  expect(f.subscribers()).toBe(0)
})

test.each(['input', 'notification'] as const)('Poll wakes for %s with an ordinary background task and leaves the event to query', async reason => {
  const f = testContext()
  f.tasks['ordinary-job'] = {
    id: 'ordinary-job', type: 'local_bash', isBackgrounded: true, notified: false, status: 'running',
  } as TaskState
  const pending = pollCodeMode(f.context, 1000)
  expect(f.subscribers()).toBe(1)
  f.event(reason)
  expect(f.subscribers()).toBe(0)
  expect(await pending).toEqual({ reason, pending: [] })
  expect(f.context.codeModePoll?.getQueuedEvent()).toBe(reason)
  expect(f.subscribers()).toBe(0)
})

test.each(['main', 'worker'])('Poll returns idle when the last shell for %s is stopped without a notification', async owner => {
  const agentId = owner === 'worker' ? owner : undefined
  const f = testContext(agentId)
  for (const id of ['first', 'last', 'sibling']) {
    f.tasks[id] = {
      id, type: 'local_bash', status: 'running', isBackgrounded: true, notified: false,
      agentId: id === 'sibling' ? 'other-worker' : agentId,
    } as TaskState
  }
  const pending = pollCodeMode(f.context, 1000)
  expect(f.subscribers()).toBe(1)
  killTask('first', f.context.setAppState)
  expect(f.subscribers()).toBe(1)
  killTask('last', f.context.setAppState)
  // Idle must be observed at the stop, before the quiet timeout can fire.
  expect(f.subscribers()).toBe(0)
  expect(await pending).toEqual({ reason: 'idle', pending: [] })
  expect(f.tasks.sibling?.status).toBe('running')
})

test('a shell stop during worker handoff still waits for the worker notification', async () => {
  const f = testContext()
  f.tasks.shell = {
    id: 'shell', type: 'local_bash', status: 'running', isBackgrounded: true, notified: false,
  } as TaskState
  f.tasks.worker = {
    id: 'worker', type: 'local_agent', status: 'running', isBackgrounded: true, notified: false,
  } as TaskState
  const pending = pollCodeMode(f.context, 1000)
  updateTaskState('worker', f.context.setAppState, task => ({ ...task, status: 'completed' }))
  killTask('shell', f.context.setAppState)
  expect(f.subscribers()).toBe(1)
  f.event('notification')
  expect(await pending).toEqual({ reason: 'notification', pending: [] })
})

test.each([undefined, 'Review the worker changes first.'])('Poll waits for a handoff after TaskOutput reads the answer (warning: %s)', async handoffWarning => {
  const f = testContext()
  f.tasks.worker = {
    id: 'worker', type: 'local_agent', status: 'running', isBackgrounded: true, notified: false,
    prompt: 'test', description: 'test', pendingMessages: [],
  } as TaskState
  const pending = pollCodeMode(f.context, 1000)
  updateTaskState('worker', f.context.setAppState, task => ({ ...task, status: 'completed' }))
  expect(f.subscribers()).toBe(1)
  const output = await TaskOutputTool.call(
    { task_id: 'worker', block: true, timeout: 0 }, f.context, undefined as never, undefined as never,
  )
  expect(output.data.retrieval_status).toBe('success')
  expect(f.tasks.worker).toMatchObject({ retrieved: true, notified: false })
  expect(f.subscribers()).toBe(1)
  enqueueAgentNotification({
    taskId: 'worker', description: 'test', status: 'completed', handoffWarning,
    setAppState: f.context.setAppState,
  }, { enqueueNotification: () => f.event('notification') })
  expect(f.tasks.worker?.notified).toBe(true)
  expect(f.subscribers()).toBe(0)
  expect(await pending).toEqual({ reason: handoffWarning ? 'notification' : 'idle', pending: [] })
})

test('a shell notice queued in the same turn as its completion takes priority over idle', async () => {
  const f = testContext()
  f.tasks.shell = {
    id: 'shell', type: 'local_bash', status: 'running', isBackgrounded: true, notified: false,
  } as TaskState
  const pending = pollCodeMode(f.context, 1000)
  updateTaskState('shell', f.context.setAppState, task => ({ ...task, status: 'completed', notified: true }))
  f.event('notification')
  expect(await pending).toEqual({ reason: 'notification', pending: [] })
})

test('a stopped shell leaves Poll waiting for an owned Script', async () => {
  const f = testContext()
  f.tasks.shell = {
    id: 'shell', type: 'local_bash', status: 'running', isBackgrounded: true, notified: false,
  } as TaskState
  f.scriptTask('active')
  const pending = pollCodeMode(f.context, 1000)
  killTask('shell', f.context.setAppState)
  expect(f.subscribers()).toBe(1)
  f.event('input')
  expect(await pending).toMatchObject({ reason: 'input', pending: [{ task_id: 'active' }] })
})

test('a worker waits for its own notification and ignores other incarnations', async () => {
  const f = testContext('worker')
  f.scriptTask('active-worker-task')
  f.scriptTask('old-worker-task', { sessionId: 'app-session', agentId: 'worker', workerRunId: 'old' })
  const pending = pollCodeMode(f.context, 1000)
  f.event('notification')
  expect(await pending).toEqual({
    reason: 'notification', pending: [{ task_id: 'active-worker-task', phase: 'queued', cancellation_requested: false }],
  })
})

test('Poll timeout, abort and owner rotation release subscriptions', async () => {
  const f = testContext()
  f.scriptTask('work')
  expect((await pollCodeMode(f.context, 1)).reason).toBe('timeout')
  expect(f.subscribers()).toBe(0)
  const pending = pollCodeMode(f.context)
  f.rotate()
  await expect(pending).rejects.toThrow('conversation changed')
  expect(f.subscribers()).toBe(0)
  f.scriptTask('new-work')
  const abort = pollCodeMode(f.context)
  f.context.abortController.abort()
  await expect(abort).rejects.toThrow()
  expect(f.subscribers()).toBe(0)
})

test('Poll leaves time for the next model request and counts time already spent in this round', () => {
  expect(getPollQuietWaitMs(undefined, 100, 100)).toBe(290_000)
  expect(getPollQuietWaitMs('1h', 100, 100)).toBe(3_590_000)
  expect(getPollQuietWaitMs(undefined, 100, 30_100)).toBe(260_000)
  expect(getPollQuietWaitMs(undefined, 100, 300_100)).toBe(0)
})

test('same-response Poll does not wait on unrelated work when its Script has returned', async () => {
  const f = testContext()
  f.scriptTask('unrelated', undefined, { cellId: 'older-script' })
  f.scriptTask('just-returned', undefined, {
    cellId: 'same-response', status: 'completed', settled: true, delivery: 'delivered',
  })
  expect(await pollCodeMode(f.context, 1, ['same-response'])).toEqual({ reason: 'idle', pending: [] })
  expect(f.subscribers()).toBe(0)
})

test('quiet Poll reports scripts waiting on delivery and an aggregate count of other tasks', async () => {
  const f = testContext()
  f.scriptTask('publishing', undefined, { status: 'completed', settled: true, delivery: 'delivering' })
  f.tasks['ordinary-job'] = {
    id: 'ordinary-job', type: 'local_bash', isBackgrounded: true, notified: false, status: 'running',
  } as TaskState
  expect(await pollCodeMode(f.context, 0)).toEqual({
    reason: 'timeout',
    pending: [{ task_id: 'publishing', phase: 'publishing', cancellation_requested: false }],
    pending_background_tasks: 1,
  })
  expect(f.subscribers()).toBe(0)
})

test('model-facing Poll distinguishes queued, tool-blocked, running and publishing Scripts', async () => {
  const f = testContext()
  f.scriptTask('queued')
  f.scriptTask('blocker', undefined, { executionPhase: 'executing' })
  f.scriptTask('waiter', undefined, {
    executionPhase: 'executing', waitingForTool: { name: 'Read', blockingTaskId: 'blocker' },
  })
  f.scriptTask('waiter-unknown-blocker', undefined, {
    executionPhase: 'executing', waitingForTool: { name: 'Bash' },
  })
  f.scriptTask('publishing', undefined, { settled: true, delivery: 'delivering' })
  f.scriptTask('foreign', { sessionId: 'foreign' }, {
    executionPhase: 'executing', waitingForTool: { name: 'PrivateTool', blockingTaskId: 'foreign-blocker' },
  })
  const data = await pollCodeMode(f.context, 0)
  const mapped = PollTool.mapToolResultToToolResultBlockParam(data, 'poll')
  expect(mapped.content).toBe(JSON.stringify({
    reason: 'timeout',
    pending: [
      { task_id: 'queued', phase: 'queued', cancellation_requested: false },
      { task_id: 'blocker', phase: 'executing', cancellation_requested: false },
      { task_id: 'waiter', phase: 'waiting_for_tool', waiting_tool: 'Read', blocking_task_id: 'blocker', cancellation_requested: false },
      { task_id: 'waiter-unknown-blocker', phase: 'waiting_for_tool', waiting_tool: 'Bash', cancellation_requested: false },
      { task_id: 'publishing', phase: 'publishing', cancellation_requested: false },
    ],
  }))
})
