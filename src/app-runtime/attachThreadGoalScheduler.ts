import type { AppSessionController } from './AppSessionController.js'
import type { AppSessionEvent } from './sessionEvents.js'
import { createTurnFrameOwnership } from './turnFrameOwnership.js'
import { isRateLimitErrorMessage } from '../services/rateLimitMessages.js'
import type { ThreadGoal } from '../utils/threadGoal.js'
import {
  createThreadGoalScheduler,
  type ThreadGoalRunningAttempt,
  type ThreadGoalScheduler,
} from '../utils/threadGoalScheduler.js'
import {
  EMPTY_THREAD_GOAL_USAGE_DELTA,
  type ThreadGoalUsageDelta,
} from '../utils/threadGoalUsage.js'
import { createThreadGoalDependencyCache } from '../utils/threadGoalDependencies.js'
import {
  detectThreadGoalRepetition,
  type ThreadGoalToolCall,
} from '../utils/threadGoalRepetition.js'

/**
 * Drives the shared goal scheduler from an AppSessionController.
 *
 * This is the adapter that gives the desktop, web, and headless runtimes the
 * same goal loop the terminal has. It is deliberately built on the controller's
 * EVENT STREAM alone, with no reference to QueryEngine internals, so any
 * adapter that satisfies AppSessionControllerAdapter gets the loop for free.
 *
 * It owns no policy: schedulability, wake idempotency, attempt fencing, and
 * charging all live in threadGoalScheduler.ts. What lives here is the
 * translation between one runtime's events and that scheduler's ports.
 */

type TurnUsageTotals = {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
}

const EMPTY_TOTALS: TurnUsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
}

function readCumulativeUsage(value: unknown): TurnUsageTotals | null {
  if (!value || typeof value !== 'object') return null
  const usage = value as Record<string, unknown>
  const num = (key: string): number => {
    const raw = usage[key]
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
  }
  return {
    inputTokens: num('input_tokens') + num('cache_creation_input_tokens'),
    outputTokens: num('output_tokens'),
    cachedInputTokens: num('cache_read_input_tokens'),
  }
}

/**
 * Turn usage from two cumulative snapshots.
 *
 * `result.usage` is the engine's running total for the LIFE of its QueryEngine
 * instance, not the turn, so the turn's cost is the difference. A decrease
 * means the engine was replaced (a resume mints a fresh instance starting at
 * zero), in which case the new total IS the delta rather than a negative
 * number to clamp away.
 */
export function diffCumulativeTurnUsage(
  previous: TurnUsageTotals,
  current: TurnUsageTotals,
): ThreadGoalUsageDelta {
  const restarted =
    current.inputTokens < previous.inputTokens ||
    current.outputTokens < previous.outputTokens
  const base = restarted ? EMPTY_TOTALS : previous

  const inputTokens = Math.max(0, current.inputTokens - base.inputTokens)
  const outputTokens = Math.max(0, current.outputTokens - base.outputTokens)
  const cachedInputTokens = Math.max(
    0,
    current.cachedInputTokens - base.cachedInputTokens,
  )

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    billableTokens: inputTokens + outputTokens,
    responseCount: inputTokens + outputTokens > 0 ? 1 : 0,
  }
}

export type AttachThreadGoalSchedulerOptions = {
  controller: Pick<AppSessionController, 'subscribe' | 'submit'> & Partial<Pick<AppSessionController, 'canStartAutomaticTurn' | 'subscribeHandoffStatus' | 'waitForInitialization'>>
  /** Stable per-session id written into the attempt lease. */
  ownerId: string
  getGoal(): ThreadGoal | null
  saveGoal(goal: ThreadGoal): void
  hasExternalScheduler?(): boolean
  now?(): number
}

export type ThreadGoalSchedulerAttachment = {
  scheduler: ThreadGoalScheduler
  getAdmittedTurn(): { goalId: string; automatic: boolean } | undefined
  detach(): void
}

