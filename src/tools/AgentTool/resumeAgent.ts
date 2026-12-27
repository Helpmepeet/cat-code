import { promises as fsp } from 'fs'
import { isAbsolute } from 'path'
import { isDeepStrictEqual } from 'node:util'
import { getSdkAgentProgressSummariesEnabled, getSessionId } from '../../bootstrap/state.js'
import { getSessionStatePathFromTranscriptPath } from '../../utils/workerState.js'
import { getCurrentSessionMode } from '../../coordinator/coordinatorMode.js'
import { getSystemPrompt } from '../../constants/prompts.js'
import { isCoordinatorMode } from '../../coordinator/coordinatorMode.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { ToolUseContext } from '../../Tool.js'
import { registerActiveSubagent } from '../../utils/cleanupRegistry.js'
import {
  isLocalAgentTask,
  markAgentTaskResumed,
  registerAsyncAgent,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { assembleToolPool } from '../../tools.js'
import { asAgentId } from '../../types/ids.js'
import { runWithAgentContext } from '../../utils/agentContext.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { getCurrentWorktreeSession } from '../../utils/worktree.js'
import { verifyBorrowedWorktree } from '../../utils/borrowedWorktree.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEffortLevel } from '../../utils/effort.js'
import {
  createUserMessage,
  filterOrphanedThinkingOnlyMessages,
  filterUnresolvedToolUses,
  filterWhitespaceOnlyAssistantMessages,
  SYNTHETIC_MODEL,
} from '../../utils/messages.js'
import { resolveAgentModel } from '../../utils/model/agent.js'
import { getQuerySourceForAgent } from '../../utils/promptCategory.js'
import {
  getAgentTranscriptForSession,
  getAgentTranscript,
  getAgentTranscriptPath,
  getTranscriptPath,
  appendSubagentSpawned,
  flushSessionStorage,
  readAgentMetadata,
  readAgentMetadataForSession,
} from '../../utils/sessionStorage.js'
import { buildEffectiveSystemPrompt } from '../../utils/systemPrompt.js'
import type { SystemPrompt } from '../../utils/systemPromptType.js'
import { getTaskOutputPath } from '../../utils/task/diskOutput.js'
import { getParentSessionId } from '../../utils/teammate.js'
import { reconstructForSubagentResume } from '../../utils/toolResultStorage.js'
import { pathInAllowedWorkingPath } from '../../utils/permissions/filesystem.js'
import { getDenyRuleForAgent, getDenyRuleForTool } from '../../utils/permissions/permissions.js'
import { captureContextualWorkerParent } from '../../utils/permissions/contextualAuthority.js'
import { runAsyncAgentLifecycle } from './agentToolUtils.js'
import {
  acquireAgentLifecycleOwnership,
  releaseAgentLifecycleOwnership,
  type AgentLifecycleOwnership,
} from './agentLifecycleOwnership.js'
import { getRetiredBuiltInAgentForResume } from './builtInAgents.js'
import { AGENT_TOOL_NAME } from './constants.js'
import { FORK_AGENT, isForkSubagentEnabled } from './forkSubagent.js'
import { isBuiltInAgent } from './loadAgentsDir.js'
import { contextStatsForAgent, type ContextStats } from './resolveAgentTarget.js'
import { runAgent } from './runAgent.js'

export type ResumeAgentResult = ContextStats & {
  agentId: string
  description: string
  outputFile: string
}

export class TranscriptNotFoundError extends Error {
  constructor(agentId: string) {
    super(`No transcript found for agent ID: ${agentId}`)
    this.name = 'TranscriptNotFoundError'
  }
}

export class AgentResumeInProgressError extends Error {
  constructor(agentId: string) {
    super(`Agent ${agentId} is already running or being resumed`)
    this.name = 'AgentResumeInProgressError'
  }
}

type ResumeAgentBackgroundArgs = {
  agentId: string
  prompt: string
  toolUseContext: ToolUseContext
  canUseTool: CanUseToolFn
  invokingRequestId?: string
  script?: import('../../types/message.js').CodeModeMetadata
  sourceSessionId?: string
}

function checkResumeRole(agentId: string, agentType: string, context: ToolUseContext): void {
  const permission = context.getAppState().toolPermissionContext
  const namedRule = getDenyRuleForAgent(permission, AGENT_TOOL_NAME, agentType)
  const denyRule = namedRule ?? getDenyRuleForTool(permission, { name: AGENT_TOOL_NAME })
  if (denyRule) {
    const rule = namedRule ? `${AGENT_TOOL_NAME}(${agentType})` : AGENT_TOOL_NAME
    throw new Error(`Cannot resume agent ${agentId}: agent type '${agentType}' is denied by permission rule '${rule}' from ${denyRule.source}.`)
  }
  const { allowedAgentTypes } = context.options.agentDefinitions
  if (allowedAgentTypes && !allowedAgentTypes.includes(agentType)) {
    throw new Error(`Cannot resume agent ${agentId}: agent type '${agentType}' is outside the allowed agent types.`)
  }
}

export async function resumeAgentBackground(
  args: ResumeAgentBackgroundArgs,
): Promise<ResumeAgentResult> {
  const lifecycleOwnership = acquireAgentLifecycleOwnership(args.agentId)
  if (!lifecycleOwnership) {
    throw new AgentResumeInProgressError(args.agentId)
  }
  let ownershipTransferred = false
  try {
    return await resumeAgentBackgroundLocked(args, lifecycleOwnership, lifecycle => {
      ownershipTransferred = true
      const release = () => {
        releaseAgentLifecycleOwnership(lifecycleOwnership)
      }
      void lifecycle.then(release, release)
    })
  } finally {
    if (!ownershipTransferred) {
      releaseAgentLifecycleOwnership(lifecycleOwnership)
    }
  }
}

async function resumeAgentBackgroundLocked(
  {
    agentId,
    prompt,
    toolUseContext,
    canUseTool,
    invokingRequestId,
    script,
    sourceSessionId,
  }: ResumeAgentBackgroundArgs,
  lifecycleOwnership: AgentLifecycleOwnership,
  onLifecycleStarted: (lifecycle: Promise<void>) => void,
): Promise<ResumeAgentResult> {
  const startTime = Date.now()
  // Capture parent anchor and launch-time selection synchronously before any
  // resume I/O or async return lets the parent emit later narration.
  const contextualParentBinding = captureContextualWorkerParent(toolUseContext)
  const appState = toolUseContext.getAppState()
  // In-process teammates get a no-op setAppState; setAppStateForTasks
  // reaches the root store so task registration/progress/kill stay visible.
  const rootSetAppState =
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState
  const permissionMode = appState.toolPermissionContext.mode

  const sourceSession = sourceSessionId ?? getSessionId()
  const currentSession = getSessionId()
  // A finished worker can expose its next action before buffered sidechain
  // records reach disk. Resume must read that record from the same session.
  await flushSessionStorage()
  if (getSessionId() !== currentSession) throw new Error('The session changed while preparing to resume the worker.')
  const [transcript, meta] = await Promise.all([
    sourceSession === currentSession
      ? getAgentTranscript(asAgentId(agentId))
      : getAgentTranscriptForSession(sourceSession, asAgentId(agentId)),
    sourceSession === currentSession
      ? readAgentMetadata(asAgentId(agentId))
      : readAgentMetadataForSession(sourceSession, asAgentId(agentId)),
  ])
  if (!transcript) {
    throw new TranscriptNotFoundError(agentId)
  }
  const previousContext = await contextStatsForAgent({
    agentId,
    appState,
    sourceSessionId: sourceSession,
    messages: transcript.messages,
  })
  if (meta?.parentWorktreePath !== undefined &&
      (!meta.assignedCwd || meta.parentWorktreePath !== getCurrentWorktreeSession()?.worktreePath)) {
    throw new Error('Resume the worker from the worktree where it started.')
  }
  if (meta?.parentWorktreeIdentity) {
    if (!isDeepStrictEqual(meta.parentWorktreeIdentity, getCurrentWorktreeSession()?.borrowed)) {
      throw new Error('The worker was started in a different worktree.')
    }
    await verifyBorrowedWorktree(meta.parentWorktreeIdentity)
  }
  const resumedMessages = filterWhitespaceOnlyAssistantMessages(
    filterOrphanedThinkingOnlyMessages(
      filterUnresolvedToolUses(transcript.messages),
    ),
  )
  const resumedReplacementState = reconstructForSubagentResume(
    toolUseContext.contentReplacementState,
    resumedMessages,
    transcript.contentReplacements,
  )
  const resumedCwd = meta?.assignedCwd
    ? await fsp.stat(meta.assignedCwd).then(
        s => {
          if (!s.isDirectory()) {
            throw new Error(
              `Cannot resume agent ${agentId}: recorded cwd ${meta.assignedCwd} is not a directory.`,
            )
          }
          if (!isAbsolute(meta.assignedCwd)) {
            throw new Error(
              `Cannot resume agent ${agentId}: recorded cwd ${meta.assignedCwd} is not an absolute path.`,
            )
          }
          if (!pathInAllowedWorkingPath(meta.assignedCwd, appState.toolPermissionContext)) {
            throw new Error(
              `Cannot resume agent ${agentId}: recorded cwd ${meta.assignedCwd} is outside allowed working directories.`,
            )
          }
          return meta.assignedCwd
        },
        () => {
          throw new Error(
            `Cannot resume agent ${agentId}: recorded cwd ${meta.assignedCwd} no longer exists.`,
          )
        },
      )
    : undefined
  if (meta?.assignedCwd !== undefined && meta.worktreePath !== undefined) {
    throw new Error(
      `Cannot resume agent ${agentId}: recorded metadata includes both assignedCwd and worktreePath.`,
    )
  }
  // Fail closed if the originally recorded worktree path disappeared. Falling
  // back to the parent cwd could run the resumed worker in the wrong tree.
  const resumedWorktreePath = meta?.worktreePath
    ? await fsp.stat(meta.worktreePath).then(
        s => {
          if (!s.isDirectory()) {
            throw new Error(
              `Cannot resume agent ${agentId}: recorded worktree ${meta.worktreePath} is not a directory.`,
            )
          }
          return meta.worktreePath
        },
        () => {
          throw new Error(
            `Cannot resume agent ${agentId}: recorded worktree ${meta.worktreePath} no longer exists.`,
          )
        },
      )
    : undefined
  const agentType = meta?.agentType
  if (typeof agentType !== 'string' || !agentType) {
    throw new Error(`Cannot resume agent ${agentId}: the original agent type was not recorded. Launch a new helper.`)
  }
  checkResumeRole(agentId, agentType, toolUseContext)
  const isResumedFork = agentType === FORK_AGENT.agentType
  const selectedAgent = isResumedFork ? FORK_AGENT : toolUseContext.options.agentDefinitions.activeAgents.find(
    agent => agent.agentType === agentType,
  ) ?? getRetiredBuiltInAgentForResume(agentType)
  if (!selectedAgent) {
    throw new Error(`Cannot resume agent ${agentId}: agent type '${agentType}' is no longer available. Launch a new helper.`)
  }
  const originalToolNames = meta?.originalToolNames
  if (originalToolNames !== undefined &&
      (!Array.isArray(originalToolNames) || originalToolNames.some(name => typeof name !== 'string' || !name))) {
    throw new Error(`Cannot resume agent ${agentId}: the recorded tool list is invalid. Launch a new helper.`)
  }
  if (resumedWorktreePath) {
    // Bump mtime so stale-worktree cleanup doesn't delete a just-resumed worktree (#22355)
    const now = new Date()
    await fsp.utimes(resumedWorktreePath, now, now)
  }

  const uiDescription = meta?.description ?? '(resumed)'

  let forkParentSystemPrompt: SystemPrompt | undefined
  if (isResumedFork) {
    if (toolUseContext.renderedSystemPrompt) {
      forkParentSystemPrompt = toolUseContext.renderedSystemPrompt
    } else {
      const mainThreadAgentDefinition = appState.agent
        ? appState.agentDefinitions.activeAgents.find(
            a => a.agentType === appState.agent,
          )
        : undefined
      const additionalWorkingDirectories = Array.from(
        appState.toolPermissionContext.additionalWorkingDirectories.keys(),
      )
      const defaultSystemPrompt = await getSystemPrompt(
        toolUseContext.options.tools,
        toolUseContext.options.mainLoopModel,
        additionalWorkingDirectories,
        toolUseContext.options.mcpClients,
        toolUseContext.options.mainLoopProvider,
      )
      forkParentSystemPrompt = buildEffectiveSystemPrompt({
        mainThreadAgentDefinition,
        toolUseContext,
        customSystemPrompt: toolUseContext.options.customSystemPrompt,
        defaultSystemPrompt,
        appendSystemPrompt: toolUseContext.options.appendSystemPrompt,
      })
    }
    if (!forkParentSystemPrompt) {
      throw new Error(
        'Cannot resume fork agent: unable to reconstruct parent system prompt',
      )
    }
  }

  // Keep the worker on its own route when the parent uses another provider.
  // Old metadata has no route, so recover the last model that actually answered.
  const previousAssistant = resumedMessages.findLast(message =>
    message.type === 'assistant' && message.message.model && message.message.model !== SYNTHETIC_MODEL,
  )
  const previousModel = previousAssistant?.type === 'assistant' ? previousAssistant.message.model : undefined
  const modelRoute = meta?.model && meta.provider ? { model: meta.model, provider: meta.provider } : resolveAgentModel(
    isResumedFork ? undefined : previousModel ?? selectedAgent.model,
    toolUseContext.options.mainLoopModel,
    undefined,
    permissionMode,
    toolUseContext.options.mainLoopProvider,
  )
  const { model: resolvedAgentModel, provider: resolvedAgentProvider } = modelRoute
  const effortOverride = meta?.effortOverride

  const workerPermissionContext = {
    ...appState.toolPermissionContext,
    mode: selectedAgent.permissionMode ?? 'acceptEdits',
  }
  const mcpRuntimeSnapshot = isResumedFork
    ? undefined
    : toolUseContext.options.getMcpRuntimeSnapshot?.()
  const workerTools = isResumedFork
    ? toolUseContext.options.tools
    : assembleToolPool(
        workerPermissionContext,
        mcpRuntimeSnapshot?.tools ?? appState.mcp.tools,
      )

  const currentSessionMode = getCurrentSessionMode()
  const parentTranscriptPath = getTranscriptPath()
  const parentSessionId = getSessionId()
  const sessionStateTracking =
    currentSessionMode === 'coordinator'
      ? {
          sessionId: parentSessionId,
          mode: currentSessionMode,
          statePath: getSessionStatePathFromTranscriptPath(parentTranscriptPath),
        }
      : undefined

  const runAgentParams: Parameters<typeof runAgent>[0] = {
    agentDefinition: selectedAgent,
    publishDisplaySteps: true,
    promptMessages: [
      ...resumedMessages,
      createUserMessage({ content: prompt }),
    ],
    ...(resumedMessages.length > 0
      ? { seededMessagesForPersistence: resumedMessages }
      : {}),
    resume: { brief: prompt, originalToolNames },
    toolUseContext,
    canUseTool,
    isAsync: true,
    querySource: getQuerySourceForAgent(
      selectedAgent.agentType,
      isBuiltInAgent(selectedAgent),
    ),
    model: undefined,
    modelRoute,
    effort: !isResumedFork && typeof effortOverride === 'string' && isEffortLevel(effortOverride)
      ? effortOverride
      : undefined,
    // Fork resume: reuse the parent's system prompt under the original tool ceiling.
    // Non-fork: undefined → runAgent recomputes under wrapWithCwd so
    // getCwd() sees resumedWorktreePath.
    override: isResumedFork
      ? { systemPrompt: forkParentSystemPrompt }
      : undefined,
    availableTools: workerTools,
    mcpRuntimeSnapshot,
    ...(isResumedFork && {
      mcpRuntimeInputs: {
        tools: toolUseContext.options.tools,
        commands: toolUseContext.options.commands,
        mcpClients: toolUseContext.options.mcpClients,
        mcpResources: toolUseContext.options.mcpResources,
      },
    }),
    // Transcript already contains the parent context slice from the
    // original fork. Re-supplying it would cause duplicate tool_use IDs.
    forkContextMessages: undefined,
    ...(isResumedFork && { useExactTools: true }),
    // Re-persist so metadata survives runAgent's writeAgentMetadata overwrite
    ...(resumedCwd !== undefined ? { cwd: resumedCwd } : {}),
    parentWorktreePath: meta?.parentWorktreePath,
    parentWorktreeIdentity: meta?.parentWorktreeIdentity,
    worktreePath: resumedWorktreePath,
    description: meta?.description,
    agentName: meta?.agentName,
    contentReplacementState: resumedReplacementState,
    sessionStateTracking,
    contextualParentBinding,
  }

  // Fresh-read root state right before committing this resume's side
  // effects. The transcript/metadata/worktree I/O above can take long
  // enough for the same task to have already been registered as running by
  // another path (a concurrent resume that reached here first, or the task
  // simply having started running through some other route). The
  // activeResumeLifecycles set only guards concurrent resumeAgentBackground
  // callers for this exact agentId; this check supplements it rather than
  // replacing it.
  const freshTask = toolUseContext.getAppState().tasks[agentId]
  if (isLocalAgentTask(freshTask) && freshTask.status === 'running') {
    throw new AgentResumeInProgressError(agentId)
  }
  checkResumeRole(agentId, agentType, toolUseContext)

  const spawnedAt = new Date().toISOString()
  const agentTranscriptPath = getAgentTranscriptPath(asAgentId(agentId))
  appendSubagentSpawned(parentTranscriptPath, {
    sessionId: parentSessionId,
    agentId: asAgentId(agentId),
    ...(meta?.agentName ? { agentName: meta.agentName } : {}),
    agentType: selectedAgent.agentType,
    description: uiDescription,
    transcriptPath: agentTranscriptPath,
    toolUseId: toolUseContext.toolUseId,
    ...(script ? { script } : {}),
    spawnedAt,
    isAsync: true,
  })
  registerActiveSubagent(agentId, {
    startedAt: startTime,
    toolUseId: toolUseContext.toolUseId,
    transcriptPath: agentTranscriptPath,
    agentType: selectedAgent.agentType,
    description: uiDescription,
    sessionId: parentSessionId,
  })

  // Restore the friendly name in case this resume is happening after task
  // eviction or session restore, when the live registry may be empty.
  if (meta?.agentName) {
    rootSetAppState(prev => {
      const next = new Map(prev.agentNameRegistry)
      next.set(meta.agentName!, asAgentId(agentId))
      return {
        ...prev,
        agentNameRegistry: next,
      }
    })
  }
  const agentBackgroundTask = registerAsyncAgent({
    agentId,
    description: uiDescription,
    prompt,
    selectedAgent,
    agentName: meta?.agentName,
    setAppState: rootSetAppState,
    toolUseId: toolUseContext.toolUseId,
  })
  markAgentTaskResumed(agentId, rootSetAppState)

  const metadata = {
    prompt,
    resolvedAgentModel,
    resolvedAgentProvider,
    isBuiltInAgent: isBuiltInAgent(selectedAgent),
    startTime,
    agentType: selectedAgent.agentType,
    isAsync: true,
  }

  const asyncAgentContext = {
    agentId,
    parentSessionId: getParentSessionId(),
    agentType: 'subagent' as const,
    subagentName: selectedAgent.agentType,
    isBuiltIn: isBuiltInAgent(selectedAgent),
    invokingRequestId,
    invocationKind: 'resume' as const,
    invocationEmitted: false,
  }

  const resumedWorkingDirectory = resumedCwd ?? resumedWorktreePath
  const wrapWithCwd = <T>(fn: () => T): T =>
    resumedWorkingDirectory
      ? runWithCwdOverride(resumedWorkingDirectory, fn)
      : fn()

  // Capture the detached lifecycle promise (rather than fire-and-forgetting
  // it with `void`) and hand it to the caller's ownership-transfer callback
  // before returning, so activeResumeLifecycles stays held until this
  // background run actually settles.
  const lifecycle = runWithAgentContext(asyncAgentContext, () =>
    wrapWithCwd(() =>
      runAsyncAgentLifecycle({
        taskId: agentBackgroundTask.agentId,
        abortController: agentBackgroundTask.abortController!,
        runId: agentBackgroundTask.runId,
        makeStream: onCacheSafeParams =>
          runAgent({
            ...runAgentParams,
            override: {
              ...runAgentParams.override,
              agentId: asAgentId(agentBackgroundTask.agentId),
              agentRunId: agentBackgroundTask.runId,
              abortController: agentBackgroundTask.abortController!,
            },
            onCacheSafeParams,
          }),
        metadata: {
          ...metadata,
          ...(meta?.agentName ? { agentName: meta.agentName } : {}),
        },
        description: uiDescription,
        toolUseContext,
        rootSetAppState,
        agentIdForCleanup: agentId,
        enableSummarization:
          isCoordinatorMode() ||
          isForkSubagentEnabled() ||
          getSdkAgentProgressSummariesEnabled(),
        getWorktreeResult: async () =>
          resumedWorktreePath ? { worktreePath: resumedWorktreePath } : {},
        parentTranscriptPath,
        parentSessionId,
        sessionStateTracking: runAgentParams.sessionStateTracking,
        lifecycleOwnership,
      }),
    ),
  )
  onLifecycleStarted(lifecycle)

  return {
    agentId,
    description: uiDescription,
    outputFile: getTaskOutputPath(agentId),
    ...previousContext,
  }
}
