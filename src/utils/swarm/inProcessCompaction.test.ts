import { afterEach, expect, mock, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetStateForTests, switchSession } from '../../bootstrap/state.js'
import type { QueryDeps } from '../../query/deps.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createTaskStateBase } from '../../Task.js'
import type { InProcessTeammateTaskState } from '../../tasks/InProcessTeammateTask/types.js'
import type { ToolUseContext } from '../../Tool.js'
import { FileReadTool } from '../../tools/FileReadTool/FileReadTool.js'
import { GrepTool } from '../../tools/GrepTool/GrepTool.js'
import { asSessionId } from '../../types/ids.js'
import { createFileStateCacheWithSizeLimit } from '../fileStateCache.js'
import { createAssistantMessage, getAssistantMessageText, isCompactBoundaryMessage } from '../messages.js'
import {
  flushSessionStorage,
  getAgentTranscriptPath,
  getTranscriptPath,
  resetProjectForTesting,
} from '../sessionStorage.js'
import { createTeammateContext } from '../teammateContext.js'
import { releaseActiveTranscriptLease } from '../transcriptLease.js'

afterEach(() => {
  mock.restore()
  resetStateForTests()
})

const reactiveCompactCompiledIn = feature('REACTIVE_COMPACT') ? true : false

const cases = [
  { name: 'compacts across prompts with its own provider, tools, history and archive', cancelDuringCompaction: false },
  { name: 'keeps its prior history when interrupted before the compact projection is delivered', cancelDuringCompaction: true },
]

