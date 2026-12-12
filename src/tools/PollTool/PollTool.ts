import { z } from 'zod/v4'
import { onSessionSwitch } from '../../bootstrap/state.js'
import { buildTool, type ToolUseContext } from '../../Tool.js'
import { getCodeModeExecutionPhase, sameCodeModeOwner } from '../../tasks/CodeModeTask.js'
import { hasPendingLocalAgentMessage, subscribeToLocalAgentMessageQueue } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { TaskState } from '../../tasks/types.js'
import { subscribeToCommandQueue } from '../../utils/messageQueueManager.js'
import { waitForPersistentActivity } from '../PersistentClockTool/PersistentClockTool.js'
import { isReplModeEnabled } from '../REPLTool/constants.js'
import { POLL_TOOL_NAME } from './constants.js'

const MAX_WAIT_MS = 30_000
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
  async description() { return 'Wait briefly for background Script activity or an incoming event.' },
  async prompt() {
    return 'Poll takes no arguments. It reports pending Script status, and returns when a Script result is ready, a notification or user input arrives, no work remains, or the brief wait ends. Results and new messages arrive through their normal delivery. Use it when there is no useful work to do while background work runs.'
  },
  async call(_input, context) {
    return { data: await pollCodeMode(context) }
  },
  mapToolResultToToolResultBlockParam(data, id) {
    return { type: 'tool_result' as const, tool_use_id: id, content: JSON.stringify(data) }
  },
  renderToolUseMessage: () => null,
})

export async function pollCodeMode(context: PollContext, timeoutMs = MAX_WAIT_MS) {
  const host = context.codeModeHost
  const poll = context.codeModePoll
  const owner = host?.getPollOwner(context)
  if (!host || !poll || !owner) throw new Error('Poll requires an active Code Mode conversation.')
  const { agentId, agentRunId } = context

  const snapshot = () => {
    const currentOwner = host.getPollOwner(context)
    if (!currentOwner || !sameCodeModeOwner(owner, currentOwner)) return undefined
    const taskState = context.getAppState().tasks as Record<string, TaskState>
    const tasks = Object.values(taskState)
    const scripts = tasks.filter(task => task.type === 'code_mode' && sameCodeModeOwner(task.owner, owner))
    const pending = scripts.filter(task => !task.settled).map(task => ({
      task_id: task.id,
      phase: getCodeModeExecutionPhase(task),
      cancellation_requested: task.cancellationRequested,
    }))
    // Normal task notifications stay in the queue. Inspect only whether one
    // might still arrive and avoid exposing non-Script task metadata here.
    const hasNotificationSource = tasks.some(task => {
      if ((task.status !== 'running' && task.status !== 'pending') || task.notified) return false
      if (task.type === 'local_bash') return task.isBackgrounded && task.agentId === owner.agentId
      return owner.agentId === undefined &&
        ((task.type === 'local_agent' && task.isBackgrounded) || task.type === 'remote_agent')
    })
    const hasPublishingScript = scripts.some(task =>
      !task.settled || task.delivery === 'pending' || task.delivery === 'delivering')
    const workerInput = agentId && agentRunId && hasPendingLocalAgentMessage(taskState[agentId], agentRunId)
    const reason = poll.getQueuedEvent() ??
      (workerInput ? 'input' as const : host.hasPendingBackgroundModelOutput(owner) ? 'script_completed' as const
        : hasPublishingScript || hasNotificationSource ? undefined : 'idle' as const)
    return { reason, pending }
  }
  const { signal } = context.abortController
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
      const unsubscribeWorker = agentId && agentRunId
        ? subscribeToLocalAgentMessageQueue((taskId, runId) => {
          if (taskId === agentId && runId === agentRunId) listener()
        })
        : undefined
      return () => {
        unsubscribeQueue()
        unsubscribeOutput()
        unsubscribeSession()
        unsubscribeWorker?.()
      }
    },
  )
  signal.throwIfAborted()
  const state = snapshot()
  if (!state) throw new Error('The Code Mode conversation changed while Poll was waiting.')
  return { reason: state.reason ?? wakeReason ?? 'timeout' as const, pending: state.pending }
}
