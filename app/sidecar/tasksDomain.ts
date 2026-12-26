import { MAX_FOCUSED_BASH_JOBS, MAX_FOCUSED_BASH_LABEL_CHARS, type FocusedBashJob } from '../shared/focusedBashJobs.js'
/**
 * Tasks read-seam (P4-9) — the domain recipe (`docs/migration/backlog/phase4.md`
 * Standing rules) applied to the background-task model: a domain service that
 * reads the SAME `AppState.tasks` the engine mutates
 * (`src/state/AppStateStore.ts:164`), no renderer-authored writes. Read-only in
 * v1 — kill/stop/inspect verbs stay engine-side (`/tasks` command,
 * `src/commands/tasks/tasks.tsx`); no new inbound vocabulary is added here.
 */
import type { AppStateStore } from '../../src/state/AppStateStore.js'
import type { AppSessionController } from '../../src/app-runtime/AppSessionController.js'
import { hasForegroundTasks } from '../../src/tasks/LocalShellTask/LocalShellTask.js'
import { getCodeModeActivityPhase } from '../../src/tasks/CodeModeTask.js'
import { isMainSessionTask } from '../../src/tasks/LocalMainSessionTask.js'
import { isBackgroundTask, type TaskState } from '../../src/tasks/types.js'
import { isEnvTruthy } from '../../src/utils/envUtils.js'
import { deriveHasUnblockedDelegatedWork } from '../../src/utils/tuiSessionStatus.js'
import type {
  TaskSnapshotItem,
  TasksSnapshot,
  TaskSubagentMetadata,
} from '../shared/protocol.js'
import { subscribeToProjection } from './projectedSubscription.js'
import { deriveUnfinishedTaskFacts, hasUnfinishedCodeModeTask, type UnfinishedTaskFacts } from './unfinishedWork.js'

export type SidecarTasksDomain = {
  /** Live read-only snapshot over the same app-state store the runtime mutates. */
  getSnapshot(): TasksSnapshot
  /**
   * IDLE-PARK gate (decisions/IDLE-PARK.md §3) — true iff ANY task is running or
   * pending, read from the RAW `AppState.tasks` map, FOREGROUND-INCLUSIVE and
   * unfiltered. `getSnapshot`'s `isVisibleBackgroundTask` + foregrounded-
   * local_agent filter is a DISPLAY concern and would hide a foregrounded agent-
   * mode worker the user is watching run — parking over which would kill a live
   * turn (a no-turn-loss breach). The park gate must see every live worker, so it
   * reads the store directly, never the display snapshot.
   */
  hasLiveWork(): boolean
  /** Raw-state facts for the explicit keep-awake completion read. */
  readUnfinishedWork(): UnfinishedTaskFacts
  subscribe(listener: () => void): () => void
}

type TaskPermissionController = Pick<AppSessionController,
  'isTurnActive' | 'getPendingAgentPermissionRequests' | 'getPendingBackgroundScriptApprovals'>

export function createSidecarTasksDomain(
  appStateStore: AppStateStore,
  controller?: TaskPermissionController & Pick<AppSessionController, 'subscribe'>,
): SidecarTasksDomain {
  const getSnapshot = (): TasksSnapshot => {
    const state = appStateStore.getState()
    return {
      ...tasksSnapshot(state.tasks, state.foregroundedTaskId),
      hasForegroundTask:
        !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS) &&
        hasForegroundTasks(state),
      ...(controller ? { hasOperationalWork: hasOperationalWork(state.tasks, controller) } : {}),
    }
  }
  return {
    getSnapshot,
    readUnfinishedWork() {
      const state = appStateStore.getState()
      const pending = controller?.getPendingAgentPermissionRequests() ?? []
      const actors = new Set(pending.map(({ request }) => request.agent_id ?? ''))
      return deriveUnfinishedTaskFacts(state.tasks, actors, controller?.getPendingBackgroundScriptApprovals())
    },
    hasLiveWork() {
      // Explicit type (the same `tasksSnapshot` accepts) so `Object.values`
      // infers `TaskState`, not `unknown`, under the sidecar's engine graph.
      const tasks: Record<string, TaskState> | undefined =
        appStateStore.getState().tasks
      if (!tasks) return false
      return Object.values(tasks).some(
        task => task.status === 'running' || task.status === 'pending' || hasUnfinishedCodeModeTask(task),
      )
    },
    subscribe(listener) {
      return subscribeToProjection(
        changed => {
          const stopState = appStateStore.subscribe(changed)
          const stopController = controller?.subscribe(event => {
            if (event.type === 'turn.status' || event.type === 'permission.requested' || event.type === 'permission.resolved') changed()
          })
          return () => { stopState(); stopController?.() }
        },
        getSnapshot,
        listener,
      )
    },
  }
}

