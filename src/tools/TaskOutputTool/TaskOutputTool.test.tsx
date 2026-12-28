import { describe, expect, spyOn, test } from 'bun:test'
import { getEventListeners } from 'node:events'

import type { AppState } from '../../state/AppStateStore.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import {
  claimPendingMessagesForRequest,
  completeAgentTask,
  enqueueAgentNotification,
  queuePendingMessageIfRunning,
  registerAsyncAgent,
  settleAgentMessageDeliveries,
  submitPreparedAgentMessages,
  type LocalAgentTaskState,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { dequeue, enqueuePendingNotification, resetCommandQueue } from '../../utils/messageQueueManager.js'
import {
  appendTaskOutput,
  cleanupTaskOutput,
  flushTaskOutput,
  _clearOutputsForTest,
} from '../../utils/task/diskOutput.js'
import { TaskOutputTool } from './TaskOutputTool.js'
import * as diskOutput from '../../utils/task/diskOutput.js'
import { applyTaskEvictions, evictTerminalTask, generateTaskAttachments, updateTaskState } from '../../utils/task/framework.js'
import { getSessionId } from '../../bootstrap/state.js'
import type { CodeModeTaskState } from '../../tasks/CodeModeTask.js'

function makeContext(appStateRef: { current: AppState }) {
  return {
    getAppState: () => appStateRef.current,
    setAppState: (updater: (prev: AppState) => AppState) => {
      appStateRef.current = updater(appStateRef.current)
    },
    abortController: new AbortController(),
  }
}

for (const [status, block] of [['running', false], ['completed', false], ['completed', true]] as const) {
  test(`Code Mode TaskOutput selects output without promoting child audit (${status}, block=${block})`, async () => {
    const task: CodeModeTaskState = {
      id: 'code-private-audit', type: 'code_mode', status,
      description: 'Summarize private input', startTime: 1,
      outputFile: '', outputOffset: 0, notified: false,
      owner: { sessionId: getSessionId() }, cellId: 'cell-private', generation: 'generation-private',
      settled: status === 'completed', cancellationRequested: false,
      delivery: 'failed', deliveryError: 'PRIVATE_DELIVERY_DIAGNOSTIC',
      error: 'PRIVATE_HOST_DIAGNOSTIC',
      receipt: {
        kind: 'code-mode', cellId: 'cell-private', generation: 'generation-private',
        description: 'PRIVATE_RECEIPT_DESCRIPTION', code: 'PRIVATE_SOURCE',
        status, output: 'Selected summary only.',
        error: 'PRIVATE_RECEIPT_ERROR',
        changedFiles: [{ path: 'summary.txt', additions: 2, deletions: 1, privateMetadata: 'PRIVATE_FILE_METADATA' } as never],
        calls: [{
          toolUseId: 'child-private', name: 'Read', status: 'completed',
          input: { path: 'PRIVATE_CHILD_INPUT' },
          result: { content: 'PRIVATE_CHILD_RESULT' },
          error: 'PRIVATE_CHILD_ERROR',
        }],
      },
    }
    const audit = task.receipt!;
    const ref = { current: { ...getDefaultAppState(), tasks: { [task.id]: task } } };
    const result = await TaskOutputTool.call(
      { task_id: task.id, block, timeout: 0 }, makeContext(ref) as never,
      undefined as never, undefined as never,
    );
    expect(result.data.retrieval_status).toBe(status === 'running' ? 'not_ready' : 'success');
    expect(JSON.parse(result.data.task!.output)).toEqual({
      cellId: task.cellId, generation: task.generation, status,
      executionPhase: status === 'completed' ? 'settled' : 'unknown',
      output: 'Selected summary only.', partial: status === 'running',
      changedFiles: [{ path: 'summary.txt', additions: 2, deletions: 1 }],
      settled: status === 'completed', cancellationRequested: false, delivery: 'failed',
    });
    const mapped = TaskOutputTool.mapToolResultToToolResultBlockParam(result.data, 'collect-cell');
    expect(mapped.content).toContain(`<execution_phase>${status === 'completed' ? 'settled' : 'unknown'}</execution_phase>`);
    expect(mapped.content).toContain('Selected summary only.');
    expect(mapped.content).toContain('summary.txt');
    expect(JSON.stringify(result.data)).not.toContain('PRIVATE_');
    expect(mapped.content).not.toContain('PRIVATE_');
    expect(mapped.content).not.toContain('child-private');
    expect(mapped.content).not.toContain('"calls"');
    expect((ref.current.tasks[task.id] as CodeModeTaskState).receipt).toBe(audit);
    expect(audit.calls[0]!.input).toEqual({ path: 'PRIVATE_CHILD_INPUT' });
    expect(audit.calls[0]!.result).toEqual({ content: 'PRIVATE_CHILD_RESULT' });
    expect((ref.current.tasks[task.id] as CodeModeTaskState).deliveryError).toBe('PRIVATE_DELIVERY_DIAGNOSTIC');
  });
}

