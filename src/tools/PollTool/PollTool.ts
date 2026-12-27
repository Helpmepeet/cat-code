import { z } from 'zod/v4'
import { onSessionSwitch } from '../../bootstrap/state.js'
import { buildTool, type ToolUseContext } from '../../Tool.js'
import { getCodeModeActivityPhase, sameCodeModeOwner } from '../../tasks/CodeModeTask.js'
import { hasPendingLocalAgentMessage, subscribeToLocalAgentMessageQueue } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { TaskState } from '../../tasks/types.js'
import { subscribeToCommandQueue } from '../../utils/messageQueueManager.js'
import { subscribeToTaskTermination } from '../../utils/task/framework.js'
import { waitForPersistentActivity } from '../PersistentClockTool/PersistentClockTool.js'
import { isReplModeEnabled } from '../REPLTool/constants.js'
import { getPollQuietWaitMs, POLL_TOOL_NAME } from './constants.js'

type PollContext = Pick<ToolUseContext, 'codeModeHost' | 'codeModePoll' | 'getAppState' |
  'agentId' | 'agentRunId' | 'abortController'>

export const PollTool = buildTool({
  name: POLL_TOOL_NAME,
  maxResultSizeChars: 4096,
  userFacingName: () => 'Poll',
  isEnabled: isReplModeEnabled,
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  inputSchema: z.strictObject({}),
  async description() { return 'Wait for a Script result, notification or user message in this turn.' },
  async prompt() {
    return 'Poll({}) waits for a Script result, notification or user message. After Script calls in the same response it tracks only those Scripts. Notifications and user input can still wake it early. It returns immediately when idle or reports pending work near prompt cache expiry. Results and messages arrive separately. If only waiting for a background agent, end your turn and let completion wake you. Phase queued means no code has run. waiting_for_tool means the named child has not run and may identify the blocking Script. publishing means the Script is delivering its result. Do not resubmit pending Scripts.'
  },
  async call(_input, context) {
    const scriptCalls = context.toolUseId ? context.codeModePoll?.getEarlierScriptCalls(context.toolUseId) : undefined
    return { data: await pollCodeMode(context, undefined, scriptCalls) }
  },
  mapToolResultToToolResultBlockParam(data, id) {
    return { type: 'tool_result' as const, tool_use_id: id, content: JSON.stringify(data) }
  },
  renderToolUseMessage: () => null,
})

export async function pollCodeMode(
  context: PollContext,
  timeoutMs = context.codeModePoll?.getQuietWaitMs() ?? getPollQuietWaitMs(undefined),
  earlierScriptCalls: readonly string[] = [],
) {
  const host = context.codeModeHost
  const poll = context.codeModePoll
  const owner = host?.getPollOwner(context)
  if (!host || !poll || !owner) throw new Error('Poll requires an active Code Mode conversation.')
  const { agentId, agentRunId } = context

  const watched = new Set<string>()

  const snapshot = () => {
    const currentOwner = host.getPollOwner(context)
    if (!currentOwner || !sameCodeModeOwner(owner, currentOwner)) return undefined
    const taskState = context.getAppState().tasks as Record<string, TaskState>
    const tasks = Object.values(taskState)
    const scripts = tasks.filter(task => task.type === 'code_mode' && sameCodeModeOwner(task.owner, owner) &&
      (!earlierScriptCalls.length || earlierScriptCalls.includes(task.cellId)))
    // A worker can finish before its handoff is ready. Keep waiting through
    // that gap only for tasks this Poll actually observed in flight.
    let notificationSources = 0
    if (!earlierScriptCalls.length) {
      for (const task of tasks) {
        if (task.notified) continue
        const owned = task.type === 'local_bash'
          ? task.isBackgrounded && task.agentId === owner.agentId
          : owner.agentId === undefined &&
            ((task.type === 'local_agent' && task.isBackgrounded) || task.type === 'remote_agent')
        if (!owned) continue
        if (task.status === 'running' || task.status === 'pending') watched.add(task.id)
        if (watched.has(task.id)) notificationSources++
      }
    }
    const pendingScripts = scripts.filter(task =>
      !task.settled || task.delivery === 'pending' || task.delivery === 'delivering')
    const workerInput = agentId && agentRunId && hasPendingLocalAgentMessage(taskState[agentId], agentRunId)
    const reason = poll.getQueuedEvent() ??
      (workerInput ? 'input' as const : host.hasPendingBackgroundModelOutput(owner) ? 'script_completed' as const
        : pendingScripts.length || notificationSources ? undefined : 'idle' as const)
    return { reason, pendingScripts, notificationSources }
  }
  const { signal } = context.abortController
  const format = (state: NonNullable<ReturnType<typeof snapshot>>, reason = state.reason ?? 'timeout') => ({
    reason,
    pending: state.pendingScripts.filter(task => !task.settled || reason === 'timeout').map(task => {
      const phase = getCodeModeActivityPhase(task)
      const wait = phase === 'waiting_for_tool' ? task.waitingForTool : undefined
      return {
        task_id: task.id,
        phase,
        ...(wait && {
          waiting_tool: wait.name,
          ...(wait.blockingTaskId && { blocking_task_id: wait.blockingTaskId }),
        }),
        cancellation_requested: task.cancellationRequested,
      }
    }),
    ...(reason === 'timeout' && state.notificationSources > 0
      ? { pending_background_tasks: state.notificationSources }
      : {}),
  })
  signal.throwIfAborted()
  const initial = snapshot()
  if (!initial) throw new Error('The Code Mode conversation changed while Poll was waiting.')
  if (initial.reason || timeoutMs <= 0) return format(initial)

  let wakeReason: NonNullable<ReturnType<typeof snapshot>>['reason']
  await waitForPersistentActivity(
    timeoutMs,
    signal,
    () => {
      const state = snapshot()
      wakeReason = state?.reason
      return state === undefined || wakeReason !== undefined
    },
    listener => {
      const unsubscribeQueue = subscribeToCommandQueue(listener)
      const unsubscribeOutput = host.subscribeBackgroundModelOutput(listener)
      const unsubscribeSession = onSessionSwitch(listener)
      // A stop or a concurrent TaskOutput read can consume the last result
      // without a queue event. The final snapshot still prefers a queued notice.
      const unsubscribeTermination = initial.notificationSources > 0
        ? subscribeToTaskTermination(task => {
          if (watched.has(task.id) && context.getAppState().tasks[task.id] === task) listener()
        })
        : undefined
      const unsubscribeWorker = agentId && agentRunId
        ? subscribeToLocalAgentMessageQueue((taskId, runId) => {
          if (taskId === agentId && runId === agentRunId) listener()
        })
        : undefined
      return () => {
        unsubscribeQueue()
        unsubscribeOutput()
        unsubscribeSession()
        unsubscribeTermination?.()
        unsubscribeWorker?.()
      }
    },
  )
  signal.throwIfAborted()
  const state = snapshot()
  if (!state) throw new Error('The Code Mode conversation changed while Poll was waiting.')
  return format(state, state.reason ?? wakeReason)
}
