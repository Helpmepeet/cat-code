import { z } from 'zod/v4'
import { buildTool, type ToolDef } from '../../Tool.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { getSessionId } from '../../bootstrap/state.js'
import { threadGoalWorkerIds } from '../../utils/threadGoalDependencies.js'
import { readSessionState } from '../../utils/workerState.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import {
  buildThreadGoalToolResponse,
  type ThreadGoalToolResponse,
} from '../../utils/threadGoal.js'

const inputSchema = lazySchema(() => z.strictObject({}))

type InputSchema = ReturnType<typeof inputSchema>

type Output = ThreadGoalToolResponse

export const GetGoalTool = buildTool({
  name: 'GetGoal',
  aliases: ['get_goal'],
  shouldDefer: true,
  maxResultSizeChars: 100_000,

  get inputSchema(): InputSchema {
    return inputSchema()
  },

  isReadOnly() {
    return true
  },

  async description() {
    return 'Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.'
  },

  async prompt() {
    return 'Use this to inspect the current thread goal. This tool is read-only and cannot create, pause, resume, clear, or complete a goal.'
  },

  async validateInput() {
    return { result: true }
  },

  renderToolUseMessage() {
    return null
  },

  renderToolResultMessage() {
    return null
  },

  renderToolUseErrorMessage() {
    return null
  },

  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: jsonStringify(output),
    }
  },

  async call(_input, context) {
    const goal = context.getAppState().threadGoal
    const turn = context.goalTurn
    if (!goal) {
      return { data: buildThreadGoalToolResponse(goal, { includeCompletionBudgetReport: true }) }
    }

    const admitted = turn?.goalId === goal.goalId ? turn : undefined
    const usage = admitted?.readUsage()
    const session = await readSessionState(getSessionId())
    const childAgentIds = [...new Set([
      ...(goal.childAgentIds ?? []),
      ...threadGoalWorkerIds(goal.goalId, Object.values(session?.knownWorkers ?? {})),
    ])]
    return {
      data: buildThreadGoalToolResponse({
        ...goal,
        tokensUsed: goal.tokensUsed + (usage?.tokens ?? 0),
        timeUsedSeconds: goal.timeUsedSeconds + (usage?.seconds ?? 0),
        continuationTurns: goal.continuationTurns + Number(admitted?.automatic ?? false),
        childAgentIds,
      }, { includeCompletionBudgetReport: !admitted, completionUsagePending: !!admitted && goal.status === 'complete' }),
    }
  },
} satisfies ToolDef<InputSchema, Output>)