export function attachThreadGoalScheduler({
  controller,
  ownerId,
  getGoal,
  saveGoal,
  hasExternalScheduler,
  now = () => Date.now(),
}: AttachThreadGoalSchedulerOptions): ThreadGoalSchedulerAttachment {
  let activeTurn = false
  let idleSequence = 0
  let wakePending = false
  let detached = false
  let wrapRetryTimer: ReturnType<typeof setTimeout> | undefined
  const wrapUpPending = () => {
    const goal = getGoal()
    return goal?.status === 'budget_limited' && goal.budgetWrapUpPending === true
  }
  // Refreshed at turn boundaries, which is exactly when the set of
  // outstanding work can have changed.
  const dependencies = createThreadGoalDependencyCache()

  // Per-turn state, reset at every turn start.
  let turnAttempt: ThreadGoalRunningAttempt | null = null
  let turnGoalId: string | null = null
  let manualTurn: ReturnType<ThreadGoalScheduler['admitManualTurn']> = null
  let turnStartMs = 0
  let turnToolUseCount = 0
  // Tool calls this turn, joined by tool_use id so a call's identity includes
  // the result it produced. Without the result, re-running a check that now
  // passes would look like repetition.
  const turnToolUses = new Map<string, { toolName: string; input: unknown }>()
  const turnToolResults = new Map<string, unknown>()
  let turnFailed = false
  let turnSuspended = false
  let turnUsageLimited = false
  let turnUsage: ThreadGoalUsageDelta = EMPTY_THREAD_GOAL_USAGE_DELTA
  let cumulativeUsage: TurnUsageTotals = EMPTY_TOTALS

  const scheduler = createThreadGoalScheduler({
    ownerId,
    now,
    getGoal,
    saveGoal,
    // The controller refuses a second concurrent turn itself, so "no turn is
    // running" is the whole gate here. There is no queued-input or dialog
    // concept on this path: a client submit simply wins the race by starting
    // the turn first, which this then observes.
    canStartAutomaticTurn: () => !activeTurn && (controller.canStartAutomaticTurn?.() ?? true),
    getUnresolvedDependencies: () => dependencies.read(getGoal()?.goalId),
    scheduleWake: (delayMs, run) => {
      const handle = setTimeout(run, delayMs)
      // Never hold the process open for a goal deadline.
      handle.unref?.()
      return () => clearTimeout(handle)
    },
    ...(hasExternalScheduler ? { hasExternalScheduler } : {}),
    startTurn: ({ prompt, attemptId }) => {
      // Not awaited: submit resolves when the TURN ends, and awaiting it would
      // hold the wake open for the whole turn. But a submit can reject
      // SYNCHRONOUSLY ("Session turn already running") before any turn.status
      // is emitted, in which case endTurn never runs and the in-memory
      // `running` guard would stay set for the life of the process with no
      // reclaim path. Releasing the attempt in the catch closes that.
      void Promise.resolve(controller.submit(prompt, { isMeta: true })).catch(
        () => {
          scheduler.release(attemptId)
        },
      )
      return true
    },
  })

  const turnFrames = createTurnFrameOwnership()

  function beginTurn(): void {
    turnFrames.reset()
    turnAttempt = scheduler.getRunningAttempt()
    manualTurn = turnAttempt ? null : scheduler.admitManualTurn()
    turnGoalId = turnAttempt?.goalId ?? manualTurn?.goalId ?? null
    const goal = getGoal()
    // The controller has admitted the wrap-up. Record it before provider work
    // so reopening a partially delivered wrap-up never submits another one.
    if (turnAttempt?.kind === 'budget-wrap-up' && goal && goal.goalId === turnGoalId &&
        goal.budgetWrapUpPending === true) {
      saveGoal({ ...goal, budgetWrapUpPending: false })
    }
    turnStartMs = now()
    turnToolUseCount = 0
    turnToolUses.clear()
    turnToolResults.clear()
    turnFailed = false
    turnSuspended = false
    turnUsageLimited = false
    turnUsage = EMPTY_THREAD_GOAL_USAGE_DELTA
  }

  function endTurn(): void {
    const attempt = turnAttempt
    const goalId = turnGoalId
    const admission = manualTurn
    manualTurn = null
    turnAttempt = null
    turnGoalId = null

    // Only calls whose result arrived are judged: a call still in flight has
    // no identity yet, and guessing one would produce false repetitions.
    const calls: ThreadGoalToolCall[] = []
    for (const [id, use] of turnToolUses) {
      if (!turnToolResults.has(id)) continue
      calls.push({
        toolName: use.toolName,
        input: use.input,
        result: turnToolResults.get(id),
      })
    }
    const goalNow = getGoal()
    const repetition = detectThreadGoalRepetition({
      history: goalNow?.callHistory ?? [],
      calls,
    })

    if (goalId) {
      const accounting = {
        usage: turnUsage,
        // The response ledger is only needed where overlapping walks of one
        // message array can double-charge. This path derives usage from a
        // monotonic total, so there is nothing to dedupe.
        chargedResponseIds: [],
        contextGrowthTokens: 0,
        timeDeltaSeconds: Math.max(
          0,
          Math.floor((now() - turnStartMs) / 1000),
        ),
        // A turn that only reproduced calls it had already made, with the
        // same results, advanced nothing even though it used tools.
        madeNoProgress:
          !turnSuspended &&
          attempt !== null &&
          (turnToolUseCount === 0 || repetition.repeatedEverything),
        callHistory: repetition.nextHistory,
        failed: turnFailed,
        providerUsageLimited: turnUsageLimited,
      }
      scheduler.settle({
        attempt,
        goalId,
        manualTurn: admission ?? undefined,
        accounting: { ...accounting, childAgentIds: dependencies.readChildAgentIds(goalId) },
      })
    }
  }

  async function wakeAfterIdle() {
    if (detached || activeTurn || (!wakePending && !wrapUpPending())) return
    if (!(controller.canStartAutomaticTurn?.() ?? true)) return
    wakePending = false
    const decision = await scheduler.wake({
      trigger: wrapUpPending() ? 'budget-wrap-up' : 'idle',
      sourceId: `idle:${++idleSequence}`,
    })
    if (decision.type === 'skipped' &&
        (decision.reason === 'host-busy' || decision.reason === 'attempt-in-flight')) {
      wakePending = true
      const lease = getGoal()?.pendingAttempt
      // Reopening after a crash between claim and admission leaves no local
      // turn to signal idle. Retry once the persisted claim can be reclaimed.
      if (!detached && !wrapRetryTimer && wrapUpPending() && !scheduler.getRunningAttempt() &&
          decision.reason === 'attempt-in-flight' && lease && lease.leaseExpiresAtMs > 0) {
        wrapRetryTimer = setTimeout(() => {
          wrapRetryTimer = undefined
          void wakeAfterIdle()
        }, Math.max(1, lease.leaseExpiresAtMs - now()))
        wrapRetryTimer.unref?.()
      }
    }
  }

  function observeMessage(message: unknown): void {
    if (!message || typeof message !== 'object') return
    const sdk = message as Record<string, unknown>

    if (sdk.type === 'assistant_error') {
      turnFailed = true
      if (
        sdk.status === 429 ||
        (typeof sdk.error === 'string' && isRateLimitErrorMessage(sdk.error))
      ) {
        turnUsageLimited = true
      }
      return
    }

    if (sdk.type === 'assistant' || sdk.type === 'user') {
      const inner = sdk.message as { content?: unknown } | undefined
      if (!Array.isArray(inner?.content)) return
      for (const block of inner.content) {
        if (!block || typeof block !== 'object') continue
        const typed = block as Record<string, unknown>
        if (typed.type === 'tool_use') {
          turnToolUseCount += 1
          if (typeof typed.id === 'string') {
            turnToolUses.set(typed.id, {
              toolName: typeof typed.name === 'string' ? typed.name : 'unknown',
              input: typed.input,
            })
          }
        } else if (
          typed.type === 'tool_result' &&
          typeof typed.tool_use_id === 'string'
        ) {
          turnToolResults.set(typed.tool_use_id, typed.content)
        }
      }
      return
    }

    if (sdk.type === 'result') {
      if (sdk.subtype === 'handoff') turnSuspended = true
      if (sdk.is_error === true) turnFailed = true
      const current = readCumulativeUsage(sdk.usage)
      if (current) {
        turnUsage = diffCumulativeTurnUsage(cumulativeUsage, current)
        cumulativeUsage = current
      }
    }
  }

  const unsubscribe = controller.subscribe((event: AppSessionEvent) => {
    if (event.type === 'message') {
      // A worker from an earlier turn is not this turn's progress.
      if (turnFrames.observe(event.message)) observeMessage(event.message)
      return
    }
    if (event.type !== 'turn.status') return

    if (event.activeTurn) {
      if (activeTurn) return
      activeTurn = true
      beginTurn()
      return
    }

    if (!activeTurn) {
      void wakeAfterIdle()
      return
    }
    activeTurn = false
    endTurn()
    wakePending = true
    void dependencies.refresh().then(wakeAfterIdle)
  })

  const unsubscribeHandoff = controller.subscribeHandoffStatus?.(() => {
    if (activeTurn || !(controller.canStartAutomaticTurn?.() ?? true)) return
    // Destination turn completion occurs before the host durably releases its
    // reservation. Retry the idle wake when that ownership barrier clears.
    void dependencies.refresh().then(wakeAfterIdle)
  })

  if (wrapUpPending()) {
    void Promise.resolve().then(() => controller.waitForInitialization?.())
      .then(() => dependencies.refresh()).then(wakeAfterIdle, () => {})
  }

  return {
    scheduler,
    getAdmittedTurn: () => turnGoalId
      ? { goalId: turnGoalId, automatic: turnAttempt !== null }
      : undefined,
    detach() {
      detached = true
      if (wrapRetryTimer) clearTimeout(wrapRetryTimer)
      unsubscribe()
      unsubscribeHandoff?.()
    },
  }
}
