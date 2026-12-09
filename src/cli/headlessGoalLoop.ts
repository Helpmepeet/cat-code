import { getSessionId } from '../bootstrap/state.js'
import type { AppState } from '../state/AppState.js'
import type { Message } from '../types/message.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { saveThreadGoal } from '../utils/sessionStorage.js'
import {
  didThreadGoalTurnMakeProgress,
  pauseActiveThreadGoalOnAbort,
} from '../utils/threadGoal.js'
import { createThreadGoalDependencyCache } from '../utils/threadGoalDependencies.js'
import {
  createThreadGoalScheduler,
  type ThreadGoalRunningAttempt,
  type ThreadGoalScheduler,
} from '../utils/threadGoalScheduler.js'
import { sumRealThreadGoalUsage } from '../utils/threadGoalUsage.js'
import { isRateLimitErrorMessage } from '../services/rateLimitMessages.js'
import { detectThreadGoalRepetition } from '../utils/threadGoalRepetition.js'
import { collectThreadGoalToolCalls } from '../utils/threadGoalToolCalls.js'

/**
 * The goal loop for headless (`-p`) runs.
 *
 * Headless previously executed one turn and exited, so `/goal` was interactive
 * behaviour that quietly did nothing here. This drives the SAME scheduler the
 * terminal, desktop, and web runtimes use, at headless's own idle boundary:
 * the point where the command queue has drained and no background task is
 * outstanding.
 *
 * It changes what a `-p` invocation can do, so it has an off switch. It is
 * only ever reachable when a goal is active, and a fresh `-p` session has no
 * goal unless the model created one or a resume restored one.
 */

/** Escape hatch for a caller that needs one-shot behaviour unconditionally. */
export const DISABLE_HEADLESS_GOAL_LOOP_ENV = 'CLAUDE_CODE_DISABLE_GOAL_LOOP'

export type HeadlessGoalLoop = {
  /** Bind the dequeued turn before its model or tools run. */
  beginTurn(continuation: boolean): boolean
  getAdmittedTurn(): { goalId: string; automatic: boolean } | undefined
  observeTurnMessage(message: Message): void
  /** Account each turn even when another input is already queued. */
  settleTurn(): Promise<void>
  /**
   * The next continuation prompt, or null to finish the run.
   *
   * Call at the idle boundary after the last turn has been settled.
   */
  nextContinuation(): Promise<string | null>
  /**
   * Pause an active goal because the run was interrupted.
   *
   * Call from the abort path. Skipping the idle boundary stops THIS run from
   * continuing, but leaves the goal durably active, so the next `--resume`
   * reads a runnable goal and relaunches the work that was just interrupted.
   * The terminal already pauses on abort; this is the same rule for `-p`.
   */
  pauseOnAbort(): void
}