function makeCompletedLocalAgentTask(): LocalAgentTaskState {
  return {
    id: 'agent-clean-result',
    type: 'local_agent',
    status: 'completed',
    description: 'Inspect sessions page',
    startTime: 1,
    outputFile: '',
    outputOffset: 0,
    notified: false,
    agentId: 'agent-clean-result',
    prompt: 'Inspect sessions page',
    agentType: 'Explore',
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true,
    pendingMessages: [],
    retain: false,
    diskLoaded: false,
    result: {
      agentId: 'agent-clean-result',
      agentType: 'Explore',
      content: [
        {
          type: 'text',
          text: 'Clean final answer from the subagent.',
        },
      ],
      totalToolUseCount: 3,
      totalDurationMs: 42,
      totalTokens: 100,
    },
  }
}

function makeRunningLocalAgentTask(): LocalAgentTaskState {
  return {
    ...makeCompletedLocalAgentTask(),
    id: 'agent-running-result',
    status: 'running',
    outputFile: '',
    notified: false,
    agentId: 'agent-running-result',
    result: undefined,
  }
}

function waitForRunningWorker(timeout = 1000) {
  const task = makeRunningLocalAgentTask()
  const initial = { ...getDefaultAppState(), tasks: { [task.id]: task } }
  const context = makeContext({ current: initial })
  const reads = spyOn(context, 'getAppState')
  const reading = TaskOutputTool.call(
    { task_id: task.id, block: true, timeout },
    context as never, undefined as never, undefined as never,
  )
  const listeners = () => getEventListeners(context.abortController.signal, 'abort')
  const publishElsewhere = () => updateTaskState(task.id, makeContext({ current: initial }).setAppState,
    current => ({ ...current, status: 'killed', notified: true }))
  return { task, context, reads, reading, listeners, publishElsewhere }
}

