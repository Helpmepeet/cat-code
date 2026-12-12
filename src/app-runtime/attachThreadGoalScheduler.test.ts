import { describe, expect, test } from 'bun:test'
import {
  createThreadGoal,
  updateThreadGoalStatus,
  DEFAULT_MAX_GOAL_NO_PROGRESS_TURNS,
  type ThreadGoal,
} from '../utils/threadGoal.js'
import {
  attachThreadGoalScheduler,
  diffCumulativeTurnUsage,
} from './attachThreadGoalScheduler.js'
import { AppSessionController } from './AppSessionController.js'
import { claimThreadGoalAttempt, recordThreadGoalWake } from '../utils/threadGoalAttempt.js'
import type { AppSessionEvent } from './sessionEvents.js'

const NOW = 9_000_000

type ScriptedTurn = {
  toolUses?: number
  toolName?: string
  toolInput?: unknown
  toolResult?: unknown
  cumulativeInput?: number
  cumulativeOutput?: number
  assistantError?: { status?: number; error?: string }
  isError?: boolean
  /** Changing tool calls from a worker an earlier turn launched. */
  backgroundToolUses?: number
}

/**
 * A controller stand-in that reproduces AppSessionController's ORDERING:
 * turn.status true, then messages, then the result, then turn.status false.
 * The adapter's whole contract is expressed against that ordering.
 */
function createFakeController(script: () => ScriptedTurn) {
  const listeners = new Set<(event: AppSessionEvent) => void>()
  const submitted: { prompt: unknown; isMeta: boolean | undefined }[] = []
  let activeTurn = false

  function emit(event: AppSessionEvent): void {
    for (const listener of [...listeners]) listener(event)
  }

  async function runTurn(prompt: unknown, isMeta?: boolean): Promise<void> {
    if (activeTurn) throw new Error('Session turn already running')
    submitted.push({ prompt, isMeta })
    activeTurn = true
    emit({ type: 'turn.status', activeTurn: true })

    const turn = script()
    for (let i = 0; i < (turn.toolUses ?? 0); i++) {
      emit({
        type: 'message',
        message: {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'call-' + i,
                name: turn.toolName ?? 'Read',
                input: turn.toolInput ?? { file: 'a.ts' },
              },
            ],
          },
        } as never,
      })
      emit({
        type: 'message',
        message: {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call-' + i,
                content: turn.toolResult ?? 'same output',
              },
            ],
          },
        } as never,
      })
    }
    for (let i = 0; i < (turn.backgroundToolUses ?? 0); i++) {
      const id = `bg-${submitted.length}-${i}`
      emit({
        type: 'message',
        message: {
          type: 'assistant',
          parent_tool_use_id: 'tu-earlier-turn',
          message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: id } }] },
        } as never,
      })
      emit({
        type: 'message',
        message: {
          type: 'user',
          parent_tool_use_id: 'tu-earlier-turn',
          message: { content: [{ type: 'tool_result', tool_use_id: id, content: `output ${id}` }] },
        } as never,
      })
    }
    if (turn.assistantError) {
      emit({
        type: 'message',
        message: { type: 'assistant_error', ...turn.assistantError } as never,
      })
    }
    emit({
      type: 'message',
      message: {
        type: 'result',
        is_error: turn.isError ?? false,
        usage: {
          input_tokens: turn.cumulativeInput ?? 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: turn.cumulativeOutput ?? 0,
        },
      } as never,
    })

    activeTurn = false
    emit({ type: 'turn.status', activeTurn: false })
  }

  return {
    submitted,
    controller: {
      subscribe(listener: (event: AppSessionEvent) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      submit(prompt: unknown, options?: { isMeta?: boolean }) {
        return runTurn(prompt, options?.isMeta)
      },
    },
    runClientTurn: (prompt: string) => runTurn(prompt, undefined),
  }
}