test.if(reactiveCompactCompiledIn).each(cases)('teammate $name', async ({ cancelDuringCompaction }) => {
  const abortController = new AbortController()
  const root = await mkdtemp(join(tmpdir(), 'teammate-compact-'))
  const sessionId = asSessionId(randomUUID())
  switchSession(sessionId, root)
  const oldPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
  resetProjectForTesting()
  const identity = {
    agentId: 'reviewer@compaction-test',
    agentName: 'reviewer',
    teamName: 'compaction-test',
    parentSessionId: sessionId,
    planModeRequired: false,
  }
  const workerModel = 'gpt-6.2-sol'
  const leaderModel = 'claude-sonnet-4-6'
  const assignment = 'Review BLUE-42. Do not change files.'
  const correction = 'Cancel the review and report current status.'
  const finalResponse = 'Fixture complete.'
  const summaryText = 'The team lead assigned a review of BLUE-42 only.'
  const leaderPath = join(root, 'leader-private.txt')
  const requests: Parameters<QueryDeps['callModel']>[0][] = []
  const leaderReadVisible: boolean[] = []
  let workerRequests = 0
  let interruptedProjection = false

  const deps = await import('../../query/deps.js')
  const productionDeps = deps.productionDeps
  const callModel: QueryDeps['callModel'] = async function* (request) {
    if (request.signal.aborted) return
    requests.push(request)
    const summary = request.options.querySource === 'compact'
    if (!summary) workerRequests++
    const handoff = workerRequests === 3 ? `${summaryText} Operator: ${correction}` : summaryText
    const answer = createAssistantMessage({
      content: summary ? `<summary>${handoff}</summary>`
        : workerRequests === (cancelDuringCompaction ? 3 : 4) ? finalResponse : `Reply ${workerRequests}.`,
    })
    answer.message.id = randomUUID()
    answer.message.model = workerModel
    answer.message.stop_reason = 'end_turn'
    answer.message.usage!.input_tokens = !summary && (workerRequests === 2 || workerRequests === 3)
      ? 460_000 : 20
    yield answer
  }
  const realClaudeApi = await import('../../services/api/claude.js')
  mock.module('../../services/api/claude.js', () => ({
    ...realClaudeApi,
    queryModelWithStreaming: async function* () {
      throw new Error('Unexpected direct streaming fallback')
    },
  }))
  mock.module('../../query/deps.js', () => ({
    ...deps,
    productionDeps() {
      const real = productionDeps()
      return {
        ...real,
        callModel,
        autocompact: (...args: Parameters<QueryDeps['autocompact']>) => {
          leaderReadVisible.push(args[1].readFileState.has(leaderPath))
          if (interruptedProjection) return Promise.resolve({ wasCompacted: false })
          return real.autocompact(...args)
        },
      }
    },
  }))

  let appState = getDefaultAppState()
  const teammate: InProcessTeammateTaskState = {
    ...createTaskStateBase('teammate', 'in_process_teammate', 'Review fixture'),
    type: 'in_process_teammate',
    identity,
    prompt: assignment,
    status: 'running',
    permissionMode: 'default',
    awaitingPlanApproval: false,
    isIdle: false,
    shutdownRequested: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    pendingUserMessages: ['Report initial progress.', correction, 'Confirm the current status.'],
  }
  appState.tasks = { teammate }
  const leaderReadState = createFileStateCacheWithSizeLimit(1)
  leaderReadState.set(leaderPath, { content: 'Leader-only read', timestamp: 1, offset: 1, limit: undefined })
  const toolUseContext = {
    options: {
      mainLoopModel: leaderModel,
      mainLoopProvider: 'firstParty',
      tools: [FileReadTool, GrepTool],
      commands: [],
      mcpClients: [],
      mcpResources: {},
      agentDefinitions: { activeAgents: [], allowedAgentTypes: [] },
      thinkingConfig: { type: 'disabled' },
      isNonInteractiveSession: true,
    },
    messages: [],
    abortController,
    getAppState: () => appState,
    setAppState: (updater: (previous: typeof appState) => typeof appState) => {
      appState = updater(appState)
      const taskState = appState.tasks.teammate
      const task = taskState?.type === 'in_process_teammate' ? taskState : undefined
      const last = task?.messages?.at(-1)
      if (cancelDuringCompaction && !interruptedProjection && isCompactBoundaryMessage(last)) {
        interruptedProjection = true
        task?.currentWorkAbortController?.abort()
      }
      if (last?.type === 'assistant' && getAssistantMessageText(last) === finalResponse) {
        abortController.abort()
      }
    },
    readFileState: leaderReadState,
  } as unknown as ToolUseContext

  try {
    const { runInProcessTeammate } = await import('./inProcessRunner.js')
    const result = await runInProcessTeammate({
      identity,
      taskId: 'teammate',
      prompt: assignment,
      model: workerModel,
      agentDefinition: {
        agentType: 'reviewer',
        source: 'projectSettings',
        whenToUse: 'Review files.',
        tools: [FileReadTool.name],
        getSystemPrompt: () => 'Review this material.',
      },
      systemPrompt: 'Worker-only instructions.',
      systemPromptMode: 'replace',
      teammateContext: createTeammateContext({ ...identity, abortController }),
      toolUseContext,
      abortController,
    })
    expect(result.success).toBe(true)
    if (cancelDuringCompaction) {
      expect(interruptedProjection).toBe(true)
      expect(requests.map(request => request.options.querySource)).toEqual([
        'agent:custom', 'agent:custom', 'compact', 'agent:custom',
      ])
      const resumed = JSON.stringify(requests.at(-1)!.messages)
      expect(resumed).toContain(assignment)
      expect(resumed).toContain(correction)
      expect(resumed).not.toContain(summaryText)
      expect(result.messages.some(isCompactBoundaryMessage)).toBe(false)
      return
    }
    expect(requests.map(request => request.options.querySource)).toEqual([
      'agent:custom', 'agent:custom', 'compact', 'agent:custom', 'compact', 'agent:custom',
    ])
    for (const request of requests) {
      expect(request.options).toMatchObject({ model: workerModel, provider: 'openai' })
      expect(request.systemPrompt.join('\n')).toContain('Worker-only instructions.')
      expect(request.tools.map(tool => tool.name)).toEqual([FileReadTool.name])
    }
    const firstSummary = requests[2]!
    const firstResumed = requests[3]!
    const summarizerInput = JSON.stringify(firstSummary.messages)
    expect(summarizerInput).toContain(assignment)
    expect(summarizerInput).not.toContain(correction)
    expect(JSON.stringify(firstResumed.messages).split(correction)).toHaveLength(2)
    expect(JSON.stringify(requests[4]!.messages).split(correction)).toHaveLength(2)
    expect(JSON.stringify(requests.at(-1)!.messages).split(correction)).toHaveLength(2)
    expect(leaderReadVisible).not.toContain(true)
    expect(leaderReadState.get(leaderPath)?.content).toBe('Leader-only read')

    const boundary = result.messages.find(isCompactBoundaryMessage)
    expect(result.messages.filter(isCompactBoundaryMessage)).toHaveLength(1)
    expect(boundary?.compactMetadata.rapidRefill).toEqual({
      scopeId: identity.agentId,
      consecutiveRefills: 1,
    })
    const summary = result.messages.find(message => message.type === 'user' && message.isCompactSummary)
    expect(summary).toMatchObject({ summarizedRelayedInput: true })
    expect(result.messages.some(message =>
      message.type === 'user' && message.message.content === 'Confirm the current status.')).toBe(true)

    const archivePath = getAgentTranscriptPath(firstResumed.options.agentId!)
    expect(JSON.stringify(firstResumed.messages)).toContain(archivePath)
    expect(JSON.stringify(firstResumed.messages)).not.toContain(getTranscriptPath())
    await flushSessionStorage()
    const archivedMessages = await readFile(archivePath, 'utf8')
    expect(archivedMessages).toContain(assignment)
    expect(archivedMessages).toContain(correction)
  } finally {
    abortController.abort()
    await flushSessionStorage()
    await releaseActiveTranscriptLease()
    resetProjectForTesting()
    if (oldPersistence === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
    else process.env.TEST_ENABLE_SESSION_PERSISTENCE = oldPersistence
    await rm(root, { recursive: true, force: true })
  }
}, 10_000)