export function createHeadlessGoalLoop({
  getAppState,
  setAppState,
  hasPendingQuestions = () => false,
}: {
  hasPendingQuestions?: () => boolean
  getAppState: () => AppState
  setAppState: (updater: (prev: AppState) => AppState) => void
}): HeadlessGoalLoop | null {
  if (isEnvTruthy(process.env[DISABLE_HEADLESS_GOAL_LOOP_ENV])) {
    return null
  }

  const dependencies = createThreadGoalDependencyCache()
  const chargedResponseIds = new Set<string>()
  let pendingPrompt: string | null = null
  let queuedAttempt: ThreadGoalRunningAttempt | null = null
  let runningAttempt: ThreadGoalRunningAttempt | null = null
  let manualTurn: ReturnType<ThreadGoalScheduler['admitManualTurn']> = null
  let turnStartMs = 0
  let idleSequence = 0
  let observedMessages: Message[] = []

  const saveGoal = (nextGoal: NonNullable<AppState['threadGoal']>): void => {
    saveThreadGoal(nextGoal)
    setAppState(prev =>
      prev.threadGoal?.goalId === nextGoal.goalId
        ? { ...prev, threadGoal: nextGoal }
        : prev,
    )
  }

  const scheduler = createThreadGoalScheduler({
    ownerId: `headless:${getSessionId()}`,
    now: () => Date.now(),
    getGoal: () => getAppState().threadGoal ?? null,
    saveGoal,
    // Headless has no user typing alongside it: reaching the idle boundary IS
    // the whole gate. The caller only asks when the queue has drained.
    canStartAutomaticTurn: () => !hasPendingQuestions(),
    getUnresolvedDependencies: () => dependencies.read(getAppState().threadGoal?.goalId),
    // Unlike the other runtimes, the scheduler cannot submit here: headless
    // owns its own queue. It captures the prompt instead and the caller
    // enqueues it, which keeps one scheduler deciding for every runtime.
    startTurn: ({ prompt }) => {
      pendingPrompt = prompt
      return true
    },
  })

  return {
    beginTurn(continuation) {
      if (continuation) {
        const attempt = queuedAttempt
        queuedAttempt = null
        const goal = getAppState().threadGoal
        if (!attempt) return false
        if (goal?.goalId !== attempt.goalId || goal.revision !== attempt.goalRevision ||
            goal.pendingAttempt?.attemptId !== attempt.attemptId) {
          scheduler.release(attempt.attemptId)
          return false
        }
        runningAttempt = attempt
      }
      manualTurn = runningAttempt ? null : scheduler.admitManualTurn()
      turnStartMs = Date.now()
      observedMessages = []
      return true
    },

    getAdmittedTurn() {
      const goalId = runningAttempt?.goalId ?? manualTurn?.goalId
      return goalId ? { goalId, automatic: runningAttempt !== null } : undefined
    },

    observeTurnMessage(message) {
      if (runningAttempt || manualTurn) observedMessages.push(message)
    },

    pauseOnAbort() {
      const goal = getAppState().threadGoal
      const paused = pauseActiveThreadGoalOnAbort(goal ?? null)
      if (paused && paused !== goal) saveGoal(paused)
    },

    async settleTurn() {
      const attempt = runningAttempt
      const admission = manualTurn
      const turnMessages = observedMessages
      runningAttempt = null
      manualTurn = null
      observedMessages = []
      const goalId = attempt?.goalId ?? admission?.goalId
      if (!goalId) return
      const timeDeltaSeconds = Math.max(0, Math.floor((Date.now() - turnStartMs) / 1000))
      const goal = getAppState().threadGoal
      if (goal?.goalId === goalId) await dependencies.refresh()
      const usage = sumRealThreadGoalUsage(turnMessages, chargedResponseIds)
      const toolUseCount = turnMessages.filter(
        message =>
          message.type === 'assistant' &&
          Array.isArray(message.message?.content) &&
          message.message.content.some(
            block => (block as { type?: string }).type === 'tool_use',
          ),
      ).length

      // How the turn ended, from the messages it produced. The terminal reads
      // the same signal; without it `failed` and `usage_limited` were
      // unreachable here.
      let turnFailed = false
      let turnUsageLimited = false
      for (const message of turnMessages) {
        if (
          message.type !== 'assistant' ||
          !('isApiErrorMessage' in message) ||
          !message.isApiErrorMessage
        ) {
          continue
        }
        turnFailed = true
        const text = Array.isArray(message.message?.content)
          ? message.message.content
              .map(block =>
                (block as { type?: string; text?: string }).type === 'text'
                  ? ((block as { text?: string }).text ?? '')
                  : '',
              )
              .join('')
          : ''
        // A usage limit is not flaky: retrying cannot clear it, so it stops
        // the goal outright rather than spending the retry allowance.
        if (isRateLimitErrorMessage(text)) turnUsageLimited = true
      }

      const repetition = detectThreadGoalRepetition({
        history: goal?.goalId === goalId ? goal.callHistory : [],
        calls: collectThreadGoalToolCalls(turnMessages),
      })

      const settled = scheduler.settle({
        attempt,
        manualTurn: admission ?? undefined,
        goalId,
        accounting: {
          usage,
          chargedResponseIds: usage.chargedResponseIds,
          contextGrowthTokens: 0,
          timeDeltaSeconds,
          madeNoProgress:
            !didThreadGoalTurnMakeProgress({
              continuationKind: attempt?.kind ?? null,
              toolUseCount,
            }) || repetition.repeatedEverything,
          callHistory: repetition.nextHistory,
          childAgentIds: dependencies.readChildAgentIds(goalId),
          // Derived, not assumed. Hardcoding false made `failed` and
          // `usage_limited` unreachable on -p: a goal whose every turn errored
          // burned its whole ceiling, and a provider 429 was retried instead
          // of stopping.
          failed: turnFailed,
          providerUsageLimited: turnUsageLimited,
        },
      })
      if (settled) {
        for (const id of usage.chargedResponseIds) chargedResponseIds.add(id)
      }
    },

    async nextContinuation() {
      if (queuedAttempt || !getAppState().threadGoal) return null
      await dependencies.refresh()
      pendingPrompt = null
      idleSequence += 1
      await scheduler.wake({
        trigger: 'idle',
        sourceId: `headless-idle:${idleSequence}`,
      })

      if (!pendingPrompt) return null
      queuedAttempt = scheduler.getRunningAttempt()
      return pendingPrompt
    },
  }
}