function harness(
  initialGoal: ThreadGoal | null,
  script: () => ScriptedTurn = () => ({}),
) {
  let goal = initialGoal
  let clock = NOW
  const fake = createFakeController(script)
  const attachment = attachThreadGoalScheduler({
    controller: fake.controller as never,
    ownerId: 'sidecar-1',
    getGoal: () => goal,
    saveGoal: next => {
      goal = next
    },
    now: () => clock,
  })
  return {
    ...fake,
    ...attachment,
    getGoal: () => goal,
    setGoal: (next: ThreadGoal | null) => {
      goal = next
    },
    advance: (ms: number) => {
      clock += ms
    },
  }
}

function activeGoal(): ThreadGoal {
  return createThreadGoal('session-1', 'run on the app runtime', undefined, NOW)
}

describe('turn usage from cumulative totals', () => {
  test('a turn is charged its delta, not the running total', () => {
    const first = diffCumulativeTurnUsage(
      { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      { inputTokens: 1_000, outputTokens: 100, cachedInputTokens: 50 },
    )
    expect(first.billableTokens).toBe(1_100)

    const second = diffCumulativeTurnUsage(
      { inputTokens: 1_000, outputTokens: 100, cachedInputTokens: 50 },
      { inputTokens: 2_500, outputTokens: 300, cachedInputTokens: 90 },
    )
    // Not 2_800: the second turn cost the difference.
    expect(second.billableTokens).toBe(1_700)
    expect(second.cachedInputTokens).toBe(40)
  })

  test('a replaced engine restarts the total rather than charging nothing', () => {
    // A resume mints a fresh QueryEngine whose total starts at zero. Treating
    // the decrease as a clamped negative would silently lose that turn.
    const afterRestart = diffCumulativeTurnUsage(
      { inputTokens: 9_000, outputTokens: 900, cachedInputTokens: 0 },
      { inputTokens: 400, outputTokens: 40, cachedInputTokens: 0 },
    )
    expect(afterRestart.billableTokens).toBe(440)
  })
})

describe('the app runtime drives the same loop', () => {
  test('the loop runs to the turn ceiling and then stops on its own', async () => {
    // One client turn kicks it off; every later turn must come from the loop.
    // The ceiling both proves it looped and proves it is bounded.
    const goal = {
      ...activeGoal(),
      maxContinuationTurns: 3,
    }
    const h = harness(goal, () => ({ toolUses: 1 }))

    await h.runClientTurn('kick off')
    for (let i = 0; i < 50; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      if (h.getGoal()?.status !== 'active') break
    }

    // Three continuing turns and one wrap-up after the ceiling.
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.submitted).toHaveLength(5)
    expect(h.submitted[4]!.prompt).toContain('the automatic turn limit was reached')
    await h.runClientTurn('show the outcome')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.submitted).toHaveLength(6)
    expect(h.submitted[0]!.isMeta).toBeUndefined()
    expect(h.submitted.slice(1, 5).every(entry => entry.isMeta === true)).toBe(true)
    expect(h.getGoal()!.continuationTurns).toBe(4)
    expect(h.getGoal()!.status).toBe('budget_limited')
    expect(h.getGoal()!.statusReason).toBe('turn_budget_exhausted')
  })

  test('a non-schedulable goal produces no automatic turn', async () => {
    const h = harness(
      updateThreadGoalStatus(activeGoal(), 'paused', 'user_paused', NOW),
      () => ({ toolUses: 1 }),
    )

    await h.runClientTurn('one user turn')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(h.submitted).toHaveLength(1)
  })

  test('a user turn is charged, but not as an automatic continuation', async () => {
    const h = harness(activeGoal(), () => ({
      toolUses: 1,
      cumulativeInput: 500,
      cumulativeOutput: 50,
    }))
    h.detach()

    // Re-attach with the loop suppressed so exactly one turn is observed.
    let goal: ThreadGoal | null = activeGoal()
    const fake = createFakeController(() => ({
      cumulativeInput: 500,
      cumulativeOutput: 50,
    }))
    attachThreadGoalScheduler({
      controller: fake.controller as never,
      ownerId: 'sidecar-1',
      getGoal: () => goal,
      saveGoal: next => {
        goal = next
      },
      hasExternalScheduler: () => true,
      now: () => NOW,
    })

    await fake.runClientTurn('do the thing')

    expect(goal!.tokensUsed).toBe(550)
    // A user-driven turn never counts toward the automatic-turn ceiling.
    expect(goal!.continuationTurns).toBe(0)
    expect(fake.submitted).toHaveLength(1)
  })

  test('an outer scheduler suppresses the loop entirely', async () => {
    let goal: ThreadGoal | null = activeGoal()
    const fake = createFakeController(() => ({ toolUses: 1 }))
    attachThreadGoalScheduler({
      controller: fake.controller as never,
      ownerId: 'sidecar-1',
      getGoal: () => goal,
      saveGoal: next => {
        goal = next
      },
      hasExternalScheduler: () => true,
      now: () => NOW,
    })

    await fake.runClientTurn('one turn only')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(fake.submitted).toHaveLength(1)
    expect(goal!.pendingAttempt).toBeNull()
  })

  test('a rate-limited turn stops the goal as usage limited', async () => {
    let goal: ThreadGoal | null = activeGoal()
    const fake = createFakeController(() => ({
      assistantError: { status: 429 },
      isError: true,
    }))
    attachThreadGoalScheduler({
      controller: fake.controller as never,
      ownerId: 'sidecar-1',
      getGoal: () => goal,
      saveGoal: next => {
        goal = next
      },
      hasExternalScheduler: () => true,
      now: () => NOW,
    })

    await fake.runClientTurn('hits the limit')

    expect(goal!.status).toBe('usage_limited')
    expect(goal!.statusReason).toBe('provider_usage_limit')
  })

  test('automatic turns with no tool calls stall the goal and stop the loop', async () => {
    const h = harness(activeGoal(), () => ({ toolUses: 0 }))

    await h.runClientTurn('kick off')
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      if (h.getGoal()?.status === 'stalled') break
    }

    expect(h.getGoal()!.status).toBe('stalled')
    expect(h.getGoal()!.statusReason).toBe('no_progress')
    // Bounded: it stopped at the threshold rather than running away.
    expect(h.submitted.length).toBeLessThanOrEqual(
      DEFAULT_MAX_GOAL_NO_PROGRESS_TURNS + 1,
    )
  })

  test('an earlier worker\'s tool calls are not progress for an idle automatic turn', async () => {
    const h = harness(activeGoal(), () => ({ toolUses: 0, backgroundToolUses: 2 }))

    await h.runClientTurn('kick off')
    for (let i = 0; i < 30; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      if (h.getGoal()?.status !== 'active') break
    }

    expect(h.getGoal()!.status).toBe('stalled')
    expect(h.getGoal()!.statusReason).toBe('no_progress')
  })

  test('a tool-using loop that repeats itself is stopped, not run forever', async () => {
    // The coarse signal cannot catch this: every turn calls a tool. What stops
    // it is that the call and its result are identical each time.
    const h = harness(activeGoal(), () => ({
      toolUses: 1,
      toolResult: 'identical every time',
    }))

    await h.runClientTurn('kick off')
    for (let i = 0; i < 30; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      if (h.getGoal()?.status !== 'active') break
    }

    expect(h.getGoal()!.status).toBe('stalled')
    expect(h.getGoal()!.statusReason).toBe('no_progress')
    // Well inside the 20-turn ceiling: repetition caught it first.
    expect(h.submitted.length).toBeLessThan(10)
  })

  test('a tool-using turn whose results keep changing is not stopped', async () => {
    // The false positive this must avoid: real progress looks like repetition
    // if the result is ignored.
    let counter = 0
    const h = harness(activeGoal(), () => ({
      toolUses: 1,
      toolResult: 'output ' + counter++,
    }))

    await h.runClientTurn('kick off')
    for (let i = 0; i < 40; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      if (h.getGoal()?.status !== 'active') break
    }

    // It ran until the turn ceiling, not until a false stall.
    expect(h.getGoal()!.statusReason).toBe('turn_budget_exhausted')
    expect(h.getGoal()!.status).toBe('budget_limited')
  })

  test('detach stops the loop', async () => {
    const h = harness(activeGoal(), () => ({ toolUses: 1 }))
    h.detach()

    await h.runClientTurn('kick off')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(h.submitted).toHaveLength(1)
  })
})


