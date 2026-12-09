import { getSessionId } from '../bootstrap/state.js'
import { readSessionState, type WorkerSession } from './workerState.js'
import type { ThreadGoalDependency } from './threadGoalWait.js'

type KnownWorker = Pick<WorkerSession, 'agentId' | 'status' | 'handle' | 'goalId'>

export function threadGoalWorkerIds(goalId: string, workers: readonly KnownWorker[]): string[] {
  return workers.filter(worker => worker.goalId === goalId).map(worker => worker.agentId)
}

/**
 * The work a goal is currently waiting on.
 *
 * Deliberately derived from durable session state rather than declared by the
 * model. A goal that asked the model "are you waiting on anything?" would get
 * an answer shaped by whatever the model believed, and the failure mode is the
 * expensive one: a goal that thinks it is unblocked spends its whole turn
 * ceiling asking a worker whether it has finished.
 *
 * Worker sessions are the source today because they are the dependency the
 * engine already tracks durably and already blocks completion on. Processes,
 * approvals, and child sessions use the same wait vocabulary and can be added
 * here without touching the scheduler.
 */
function toUnresolvedDependencies(
  workers: readonly KnownWorker[],
): ThreadGoalDependency[] {
  return workers
    // ONLY genuinely running work. A completed worker's result is delivered to
    // the parent session on its next turn. Parking on completed work deadlocked
    // the goal against itself: it waited for something only the turn it refused
    // to take could clear.
    .filter(worker => worker.status === 'running')
    .map(worker => ({
      kind: 'worker' as const,
      subjectId: worker.agentId,
      // The handle is a runtime-assigned name, not model prose.
      label:
        worker.handle && worker.handle !== worker.agentId
          ? worker.handle
          : worker.agentId,
    }))
}

/**
 * Cached view for the scheduler's synchronous port.
 *
 * The scheduler asks for dependencies inside a synchronous decision, but the
 * session state lives on disk. The runtime refreshes this at turn boundaries,
 * which is exactly when the answer can have changed, and the scheduler reads
 * the last refreshed value.
 */
export function createThreadGoalDependencyCache(): {
  read(goalId?: string): readonly ThreadGoalDependency[]
  /** Every child agent launched by the admitted goal, including completed workers. */
  readChildAgentIds(goalId?: string): readonly string[]
  refresh(): Promise<void>
} {
  let workerRecords: readonly KnownWorker[] = []
  let available = false
  return {
    read: goalId => available
      ? toUnresolvedDependencies(goalId ? workerRecords.filter(worker => worker.goalId === goalId) : workerRecords)
      : [],
    readChildAgentIds: goalId => goalId
      ? threadGoalWorkerIds(goalId, workerRecords)
      : workerRecords.map(worker => worker.agentId),
    async refresh() {
      try {
        const sessionState = await readSessionState(getSessionId())
        workerRecords = Object.values(sessionState?.knownWorkers ?? {})
        available = true
      } catch {
        // A read failure must not park the goal on imagined work, and must not
        // fail the turn that triggered the refresh. Previously-seen children
        // are kept so a transient failure cannot reset the expansion budget.
        available = false
      }
    },
  }
}