describe('TaskOutputTool', () => {
  test('a blocked reader wakes on its own worker notification before the fallback tick', async () => {
    resetCommandQueue()
    try {
      const { task, context, reads, reading, listeners, publishElsewhere } = waitForRunningWorker()
      const result = { ...makeCompletedLocalAgentTask().result!, agentId: task.id }
      completeAgentTask(result, context.setAppState)
      // Even an identical ID in an unrelated store cannot preempt the handoff.
      publishElsewhere()
      expect(listeners()).toHaveLength(1)
      enqueueAgentNotification({
        taskId: task.id, description: task.description, status: 'completed',
        finalMessage: 'Handoff report', setAppState: context.setAppState,
      })
      // Synchronous cleanup distinguishes an event wake from a later timer.
      expect(listeners()).toHaveLength(0)
      expect((await reading).data.task?.result).toBe('Clean final answer from the subagent.')
      expect(dequeue()?.value).toContain('Handoff report')
      reads.mockClear()
      publishElsewhere()
      expect(reads).not.toHaveBeenCalled()
    } finally {
      resetCommandQueue()
    }
  })

  test.each(['abort', 'timeout'] as const)('%s ends a short wait before the polling interval', async action => {
    const { task, context, reads, reading, listeners, publishElsewhere } = waitForRunningWorker(action === 'timeout' ? 2 : 1000)
    const outcome = reading.then(result => result.data.retrieval_status, error => error.name)
    if (action === 'abort') context.abortController.abort('stop')
    expect(await Promise.race([outcome, Bun.sleep(50).then(() => 'late')]))
      .toBe(action === 'abort' ? 'AbortError' : 'timeout')
    expect(listeners()).toHaveLength(0)
    expect(context.getAppState().tasks[task.id]?.notified).toBe(false)
    reads.mockClear()
    publishElsewhere()
    expect(reads).not.toHaveBeenCalled()
  })

  test('a task removed without a terminal event releases the waiter', async () => {
    const { context, reading, listeners } = waitForRunningWorker(10_000)
    context.setAppState(state => ({ ...state, tasks: {} }))
    expect((await reading).data).toEqual({ retrieval_status: 'timeout', task: null })
    expect(listeners()).toHaveLength(0)
  })

  test('a failed store read rejects just the waiter without disrupting the task publisher', async () => {
    const { context, task, reading, reads, listeners } = waitForRunningWorker()
    reads.mockImplementationOnce(() => { throw new Error('Store closed') })
    updateTaskState(task.id, context.setAppState, row => ({ ...row, status: 'killed', notified: true }))
    await expect(reading).rejects.toThrow('Store closed')
    expect(listeners()).toHaveLength(0)
  })

  test('consumed shell completion remains retrievable after eager and lazy task GC', async () => {
    const id = 'bash-consumed-output'
    const ref = { current: {
      ...getDefaultAppState(),
      tasks: { [id]: {
        id, type: 'local_bash', status: 'failed', notified: true,
        description: 'failed background command', command: 'exit 7',
        startTime: 1, outputFile: '', outputOffset: 0,
        shellCommand: null, result: { code: 7, interrupted: false },
      } },
    } as unknown as AppState }
    const ctx = makeContext(ref)
    try {
      appendTaskOutput(id, 'retained failure ending\n')
      await flushTaskOutput(id)
      enqueuePendingNotification({
        mode: 'task-notification',
        value: `Task notification\nTask ID: ${id}\nSummary: Command failed`,
      })
      dequeue()
      expect(generateTaskAttachments(ref.current).evictedTaskIds).toEqual([])
      evictTerminalTask(id, ctx.setAppState)
      // A stale scan must not evict it either.
      applyTaskEvictions(ctx.setAppState, [id])
      for (const block of [false, true]) {
        const result = await TaskOutputTool.call({ task_id: id, block, timeout: 0 }, ctx as never)
        expect(result.data.retrieval_status).toBe('success')
        expect(result.data.task?.output).toContain('retained failure ending')
        expect(result.data.task?.exitCode).toBe(7)
      }
    } finally {
      await cleanupTaskOutput(id)
      resetCommandQueue()
    }
  })

  test('prompt advertises TaskOutput as the safe structured path', async () => {
    await expect(TaskOutputTool.description()).resolves.toContain(
      'Read structured output from a background task',
    )

    const prompt = await TaskOutputTool.prompt()

    expect(prompt).toContain(
      'Prefer this tool over reading task output files directly.',
    )
    expect(prompt).toContain(
      'For local agents, the output file can be a full JSONL transcript; this tool returns the clean final answer when available.',
    )
    expect(prompt).not.toContain('DEPRECATED')
    expect(prompt).not.toContain(['Read', 'that file directly'].join(' '))
    expect(prompt).not.toContain(
      ['prefer', 'Read on the task output file path'].join(' '),
    )
    expect(prompt).not.toMatch(/deprecated/i)
    expect(prompt).not.toMatch(/\bRead\b[^\n.]*\bdirectly\b/i)
    expect(prompt).not.toMatch(
      /\b(?:prefer|use)\s+(?:the\s+)?Read\b[^\n.]*\b(?:task output|output file|file path|path)\b/i,
    )
    expect(prompt).toMatch(/background commands announce completion.+block=false to collect results/)
    expect(prompt).toContain('Reserve block=true for an explicit wait on this task alone')
    expect(prompt).toContain('Running local agents do not return transcript content')
  })

  test.each([false, true])('local agent output returns the clean final answer instead of raw disk transcript output (block=%s)', async block => {
    const taskId = 'agent-clean-result'
    const rawTranscript =
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'text',
              text: 'Raw JSONL transcript output that should not be returned.',
            },
          ],
        },
      }) + '\n'

    await cleanupTaskOutput(taskId)
    appendTaskOutput(taskId, rawTranscript)
    await flushTaskOutput(taskId)

    try {
      const appStateRef = { current: getDefaultAppState() }
      appStateRef.current = {
        ...appStateRef.current,
        tasks: {
          ...appStateRef.current.tasks,
          [taskId]: makeCompletedLocalAgentTask(),
        },
      }

      const result = await TaskOutputTool.call(
        {
          task_id: taskId,
          block,
          timeout: 0,
        },
        makeContext(appStateRef) as never,
        undefined as never,
        undefined as never,
      )

      expect(result.data.retrieval_status).toBe('success')
      expect(result.data.task?.output).toBe(
        'Clean final answer from the subagent.',
      )
      expect(result.data.task?.result).toBe(
        'Clean final answer from the subagent.',
      )
      expect(result.data.task?.output).not.toContain(
        'Raw JSONL transcript output',
      )
      expect(result.data.task?.result).not.toContain(
        'Raw JSONL transcript output',
      )
      expect(appStateRef.current.tasks[taskId]).toMatchObject({ retrieved: true, notified: false })
    } finally {
      await cleanupTaskOutput(taskId)
    }
  })

  test.each([
    { block: true, handoffWarning: 'Check the worker changes before using them.' },
    { block: false, handoffWarning: 'Check the worker changes before using them.' },
    { block: true, handoffWarning: undefined },
  ])('collecting a finished worker does not consume a later handoff: %j', async ({ block, handoffWarning }) => {
    resetCommandQueue()
    const task = { ...makeCompletedLocalAgentTask(), runId: 'handoff-run', evictAfter: 0 }
    const ref = { current: { ...getDefaultAppState(), tasks: { [task.id]: task } } }
    const context = makeContext(ref)
    try {
      if (block) {
        ref.current.tasks[task.id] = { ...task, status: 'running', result: undefined }
      }
      const reading = TaskOutputTool.call(
        { task_id: task.id, block, timeout: 45 }, context as never, undefined as never, undefined as never,
      )
      if (block) updateTaskState(task.id, context.setAppState, () => task)
      const read = await reading
      const answer = 'Clean final answer from the subagent.'
      expect(read.data.task?.output).toBe(answer)
      expect(ref.current.tasks[task.id]).toMatchObject({ retrieved: true, notified: false })
      expect(generateTaskAttachments(ref.current).evictedTaskIds).toEqual([])
      evictTerminalTask(task.id, context.setAppState)
      expect(ref.current.tasks[task.id]).toBeDefined()

      const notice = {
        taskId: task.id, description: task.description, status: 'completed' as const,
        finalMessage: answer, handoffWarning, runId: task.runId, setAppState: context.setAppState,
      }
      enqueueAgentNotification(notice)
      enqueueAgentNotification(notice)
      if (handoffWarning) {
        const notification = dequeue()
        expect(notification?.taskRunId).toBe(task.runId)
        expect(notification?.value).toContain(handoffWarning)
        expect(notification?.value).not.toContain(answer)
      }
      expect(dequeue()).toBeUndefined()
      expect(ref.current.tasks[task.id]?.notified).toBe(true)
    } finally {
      resetCommandQueue()
    }
  })

  test('reading a stopped worker without an answer preserves the later partial result', async () => {
    resetCommandQueue()
    const task = { ...makeCompletedLocalAgentTask(), status: 'killed' as const, result: undefined }
    const ref = { current: { ...getDefaultAppState(), tasks: { [task.id]: task } } }
    const context = makeContext(ref)
    try {
      const read = await TaskOutputTool.call(
        { task_id: task.id, block: false, timeout: 0 }, context as never, undefined as never, undefined as never,
      )
      expect(read.data.task?.output).toBe('No final answer is available.')
      const notice = {
        taskId: task.id, description: task.description, status: 'killed' as const,
        finalMessage: 'Partial findings before the stop.', setAppState: context.setAppState,
      }
      enqueueAgentNotification(notice)
      enqueueAgentNotification(notice)
      expect(dequeue()?.value).toContain(notice.finalMessage)
      expect(dequeue()).toBeUndefined()
    } finally {
      resetCommandQueue()
    }
  })

  test.each(['completed', 'failed', 'killed'] as const)('terminal worker without an answer reports %s without opening its transcript', async status => {
    const task = makeCompletedLocalAgentTask()
    task.status = status
    task.result = status === 'completed' ? { ...task.result!, content: [{ type: 'text', text: '  ' }] } : undefined
    task.error = status === 'failed' ? 'Provider interrupted: ' + 'x'.repeat(5000) : undefined
    const ref = { current: { ...getDefaultAppState(), tasks: { [task.id]: task } } }
    const read = spyOn(diskOutput, 'getTaskOutput').mockResolvedValue('RAW_TRANSCRIPT_SENTINEL')
    try {
      for (const block of [true, false]) {
        const { data } = await TaskOutputTool.call({ task_id: task.id, block, timeout: 0 }, makeContext(ref) as never, undefined as never, undefined as never)
        const { content } = TaskOutputTool.mapToolResultToToolResultBlockParam(data, 'read-worker')
        expect(data.retrieval_status).toBe('success')
        expect(data.task?.result).toBeUndefined()
        expect(content).toContain('<status>' + status + '</status>')
        expect(content).toContain('No final answer')
        expect(content).not.toContain('RAW_TRANSCRIPT_SENTINEL')
        if (task.error) expect(content).toContain('Provider interrupted:')
        expect(content!.length).toBeLessThan(2000)
      }
      expect(read).not.toHaveBeenCalled()
    } finally { read.mockRestore() }
  })

  for (const priorRunId of ['prior-run', undefined]) {
    for (const completeBeforeRead of [false, true]) {
      test(`reading ${priorRunId ?? 'legacy'} output preserves a resumed worker's ${completeBeforeRead ? 'completed' : 'running'} notification`, async () => {
        resetCommandQueue()
        const prior = { ...makeCompletedLocalAgentTask(), runId: priorRunId }
        const state = { current: { ...getDefaultAppState(), tasks: { [prior.id]: prior } } }
        const context = makeContext(state)
        const reading = TaskOutputTool.call(
          { task_id: prior.id, block: true, timeout: 0 },
          context as never, undefined as never, undefined as never,
        )
        // Resume replaces the logical task while the old output read is
        // suspended at its completion await, before it acknowledges that run.
        const resumed = registerAsyncAgent({
          agentId: prior.id, description: prior.description, prompt: 'Continue the work',
          selectedAgent: {
            agentType: 'general-purpose', source: 'built-in', baseDir: 'built-in',
            whenToUse: 'fixture', tools: [], getSystemPrompt: () => 'fixture',
          },
          setAppState: context.setAppState,
        })
        const result = { ...prior.result!, content: [{ type: 'text' as const, text: 'Resumed worker result' }] }
        const complete = () => completeAgentTask(result, context.setAppState, resumed.runId)
        try {
          if (completeBeforeRead) complete()
          const read = await reading
          expect(read.data.task?.output).toBe('Clean final answer from the subagent.')
          expect(state.current.tasks[prior.id].notified).toBe(false)
          if (!completeBeforeRead) complete()
          enqueueAgentNotification({
            taskId: prior.id, description: prior.description, status: 'completed',
            finalMessage: 'Resumed worker result', runId: resumed.runId,
            setAppState: context.setAppState,
          })
          const notification = dequeue()
          expect(notification?.taskRunId).toBe(resumed.runId)
          expect(notification?.value).toContain('Resumed worker result')
          expect(dequeue()).toBeUndefined()
        } finally {
          complete()
          resetCommandQueue()
          await _clearOutputsForTest()
          await cleanupTaskOutput(prior.id)
        }
      })
    }
  }

  test('running local agent non-blocking output does not expose raw transcript content', async () => {
    const taskId = 'agent-running-result'
    const rawTranscript =
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'text',
              text: 'Raw JSONL transcript output that should not be returned.',
            },
          ],
        },
      }) + '\n'

    await cleanupTaskOutput(taskId)
    appendTaskOutput(taskId, rawTranscript)
    await flushTaskOutput(taskId)

    try {
      const appStateRef = { current: getDefaultAppState() }
      appStateRef.current = {
        ...appStateRef.current,
        tasks: {
          ...appStateRef.current.tasks,
          [taskId]: makeRunningLocalAgentTask(),
        },
      }

      const result = await TaskOutputTool.call(
        {
          task_id: taskId,
          block: false,
          timeout: 0,
        },
        makeContext(appStateRef) as never,
        undefined as never,
        undefined as never,
      )

      expect(result.data.retrieval_status).toBe('not_ready')
      expect(result.data.task?.output).toBe(
        'Still running; await the automatic completion notification.',
      )
      expect(result.data.task?.result).toBeUndefined()
      expect(result.data.task?.output).not.toContain(
        'Raw JSONL transcript output',
      )
      expect(appStateRef.current.tasks[taskId]?.notified).toBe(false)
    } finally {
      await cleanupTaskOutput(taskId)
    }
  })

  test('running output reports parent messages from acceptance through completed receipt', async () => {
    const task = { ...makeRunningLocalAgentTask(), runId: 'current-run' }
    const state = { current: { ...getDefaultAppState(), tasks: { [task.id]: task } } }
    const context = makeContext(state)
    const output = async (block = false) => (await TaskOutputTool.call(
      { task_id: task.id, block, timeout: 0 },
      context as never, undefined as never, undefined as never,
    )).data.task!.output

    queuePendingMessageIfRunning(task.id, 'Report the current result.', context.setAppState)
    expect(await output()).toContain('not seen yet: "Report the current result."')
    claimPendingMessagesForRequest(task.id, task.runId, context.setAppState)
    expect(await output()).toContain('not seen yet: "Report the current result."')
    const ids = submitPreparedAgentMessages(task.id, task.runId, 'request-1', context.setAppState)
    expect(await output()).toContain('not seen yet: "Report the current result."')
    settleAgentMessageDeliveries(task.id, ids, task.runId, 'delivered', 'completed response', context.setAppState)
    const seen = await output(true)
    expect(seen).toContain('Still running; await the automatic completion notification.')
    expect(seen).not.toContain('block=true')
    expect(seen).toContain('seen: "Report the current result."')
    expect(seen).not.toContain('not seen yet')
    expect(state.current.tasks[task.id].notified).toBe(false)

    for (let i = 0; i < 25; i++) {
      queuePendingMessageIfRunning(task.id, `Completed message ${i}`, context.setAppState)
      claimPendingMessagesForRequest(task.id, task.runId, context.setAppState)
      const submitted = submitPreparedAgentMessages(task.id, task.runId, `request-${i + 2}`, context.setAppState)
      settleAgentMessageDeliveries(task.id, submitted, task.runId, 'delivered', 'completed response', context.setAppState)
    }
    queuePendingMessageIfRunning(task.id, 'Unresolved message', context.setAppState)
    const records = state.current.tasks[task.id].pendingMessages
    expect(records.filter(message => message.status === 'delivered')).toHaveLength(20)
    expect(records.find(message => message.message === 'Unresolved message')?.status).toBe('pending')
    expect(await output()).toContain('not seen yet: "Unresolved message"')
  })

  test('message receipts are bounded, excerpted, and exclude other runs and worker senders', async () => {
    const task: LocalAgentTaskState = {
      ...makeRunningLocalAgentTask(),
      runId: 'current-run',
      pendingMessages: [
        ...Array.from({ length: 25 }, (_, i) => ({
          id: `old-${i}`, message: `older message ${i}`, acceptedAt: i,
          runId: 'current-run', status: 'delivered' as const,
        })),
        { id: 'previous', message: 'previous run hidden', runId: 'previous-run', acceptedAt: 30, status: 'uncertain' },
        { id: 'sibling', message: 'sibling hidden', originAgentId: 'sibling' as never, runId: 'current-run', acceptedAt: 31, status: 'submitted' },
        { id: 'uncertain', message: 'Possibly received\n' + 'x'.repeat(1000), runId: 'current-run', acceptedAt: 32, status: 'uncertain' },
        { id: 'undelivered', message: 'Could not deliver', runId: 'current-run', acceptedAt: 33, status: 'undelivered' },
      ],
    }
    const state = { current: { ...getDefaultAppState(), tasks: { [task.id]: task } } }
    const result = await TaskOutputTool.call(
      { task_id: task.id, block: false, timeout: 0 },
      makeContext(state) as never, undefined as never, undefined as never,
    )
    const output = result.data.task!.output
    expect(output).toContain('not confirmed: "Possibly received ')
    expect(output).toContain('not delivered: "Could not deliver"')
    expect(output).not.toContain('previous run hidden')
    expect(output).not.toContain('sibling hidden')
    expect(output).not.toContain('older message 0"')
    expect(output.match(/^- /gm)).toHaveLength(20)
    expect(output.length).toBeLessThan(4000)
    expect(output).not.toContain('x'.repeat(200))
    expect(await TaskOutputTool.prompt(undefined as never)).toContain(
      "Seen: the worker's model received the message. Not seen yet: it is waiting for the worker's next step. Not confirmed: the request carrying it was cut or failed, so the worker may or may not have read it.",
    )
  })
})