test('handoff suspension retains source usage and holds the goal until continuation ownership is released', async () => {
  let goal: ThreadGoal | null = { ...activeGoal(), maxContinuationTurns: 1 }
  let turns = 0
  let controller!: AppSessionController
  controller = new AppSessionController({
    async *runTurn() {
      turns++
      if (turns === 1) controller.reserveHandoff('goal-handoff')
      yield { type: 'result', subtype: turns === 1 ? 'handoff' : 'success', operation_id: 'goal-handoff',
        transcript_boundary: { tip_uuid: 'durable-tip', tool_use_id: 'jump-call' },
        is_error: false, usage: { input_tokens: 500 + (turns - 1) * 100, output_tokens: 50 },
        modelUsage: {}, permission_denials: [], uuid: 'result', session_id: 'session',
        duration_ms: 1, duration_api_ms: 1, num_turns: 1, stop_reason: 'tool_use', total_cost_usd: 0 }
    },
  })
  const attachment = attachThreadGoalScheduler({ controller, ownerId: 'handoff-goal-owner',
    getGoal: () => goal, saveGoal: next => { goal = next }, now: () => NOW })
  try {
    await controller.submit('select the goal workspace')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(goal!.tokensUsed).toBe(550)
    expect(goal!.status).toBe('active')
    expect(goal!.continuationTurns).toBe(0)
    expect(controller.canStartAutomaticTurn()).toBe(false)
    expect(controller.getHandoffReservation()).toBe('goal-handoff')
    await controller.continueHandoff('goal-handoff')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(turns).toBe(2)
    expect(goal!.tokensUsed).toBe(650)
    controller.releaseHandoffReservation('goal-handoff')
    for (let i = 0; i < 20 && goal!.status === 'active'; i++) await new Promise(resolve => setTimeout(resolve, 0))
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
    expect(turns).toBe(4)
    expect(goal!.continuationTurns).toBe(2)
    expect(goal!.tokensUsed).toBe(850)
  } finally { attachment.detach() }
})