function hasOperationalWork(
  tasks: Record<string, TaskState>,
  controller: TaskPermissionController,
): boolean {
  const pending = controller.getPendingAgentPermissionRequests()
  const blockedScripts = controller.getPendingBackgroundScriptApprovals()
  const blockedActors = new Set(pending.flatMap(({ request }) => request.agent_id ? [request.agent_id] : []))
  const live = Object.entries(tasks).filter(([, task]) =>
    (task.status === 'running' || task.status === 'pending' || hasUnfinishedCodeModeTask(task)) && !isMainSessionTask(task))
  const delegated = Object.fromEntries(live.filter(([, task]) =>
    task.type !== 'local_agent' || !blockedActors.has(task.agentId)))
  const standalone = live.some(([, task]) =>
    task.type === 'local_bash' && task.kind !== 'monitor' || task.type === 'dream' ||
    (task.type === 'code_mode' && hasUnfinishedCodeModeTask(task) && !blockedScripts.some(owner =>
      owner.cellId === task.cellId && owner.generation === task.generation)))
  // A foreground tool owns the parent turn until it settles. Count that tool,
  // not the parent's still-active flag, while its worker awaits permission.
  const foreground = live.some(([, task]) =>
    (task.type === 'local_agent' || task.type === 'local_bash') && task.isBackgrounded === false)
  const mainBlocked = pending.some(({ request }) => !request.agent_id)
  return standalone || deriveHasUnblockedDelegatedWork(delegated, blockedActors) ||
    (controller.isTurnActive() && !mainBlocked && !foreground)
}

/**
 * Mirrors `getSelectableBackgroundTasks` / `isVisibleBackgroundTask`
 * (`src/components/tasks/BackgroundTasksDialog.tsx:122-130`): a task is
 * listed if it is a live background task, OR a terminal-but-still-backgrounded
 * local_agent (so a blocked/completed handoff stays openable). The
 * foregrounded local_agent is excluded — its messages already render in the
 * main pane, matching the same file's `agent.id !== foregroundedTaskId` filter.
 */
export function tasksSnapshot(
  tasks: Record<string, TaskState> | undefined,
  foregroundedTaskId: string | undefined,
): TasksSnapshot {
  const items = Object.values(tasks ?? {})
    .filter(isVisibleBackgroundTask)
    .filter(task => !(task.type === 'local_agent' && task.id === foregroundedTaskId))
    .map(toTaskSnapshotItem)
  const subagents = Object.values(tasks ?? {}).flatMap(toSubagentMetadata)
  const focusedBashJobs: FocusedBashJob[] = Object.values(tasks ?? {})
    .filter((task): task is Extract<TaskState, { type: 'local_bash' }> => task.type === 'local_bash' && task.isBackgrounded === true && task.status !== 'pending')
    // A healthy service is background state, not progress that should follow new updates.
    .filter(task => task.workLifetime !== 'service' || task.status !== 'running')
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime))
    .slice(0, MAX_FOCUSED_BASH_JOBS)
    .flatMap(task => {
      if (task.status === 'pending' || (task.status !== 'running' && task.endTime === undefined)) return []
      return [{ id: task.id, ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
        label: task.description.slice(0, MAX_FOCUSED_BASH_LABEL_CHARS), status: task.status,
        startTime: task.startTime, ...(task.endTime !== undefined ? { endTime: task.endTime } : {}) }]
    })
  return {
    items,
    subagents,
    ...(focusedBashJobs.length ? { focusedBashJobs } : {}),
    ...(foregroundedTaskId ? { foregroundedTaskId } : {}),
  }
}

