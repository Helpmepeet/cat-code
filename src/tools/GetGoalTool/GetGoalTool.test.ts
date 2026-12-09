import { describe, expect, test } from 'bun:test'
import {
  buildThreadGoalToolResponse,
  createThreadGoal,
} from '../../utils/threadGoal.js'
import { GetGoalTool } from './GetGoalTool.js'

describe('GetGoalTool', () => {
  function createContext(threadGoal: ReturnType<typeof createThreadGoal> | null) {
    return {
      getAppState: () => ({ threadGoal }),
    }
  }

  test('returns null when no goal exists', async () => {
    const result = await GetGoalTool.call(
      {},
      createContext(null) as never,
      undefined as never,
      {} as never,
    )

    expect(result.data).toEqual({ goal: null, remainingTokens: null })
  })

  test('omits remainingTokens when no token budget exists', async () => {
    const goal = createThreadGoal('session-1', 'finish implementation', undefined, 100)

    const result = await GetGoalTool.call(
      {},
      createContext(goal) as never,
      undefined as never,
      {} as never,
    )

    expect(result.data).toEqual(buildThreadGoalToolResponse(goal))
  })

  test('returns exact ceilings, live usage, and remaining token budget', async () => {
    const goal = {
      ...createThreadGoal('session-1', 'finish implementation', 50_000, 100),
      tokensUsed: 12_000,
      timeUsedSeconds: 45,
    }
    const result = await GetGoalTool.call(
      {},
      {
        ...createContext(goal),
        goalTurn: {
          goalId: goal.goalId, automatic: true,
          readUsage: () => ({ tokens: 700, seconds: 9 }),
        },
      } as never,
      undefined as never,
      {} as never,
    )

    expect(result.data).toMatchObject({
      goal: {
        status: 'active', tokenBudget: 50_000, tokensUsed: 12_700,
        continuationTurns: 1, maxContinuationTurns: 20,
        timeUsedSeconds: 54, maxWallClockSeconds: 14_400, maxChildAgents: 16,
      },
      remainingTokens: 37_300,
    })
    expect(goal.tokensUsed).toBe(12_000)
  })

  test('is read-only', () => {
    expect(GetGoalTool.isReadOnly()).toBe(true)
  })
})