test('settled failed handoff remains blocked by user reconciliation after reservation release', async () => {
  let goal: ThreadGoal | null = activeGoal()
  let turns = 0
  let controller!: AppSessionController
  controller = new AppSessionController({
    async *runTurn() {
      turns++
      controller.reserveHandoff('failed-goal-handoff')
      yield { type: 'result', subtype: 'handoff', is_error: false, usage: { input_tokens: 500, output_tokens: 50 } } as never
    },
    persistHandoffOutcome: async () => [],
  })
  const attachment = attachThreadGoalScheduler({ controller, ownerId: 'failed-handoff-goal-owner',
    getGoal: () => goal, saveGoal: next => { goal = next }, now: () => NOW })
  try {
    await controller.submit('select the goal workspace')
    await controller.settleHandoff('failed-goal-handoff', 'failed')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(controller.getHandoffReservation()).toBeNull()
    expect(controller.requiresHandoffReconciliation()).toBe(true)
    expect(turns).toBe(1)
    expect(goal!.tokensUsed).toBe(550)
    expect(goal!.continuationTurns).toBe(0)
  } finally { attachment.detach() }
})

test.each([undefined, 1])('desktop retries an idle goal wake when tool receipts clear (budget=%s)', async budget => {
  let goal = createThreadGoal('session-1', 'Retry when tool receipts clear', budget, NOW)
  let awaitingReceipts = false
  let turns = 0
  const retried = Promise.withResolvers<void>()
  const controller = new AppSessionController({
    hasUnresolvedToolEffects: () => awaitingReceipts,
    async *runTurn() {
      turns++
      awaitingReceipts = true
      if (turns === 2) retried.resolve()
      yield { type: 'result', subtype: 'success', usage: { input_tokens: turns, output_tokens: 0 } } as never
    },
  })
  const attachment = attachThreadGoalScheduler({
    controller, ownerId: 'receipt-test', getGoal: () => goal, saveGoal: next => { goal = next }, now: () => NOW,
  })
  try {
    await controller.submit('Start')
    expect(turns).toBe(1)
    awaitingReceipts = false
    controller.notifyToolReceiptSettlement()
    await retried.promise
    expect(turns).toBe(2)
  } finally {
    attachment.detach()
    controller.dispose()
  }
}, 2000)