/**
 * P4-31 — a subagent branch's identity, keyed by the tool-use id its nested
 * messages already carry.
 *
 * `toolUseId` is optional on `TaskStateBase` (`src/Task.ts:50`) and the guard is
 * load-bearing, not defensive: `LocalMainSessionTask` also mints a `local_agent`
 * task, but with no `toolUseId` and a synthetic `agentType: 'main-session'`
 * (`src/tasks/LocalMainSessionTask.ts:121-138`). It is not a subagent branch and
 * must not appear here.
 *
 * `isSidechain` is a literal `true` because it is true BY CONSTRUCTION, not
 * because it was assumed: the engine records exactly these tasks' transcripts
 * through `recordSidechainTranscript` (`src/tools/AgentTool/runAgent.ts:815`,
 * `:898`). The flag itself lives only on the persisted transcript record
 * (`src/types/logs.ts:243`) and reaches no SDK message, so deriving it from the
 * task is the only honest route.
 */
function toSubagentMetadata(task: TaskState): TaskSubagentMetadata[] {
  if (task.type !== 'local_agent' || !task.toolUseId) return []
  return [{
    toolUseId: task.toolUseId,
    agentId: task.agentId,
    agentName: task.agentName ?? null,
    agentType: task.agentType,
    isSidechain: true,
    spawnedAt: task.startTime,
    // Normalised, not passed through: the engine field is optional, and the wire
    // type is a plain boolean so a card never has to treat absent as a third state.
    isBackgrounded: task.isBackgrounded === true,
  }]
}

// Inlines `isBackgroundTask` (types.ts) rather than calling it: `BackgroundTaskState`
// is structurally identical to `TaskState` (same 7-member union), so TS's aliased-
// condition narrowing on the predicate — even via a captured boolean — collapses
// the negative branch to `never`. Semantics match the source 1:1.
function isVisibleBackgroundTask(task: TaskState): boolean {
  const isLiveBackgroundTask =
    (task.status === 'running' || task.status === 'pending') &&
    !('isBackgrounded' in task && task.isBackgrounded === false)
  return (
    isLiveBackgroundTask ||
    hasUnfinishedCodeModeTask(task) ||
    (task.type === 'local_agent' && task.isBackgrounded && task.status !== 'running')
  )
}

function toTaskSnapshotItem(task: TaskState): TaskSnapshotItem {
  const base = {
    id: task.id,
    type: task.type,
    status: task.status,
    startTime: task.startTime,
    ...(task.endTime !== undefined ? { endTime: task.endTime } : {}),
    ...(task.totalPausedMs !== undefined ? { totalPausedMs: task.totalPausedMs } : {}),
  }
  switch (task.type) {
    case 'code_mode': {
      const codeModePhase = getCodeModeActivityPhase(task)
      return {
        ...base,
        label: task.delivery === 'failed' ? `${task.description} (result delivery failed)` : task.description,
        codeModePhase,
        ...(codeModePhase === 'waiting_for_tool' && task.waitingForTool ? { waitingForTool: task.waitingForTool.name } : {}),
      }
    }
    case 'local_bash':
      return {
        ...base,
        label: task.kind === 'monitor' ? task.description : task.command,
        ...(task.kind ? { kind: task.kind } : {}),
        isBackgrounded: task.isBackgrounded,
      }
    case 'remote_agent':
      return {
        ...base,
        label: task.title,
        ...(task.isUltraplan !== undefined ? { isUltraplan: task.isUltraplan } : {}),
        ...(task.ultraplanPhase ? { ultraplanPhase: task.ultraplanPhase } : {}),
      }
    case 'local_agent':
      return {
        ...base,
        label: task.description,
        isBackgrounded: task.isBackgrounded,
        ...(task.handoffStatus ? { handoffStatus: task.handoffStatus } : {}),
        ...(task.resumedAt !== undefined ? { resumedAt: task.resumedAt } : {}),
        ...(task.agentName ? { agentName: task.agentName } : {}),
        agentType: task.agentType,
      }
    case 'in_process_teammate':
      return {
        ...base,
        label: `@${task.identity.agentName}`,
        agentName: task.identity.agentName,
        awaitingPlanApproval: task.awaitingPlanApproval,
        shutdownRequested: task.shutdownRequested,
        isIdle: task.isIdle,
      }
    case 'dream':
      return {
        ...base,
        label: task.description,
      }
    // local_workflow/monitor_mcp are ant-gated features (WORKFLOW_SCRIPTS/
    // MONITOR_TOOL) not compiled into any current `scripts/build.ts` feature
    // list, so their state modules never load here (src/tasks.ts:9-14) — which
    // also stops the switch above from typechecking as exhaustive. Fall back to
    // the shared TaskStateBase description (display = degrade gracefully)
    // rather than importing fields this build can't resolve.
    default:
      return {
        ...base,
        label: task.description,
      }
  }
}