test.each([false, true])('a pending desktop wrap-up survives reopening and runs once (claimed=%s)', async claimed => {
  let goal = updateThreadGoalStatus(
    createThreadGoal('session-1', 'Resume pending wrap-up', 1, NOW),
    'budget_limited', 'token_budget_exhausted', NOW + 1,
  )
  let leaseExpiresAtMs = 0
  if (claimed) {
    const nowMs = Date.now()
    const { record } = recordThreadGoalWake({
      record: goal, goalId: goal.goalId, goalRevision: goal.revision,
      trigger: 'budget-wrap-up', sourceId: 'before-reopen', nowMs,
    })
    const claim = claimThreadGoalAttempt({
      record, attemptId: record.pendingAttempt!.attemptId, ownerId: 'previous-instance',
      currentGoalRevision: goal.revision, nowMs, leaseMs: 40,
    })
    if (claim.outcome !== 'claimed') throw new Error(`Test could not claim wrap-up: ${claim.outcome}`)
    leaseExpiresAtMs = claim.record.pendingAttempt!.leaseExpiresAtMs
    goal = { ...goal, ...claim.record }
  }
  let turns = 0
  const submitted = Promise.withResolvers<void>()
  const controller = new AppSessionController({
    async *runTurn() {
      turns++
      expect(Date.now()).toBeGreaterThanOrEqual(leaseExpiresAtMs)
      expect(goal.budgetWrapUpPending).toBe(false)
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 0 } } as never
      submitted.resolve()
    },
  })
  const reopen = () => attachThreadGoalScheduler({
    controller, ownerId: 'wrap-restart', getGoal: () => goal, saveGoal: next => { goal = next },
  })
  const first = reopen()
  try {
    await submitted.promise
    first.detach()
    const second = reopen()
    try {
      controller.notifyToolReceiptSettlement()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(turns).toBe(1)
      expect(goal.budgetWrapUpPending).toBe(false)
    } finally {
      second.detach()
    }
  } finally {
    first.detach()
    controller.dispose()
  }
}, 2000)

test('rest is charged at manual turn settlement and admits one ordinary goal wrap-up', async () => {
  let now = NOW
  let goal = createThreadGoal('session-1', 'Wait for the build', undefined, now)
  const rest = Promise.withResolvers<void>()
  const wake = Promise.withResolvers<void>()
  const wrapped = Promise.withResolvers<void>()
  let turns = 0
  const controller = new AppSessionController({
    async *runTurn({ options }) {
      turns++
      if (turns === 1) {
        expect(options?.composer).toBe(true)
        options?.onPersistentStatus?.({ until: now + 43_200_000 })
        rest.resolve()
        await wake.promise
        options?.onPersistentStatus?.({ until: null })
      } else {
        expect(options?.isMeta).toBe(true)
        expect(options?.composer).toBeUndefined()
        wrapped.resolve()
      }
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 0, output_tokens: 0 } } as never
    },
  })
  const attachment = attachThreadGoalScheduler({
    controller, ownerId: 'persistent-rest', getGoal: () => goal, saveGoal: next => { goal = next }, now: () => now,
  })
  try {
    const running = controller.submit('Watch the local build', { composer: true })
    await rest.promise
    now += 43_200_000
    expect(goal.status).toBe('active')
    expect(turns).toBe(1)
    wake.resolve()
    await running
    await wrapped.promise
    expect(goal).toMatchObject({ status: 'budget_limited', budgetWrapUpPending: false })
    expect(turns).toBe(2)
  } finally {
    attachment.detach()
    controller.dispose()
  }
})
