import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'

import { randomUUID } from 'crypto'
import { mkdtempSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import stripAnsi from 'strip-ansi'
import * as React from 'react'
import { resetStateForTests, setSessionProvider, switchSession } from '../../bootstrap/state.js'
import { getCwd } from '../../utils/cwd.js'
import { currentCodexRelease } from '../../utils/model/configs.js'
import { readSessionState } from '../../utils/workerState.js'
import { asSessionId } from '../../types/ids.js'
import {
  allocateWorkerName,
  releaseWorkerName,
  tryReserveWorkerName,
  resetWorkerNamesForTests,
} from '../../utils/workerNames.js'
import { render, ThemeProvider } from '../../ink.js'
import { AppStateProvider, getDefaultAppState } from '../../state/AppState.js'
import type { McpRuntimeSnapshot, Tool, ToolUseContext } from '../../Tool.js'
import { getBuiltInAgents } from './builtInAgents.js'
import type { Message } from '../../types/message.js'
import { getAgentLifecycleCompletion } from './agentLifecycleOwnership.js'
import { resetCommandQueue } from '../../utils/messageQueueManager.js'
import {
  getCodexLeaseForOwner,
  resetCodexLeaseManagerForTest,
} from '../../services/api/codexAccountLeaseManager.js'
import {
  resetCodexAccountPoolForTest,
  seedCodexAccountPoolForTest,
  type PoolAccount,
} from '../../services/api/codexAccountPool.js'
import {
  createAssistantMessage,
  createUserMessage,
} from '../../utils/messages.js'
import {
  clearSessionMessagesCache,
  flushSessionStorage,
  readAgentMetadata,
  recordTranscript,
  resetProjectForTesting,
} from '../../utils/sessionStorage.js'
import { releaseActiveTranscriptLease } from '../../utils/transcriptLease.js'
import { renderGroupedAgentToolUse, renderToolResultMessage } from './UI.js'
import type { AgentDefinition } from './loadAgentsDir.js'
import type { ScopedMcpServerConfig } from '../../services/mcp/types.js'

const realQueryModule = await import('../../query.js')
let queryScript: (context?: ToolUseContext, systemPrompt?: string[]) => AsyncGenerator<Message> = async function* () {}
mock.module('../../query.js', () => ({
  ...realQueryModule,
  query: (params: { toolUseContext?: ToolUseContext; systemPrompt?: string[] }) =>
    queryScript(params.toolUseContext, params.systemPrompt),
}))

const realRunAgentModule = await import('./runAgent.js')
const realRunAgent = realRunAgentModule.runAgent
let capturedRunAgentParams:
  | Parameters<typeof realRunAgentModule.runAgent>[0]
  | undefined
let useRealRunAgent = false
mock.module('./runAgent.js', () => ({
  ...realRunAgentModule,
  runAgent: (params: Parameters<typeof realRunAgentModule.runAgent>[0]) => {
    capturedRunAgentParams = params
    if (useRealRunAgent) {
      return realRunAgent(params)
    }
    return (async function* () {
      yield createAssistantMessage({ content: 'fixture complete' })
    })()
  },
}))

const realSleepModule = await import('../../utils/sleep.js')
const realSleep = realSleepModule.sleep
let resolvePendingMcpPoll: (() => void) | undefined
mock.module('../../utils/sleep.js', () => ({
  ...realSleepModule,
  sleep: async (...args: Parameters<typeof realSleep>) => {
    const resolve = resolvePendingMcpPoll
    if (resolve) {
      resolvePendingMcpPoll = undefined
      resolve()
      return
    }
    await realSleep(...args)
  },
}))

const realTeamHelpers = await import('../../utils/swarm/teamHelpers.js')
const realAllocateTeamRecipient = realTeamHelpers.allocateTeamRecipient
let allocateTeamRecipientOverride: typeof realAllocateTeamRecipient | undefined
mock.module('../../utils/swarm/teamHelpers.js', () => ({
  ...realTeamHelpers,
  allocateTeamRecipient: (args: Parameters<typeof realAllocateTeamRecipient>[0]) =>
    (allocateTeamRecipientOverride ?? realAllocateTeamRecipient)(args),
}))

const {
  AgentTool,
  buildAgentSessionStateTracking,
  continueAgentIterator,
  createAgentMessageWaiter,
  deriveSessionStateTrackingObjective,
  finalizeFailedAgentLaunch,
  inputSchema,
  registerWorkerCodexLease,
  reportableAccount,
  resolveSystemSubagentName,
} = await import('./AgentTool.js')

async function renderToPlainText(node: React.ReactNode): Promise<string> {
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & {
    columns: number
  }
  stdout.columns = 120
  let output = ''
  ;(stdout as unknown as PassThrough).on('data', chunk => {
    output += chunk.toString()
  })
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream & {
    isTTY: boolean
    setRawMode: (enabled: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.setRawMode = () => undefined
  stdin.ref = () => undefined
  stdin.unref = () => undefined
  const stderr = new PassThrough() as unknown as NodeJS.WriteStream

  const instance = await render(
    React.createElement(
      ThemeProvider,
      null,
      React.createElement(
        AppStateProvider,
        { initialState: getDefaultAppState() },
        node,
      ),
    ),
    {
      stdout,
      stdin,
      stderr,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )

  await new Promise(resolve => setTimeout(resolve, 30))
  instance.unmount()
  return stripAnsi(output)
}

const baseInput = {
  description: 'do a thing',
  prompt: 'go',
}

function createToolContextForCwd(additionalWorkingDirectories: string[] = []) {
  const appState = getDefaultAppState()
  const permissionContext = {
    ...appState.toolPermissionContext,
    mode: 'acceptEdits',
    additionalWorkingDirectories: new Map(
      additionalWorkingDirectories.map(dir => [
        dir,
        {
          path: dir,
          source: 'session',
        },
      ]),
    ),
  }

  return {
    options: {
      agentDefinitions: {
        allAgents: getBuiltInAgents(),
        activeAgents: getBuiltInAgents(),
      },
      tools: [],
      commands: [],
      mcpClients: [],
      mcpResources: {},
      mainLoopModel: 'gpt-5.6-luna',
      debug: false,
      verbose: false,
      thinkingConfig: { type: 'disabled' as const },
      isNonInteractiveSession: true,
      customSystemPrompt: undefined,
      appendSystemPrompt: undefined,
    },
    abortController: new AbortController(),
    readFileState: new Map(),
    messages: [],
    toolUseId: 'agent-cwd',
    contentReplacementState: {},
    renderedSystemPrompt: undefined,
    getAppState: () => ({
      ...appState,
      toolPermissionContext: permissionContext,
    }),
    setAppState: () => undefined,
  } as never
}

const originalRandom = Math.random
const originalCoordinatorMode = process.env.CLAUDE_CODE_COORDINATOR_MODE
const originalSdkDisableBuiltins =
  process.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS

test.each(['general-purpose', undefined])('an explicit Opus pin from a Codex parent reaches Anthropic with its own prompt and tools (type=%s)', async subagent_type => {
  setSessionProvider('openai')
  const parent = createToolContextForCwd() as ToolUseContext
  parent.options.mainLoopModel = 'gpt-6.2-sol'
  parent.options.mainLoopProvider = 'openai'
  parent.setResponseLength = () => {}
  useRealRunAgent = true
  let child: ToolUseContext | undefined
  let prompt: string[] | undefined
  queryScript = async function* (context, systemPrompt) {
    child = context
    prompt = systemPrompt
    const response = createAssistantMessage({ content: 'review complete' })
    response.message.model = 'claude-opus-5-5'
    yield response
  }

  const result = await AgentTool.call(
    { ...baseInput, subagent_type, model: 'claude-opus-5-5' },
    parent,
    undefined as never,
    undefined as never,
  )

  expect(child?.options.mainLoopModel).toBe('claude-opus-5-5')
  expect(child?.options.mainLoopProvider).toBe('firstParty')
  expect(child?.options.tools.map(tool => tool.name)).toContain('Edit')
  expect(child?.options.tools.map(tool => tool.name)).not.toContain('Apply_patch')
  expect(prompt?.join('\n')).toContain('exact model ID is claude-opus-5-5')
  expect(parent.options.mainLoopProvider).toBe('openai')
  if (result.data.status !== 'completed') throw new Error('Opus review did not complete')
  expect(result.data.model).toBe('claude-opus-5-5')
  const receipt = AgentTool.mapToolResultToToolResultBlockParam({ ...result.data, status: 'completed' }, 'receipt')
  expect(JSON.stringify(receipt.content)).toContain('claude-opus-5-5')
})

afterEach(() => {
  Math.random = originalRandom
  capturedRunAgentParams = undefined
  useRealRunAgent = false
  queryScript = async function* () {}
  resolvePendingMcpPoll = undefined
  allocateTeamRecipientOverride = undefined
  resetWorkerNamesForTests()
  if (originalCoordinatorMode === undefined) {
    delete process.env.CLAUDE_CODE_COORDINATOR_MODE
  } else {
    process.env.CLAUDE_CODE_COORDINATOR_MODE = originalCoordinatorMode
  }
  if (originalSdkDisableBuiltins === undefined) {
    delete process.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS
  } else {
    process.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS =
      originalSdkDisableBuiltins
  }
  resetStateForTests()
})

describe('AgentTool effort input', () => {
  test('accepts Terra 6.1 and no longer offers retired Terra as a new override', () => {
    expect(inputSchema().safeParse({
      ...baseInput, model: 'gpt-6.1-terra',
    }).success).toBe(true)
    expect(inputSchema().safeParse({
      ...baseInput, model: 'gpt-5.6-terra',
    }).success).toBe(false)
  })

  test('accepts current Astra but not retired Astra as a new model override', () => {
    const astra = currentCodexRelease('astra').id
    const parsed = inputSchema().safeParse({
      ...baseInput,
      model: astra,
    })
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.model).toBe(astra)
    expect(inputSchema().safeParse({ ...baseInput, model: 'gpt-6.2-astra' }).success).toBe(false)
  })

  test('accepts a named effort level from the calling agent', () => {
    const parsed = inputSchema().safeParse({ ...baseInput, effort: 'max' })
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.effort).toBe('max')
  })

  test('leaves effort unset when the caller omits it', () => {
    const parsed = inputSchema().safeParse(baseInput)
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.effort).toBeUndefined()
  })

  // Numeric effort values are model-specific token budgets (effort.ts), not
  // something a calling agent has any basis to pick.
  test('rejects values that are not named effort levels', () => {
    expect(inputSchema().safeParse({ ...baseInput, effort: 8000 }).success).toBe(
      false,
    )
    expect(
      inputSchema().safeParse({ ...baseInput, effort: 'turbo' }).success,
    ).toBe(false)
  })
})

describe('AgentTool cwd input', () => {
  test('schema accepts cwd', () => {
    const parsed = inputSchema().safeParse({
      ...baseInput,
      cwd: '/tmp',
    })

    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.cwd).toBe('/tmp')
  })

  test('rejects relative cwd', async () => {
    capturedRunAgentParams = undefined

    await expect(
      AgentTool.call(
        {
          ...baseInput,
          cwd: 'agent-dir',
        },
        createToolContextForCwd(),
        undefined as never,
        undefined as never,
      ),
    ).rejects.toThrow('Custom cwd must be an absolute path.')
    expect(capturedRunAgentParams).toBeUndefined()
  })

  test('rejects missing cwd directory', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agent-tool-cwd-'))
    const missingDir = join(tempDir, 'missing')

    await expect(
      AgentTool.call(
        {
          ...baseInput,
          cwd: missingDir,
        },
        createToolContextForCwd(),
        undefined as never,
        undefined as never,
      ),
    ).rejects.toThrow(`Cannot use cwd ${missingDir}: directory does not exist.`)
    expect(capturedRunAgentParams).toBeUndefined()
    await rm(tempDir, { recursive: true, force: true })
  })

  test('rejects cwd that is not a directory', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agent-tool-cwd-'))
    const fileCwd = join(tempDir, 'not-dir')
    await writeFile(fileCwd, 'nope')

    await expect(
      AgentTool.call(
        {
          ...baseInput,
          cwd: fileCwd,
        },
        createToolContextForCwd(),
        undefined as never,
        undefined as never,
      ),
    ).rejects.toThrow(`Cannot use cwd ${fileCwd}: not a directory.`)
    expect(capturedRunAgentParams).toBeUndefined()
    await rm(tempDir, { recursive: true, force: true })
  })

  test('rejects cwd outside allowed working directories', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agent-tool-cwd-'))
    const outsideDir = join(tempDir, 'outside')
    await mkdir(outsideDir, { recursive: true })

    await expect(
      AgentTool.call(
        {
          ...baseInput,
          cwd: outsideDir,
        },
        createToolContextForCwd(),
        undefined as never,
        undefined as never,
      ),
    ).rejects.toThrow(
      `Cannot use cwd ${outsideDir}: it is outside allowed working directories. ` +
      'Spawning an agent does not switch projects. If the work belongs in another project, open or move the parent session there before spawning an agent.',
    )
    expect(capturedRunAgentParams).toBeUndefined()
    await rm(tempDir, { recursive: true, force: true })
  })

  test('rejects explicit cwd with worktree isolation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agent-tool-cwd-'))
    const cwd = join(tempDir, 'cwd')
    await mkdir(cwd, { recursive: true })

    await expect(
      AgentTool.call(
        {
          ...baseInput,
          cwd,
          isolation: 'worktree',
        },
        createToolContextForCwd([cwd]),
        undefined as never,
        undefined as never,
      ),
    ).rejects.toThrow('Cannot set a custom cwd with worktree isolation.')
    expect(capturedRunAgentParams).toBeUndefined()
    await rm(tempDir, { recursive: true, force: true })
  })

  test('passes explicit cwd and forwards it to agent launch params', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agent-tool-cwd-'))
    const cwd = join(tempDir, 'cwd')
    await mkdir(cwd, { recursive: true })

    await AgentTool.call(
      {
        ...baseInput,
        cwd,
      },
      createToolContextForCwd([cwd]),
      undefined as never,
      undefined as never,
    )

    expect(capturedRunAgentParams?.cwd).toBe(cwd)
    expect(capturedRunAgentParams?.worktreePath).toBeUndefined()
    await rm(tempDir, { recursive: true, force: true })
  })

  test('executes the child under explicit cwd and persists that assignment', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'agent-tool-cwd-cfg-'))
    const projectDir = mkdtempSync(join(tmpdir(), 'agent-tool-cwd-project-'))
    const cwd = join(projectDir, 'assigned')
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    const previousPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
    let observedChildCwd: string | undefined
    await mkdir(cwd, { recursive: true })

    try {
      process.env.CLAUDE_CONFIG_DIR = configDir
      process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
      resetProjectForTesting()
      switchSession(asSessionId(randomUUID()), projectDir)
      clearSessionMessagesCache()
      useRealRunAgent = true
      await recordTranscript([
        createUserMessage({ content: 'parent setup' }),
      ])
      await flushSessionStorage()
      queryScript = async function* () {
        observedChildCwd = getCwd()
        yield createAssistantMessage({ content: 'child completed' })
      }

      await AgentTool.call(
        {
          ...baseInput,
          subagent_type: 'general-purpose',
          cwd,
        },
        createToolContextForCwd([cwd]),
        undefined as never,
        undefined as never,
      )

      await flushSessionStorage()
      expect(observedChildCwd).toBe(cwd)
      const agentId = capturedRunAgentParams?.override?.agentId
      expect(agentId).toBeDefined()
      const metadata = await readAgentMetadata(agentId!)
      expect(metadata?.assignedCwd).toBe(cwd)
      expect(metadata?.worktreePath).toBeUndefined()
    } finally {
      clearSessionMessagesCache()
      await releaseActiveTranscriptLease()
      resetProjectForTesting()
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      if (previousPersistence === undefined) {
        delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
      } else {
        process.env.TEST_ENABLE_SESSION_PERSISTENCE = previousPersistence
      }
      await rm(configDir, { recursive: true, force: true }).catch(() => {})
      await rm(projectDir, { recursive: true, force: true }).catch(() => {})
    }
  })
})

test('required MCP availability rejects an authentication pseudo-tool', async () => {
  const config = {
    type: 'stdio',
    command: 'fixture',
    args: [],
    scope: 'user',
  } as ScopedMcpServerConfig
  const agent = {
    agentType: 'mcp-agent',
    source: 'userSettings',
    whenToUse: 'Use MCP',
    requiredMcpServers: ['linear'],
    getSystemPrompt: () => 'Use MCP',
  } as AgentDefinition
  const authTool = {
    name: 'mcp__linear__authenticate',
    mcpInfo: { serverName: 'linear', toolName: 'authenticate' },
  } as Tool
  const appState = {
    ...getDefaultAppState(),
    mcp: {
      ...getDefaultAppState().mcp,
      clients: [{ name: 'linear', type: 'needs-auth', config }],
      tools: [authTool],
    },
  }
  const mcpRuntimeSnapshot = {
    clients: appState.mcp.clients,
    tools: appState.mcp.tools,
    commands: [],
    resources: {},
  }
  const context = {
    messages: [],
    options: {
      agentDefinitions: {
        allAgents: [agent],
        activeAgents: [agent],
      },
      getMcpRuntimeSnapshot: () => mcpRuntimeSnapshot,
    },
    getAppState: () => appState,
  } as unknown as ToolUseContext

  await expect(
    AgentTool.call(
      {
        prompt: 'Use the integration',
        description: 'Use MCP',
        subagent_type: 'mcp-agent',
      },
      context,
      undefined as never,
      undefined as never,
    ),
  ).rejects.toThrow(
    "Agent 'mcp-agent' requires MCP servers matching: linear. MCP servers with tools: none.",
  )
})

test('waits for a required MCP server then launches the agent with its fresh snapshot', async () => {
  const config = {
    type: 'stdio',
    command: 'fixture',
    args: [],
    scope: 'user',
  } as ScopedMcpServerConfig
  const agent = {
    agentType: 'mcp-agent',
    source: 'userSettings',
    whenToUse: 'Use MCP',
    requiredMcpServers: ['fixture'],
    getSystemPrompt: () => 'Use MCP',
  } as AgentDefinition
  const freshTool = {
    name: 'mcp__fixture__lookup',
    mcpInfo: { serverName: 'fixture', toolName: 'lookup' },
  } as Tool
  const staleTurnStartTool = {
    name: 'mcp__stale__lookup',
    mcpInfo: { serverName: 'stale', toolName: 'lookup' },
  } as Tool
  const freshSnapshot = {
    clients: [
      {
        name: 'fixture',
        type: 'connected',
        config,
        capabilities: {},
        cleanup: async () => {},
        client: { onclose: undefined },
      },
    ],
    tools: [freshTool],
    commands: [{ name: 'mcp__fixture__command' }],
    resources: {
      fixture: [{ server: 'fixture', uri: 'fixture://resource', name: 'resource' }],
    },
  } as unknown as McpRuntimeSnapshot
  const turnStartClients = [{ name: 'stale', type: 'pending', config }]
  const turnStartCommands = [{ name: 'mcp__stale__command' }]
  const turnStartResources = {
    stale: [{ server: 'stale', uri: 'stale://resource', name: 'stale resource' }],
  }
  const initialState = getDefaultAppState()
  let appState = {
    ...initialState,
    mcp: {
      ...initialState.mcp,
      clients: [{ name: 'fixture', type: 'pending', config }],
      tools: [],
    },
  }
  let snapshotReads = 0
  let snapshotReadAfterConnection = false
  resolvePendingMcpPoll = () => {
    appState = {
      ...appState,
      mcp: {
        ...appState.mcp,
        clients: freshSnapshot.clients,
        tools: freshSnapshot.tools,
      },
    }
  }
  const context = {
    toolUseId: 'agent-mcp-handoff',
    messages: [],
    abortController: new AbortController(),
    getAppState: () => appState,
    setAppState: (update: (previous: typeof appState) => typeof appState) => {
      appState = update(appState)
    },
    options: {
      agentDefinitions: {
        allAgents: [agent],
        activeAgents: [agent],
      },
      commands: turnStartCommands,
      debug: false,
      mainLoopModel: 'claude-sonnet-4-5',
      tools: [staleTurnStartTool],
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: turnStartClients,
      mcpResources: turnStartResources,
      isNonInteractiveSession: true,
      getMcpRuntimeSnapshot: () => {
        snapshotReads += 1
        snapshotReadAfterConnection =
          appState.mcp.clients[0]?.type === 'connected'
        if (!snapshotReadAfterConnection) {
          throw new Error('AgentTool read the MCP snapshot before the required server connected')
        }
        return freshSnapshot
      },
    },
  } as unknown as ToolUseContext

  await AgentTool.call(
    {
      prompt: 'Use the fixture integration',
      description: 'Use MCP',
      subagent_type: 'mcp-agent',
    },
    context,
    undefined as never,
    undefined as never,
  )

  const invocation = capturedRunAgentParams
  expect(snapshotReads).toBe(1)
  expect(snapshotReadAfterConnection).toBe(true)
  expect(invocation).toBeDefined()
  expect(invocation?.mcpRuntimeSnapshot).toBe(freshSnapshot)
  expect(invocation?.mcpRuntimeSnapshot?.clients).toBe(freshSnapshot.clients)
  expect(invocation?.mcpRuntimeSnapshot?.tools).toBe(freshSnapshot.tools)
  expect(invocation?.mcpRuntimeSnapshot?.commands).toBe(freshSnapshot.commands)
  expect(invocation?.mcpRuntimeSnapshot?.resources).toBe(freshSnapshot.resources)
  expect(invocation?.mcpRuntimeSnapshot?.clients).not.toBe(turnStartClients)
  expect(invocation?.mcpRuntimeSnapshot?.commands).not.toBe(turnStartCommands)
  expect(invocation?.mcpRuntimeSnapshot?.resources).not.toBe(turnStartResources)
  expect(invocation?.availableTools).toContain(freshTool)
  expect(invocation?.availableTools).not.toContain(staleTurnStartTool)
})

test('a foreground worker subscribes to background transfer once across many messages', async () => {
  const signal = Promise.withResolvers<void>()
  const subscribe = spyOn(signal.promise, 'then')
  try {
    const wait = createAgentMessageWaiter(signal.promise)
    for (let i = 0; i < 100; i++) {
      const step = { done: false as const, value: createUserMessage({ content: String(i) }) }
      expect(await wait(Promise.resolve(step))).toBe(step)
    }
    expect(subscribe).toHaveBeenCalledTimes(1)
    await expect(wait(Promise.reject(new Error('worker failed')))).rejects.toThrow('worker failed')
    signal.resolve()
    expect(await wait(Promise.resolve({ done: true, value: undefined }))).toBe('background')
  } finally {
    subscribe.mockRestore()
  }
})

test.each(['foreground', 'background', 'retained', 'transferred'])(
  'shell progress reaches live observers without republishing unchanged counters (%s)',
  async mode => {
    const parent = createToolContextForCwd() as ToolUseContext
    let state = parent.getAppState()
    parent.getAppState = () => state
    parent.setAppState = update => { state = update(state) }
    parent.setResponseLength = () => {}
    const ticks = [1, 2, 3].map(i => ({
      type: 'progress' as const, uuid: randomUUID(), toolUseID: `progress-${i}`,
      data: { type: 'bash_progress', fullOutput: `tail ${i}` },
    }))
    const forwarded: unknown[] = []
    const snapshots: unknown[] = []
    useRealRunAgent = true
    queryScript = async function* (child) {
      const id = child!.agentId!
      const task = state.tasks[id]
      if (mode === 'retained' && task?.type === 'local_agent') {
        state = { ...state, tasks: { ...state.tasks, [id]: { ...task, retain: true } } }
      }
      yield createAssistantMessage({ content: [{
        type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'echo hi' },
        caller: { type: 'direct' },
      }] })
      if (mode === 'transferred') parent.abortController.abort('interrupt')
      for (const tick of ticks) {
        yield tick
        const current = state.tasks[id]
        if (current?.type === 'local_agent') snapshots.push(current.progress)
      }
      yield createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'shell', content: 'hi' }] })
      yield createAssistantMessage({ content: 'done' })
    }
    try {
      const { data } = await AgentTool.call(
        { ...baseInput, subagent_type: 'general-purpose', run_in_background: mode === 'background' || mode === 'retained' },
        parent, undefined as never, createAssistantMessage({ content: 'launch' }),
        progress => { if (progress.data.type === 'bash_progress') forwarded.push(progress.data) },
      )
      if (mode === 'foreground') {
        expect(forwarded).toEqual(ticks.map(tick => tick.data))
        expect(data).toMatchObject({ status: 'completed', totalToolUseCount: 1, content: [{ text: 'done' }] })
        return
      }
      if (data.status !== 'async_launched') throw new Error('Expected a background worker')
      await getAgentLifecycleCompletion(data.agentId)
      const finished = state.tasks[data.agentId]
      expect(finished).toMatchObject({ status: 'completed', result: { totalToolUseCount: 1, content: [{ text: 'done' }] } })
      expect(snapshots).toHaveLength(ticks.length)
      expect(snapshots[0]).toMatchObject({ toolUseCount: 1 })
      expect(new Set(snapshots).size).toBe(1)
      if (finished?.type !== 'local_agent') throw new Error('Expected a local worker')
      expect(finished.messages?.filter(message => message.type === 'progress') ?? [])
        .toEqual(mode === 'retained' ? ticks : [])
    } finally {
      resetCommandQueue()
    }
  },
)

test('background transfer continues the same live iterator from its in-flight next result', async () => {
  const first = { type: 'progress', toolUseID: 'one' } as unknown as Message
  const second = { type: 'progress', toolUseID: 'two' } as unknown as Message
  let nextCalls = 0
  const iterator: AsyncIterator<Message, void> = {
    async next() {
      nextCalls += 1
      return nextCalls === 1
        ? { done: false, value: second }
        : { done: true, value: undefined }
    },
  }
  const received: Message[] = []

  await continueAgentIterator(
    iterator,
    Promise.resolve({ done: false, value: first }),
    message => received.push(message),
  )

  expect(received).toEqual([first, second])
  expect(nextCalls).toBe(2)
})

describe('AgentTool UI', () => {
  test('single async launch result introduces the resolved friendly agent name', async () => {
    const node = renderToolResultMessage(
      {
        status: 'async_launched',
        agentId: 'agent-a',
        agentName: 'Ada',
        agentType: 'general-purpose',
        description: 'review backend integration',
        prompt: 'review backend integration',
        outputFile: '/tmp/agent-a',
        canCheckProgress: true,
      },
      [],
      {
        tools: [],
        verbose: false,
        theme: 'dark' as never,
      },
    )

    expect(await renderToPlainText(node)).toContain('Backgrounded agent @Ada')
  })

  test('async launch result frames TaskOutput as optional manual retrieval', () => {
    const block = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'async_launched',
        agentId: 'agent-a',
        agentName: 'Ada',
        agentType: 'Explore',
        description: 'inspect sessions page',
        prompt: 'inspect sessions page',
        outputFile: '/tmp/agent-a.output',
        canCheckProgress: true,
      },
      'tool-a',
    )

    const text = Array.isArray(block.content)
      ? block.content
          .map(part => (part.type === 'text' ? part.text : ''))
          .join('\n')
      : block.content

    expect(text).toContain(
      'TaskOutput is available for explicit status checks or manual retrieval',
    )
    expect(text).not.toContain('intentional waits')
    expect(text).toContain('not the default background-agent result handoff')
    expect(text).not.toContain('block: true')
    expect(text).not.toContain('call TaskOutput')
    expect(text).toContain('automatic completion notification')
    expect(text).toContain('end your response')
    expect(text).toContain('yield the turn')
    expect(text).toContain('output_file: /tmp/agent-a.output')
    expect(text).toContain('debug transcript path only')
    expect(text).toContain('do not read it for progress or results')
    expect(text).toContain('raw transcript forensics')
    expect(text).not.toContain('Read on the output file')
    expect(text).not.toContain('raw stdout')
  })

  test('grouped async launch rows introduce resolved friendly agent names', async () => {
    const node = renderGroupedAgentToolUse(
      [
        {
          param: {
            type: 'tool_use',
            id: 'tool-a',
            name: 'Agent',
            input: {
              description: 'review backend integration',
              prompt: 'review backend integration',
              subagent_type: 'general-purpose',
              run_in_background: true,
            },
          },
          isResolved: true,
          isError: false,
          isInProgress: false,
          progressMessages: [],
          result: {
            param: {
              type: 'tool_result',
              tool_use_id: 'tool-a',
              content: [{ type: 'text', text: '' }],
            },
            output: {
              status: 'async_launched',
              agentId: 'agent-a',
              agentName: 'Ada',
              agentType: 'general-purpose',
              description: 'review backend integration',
              prompt: 'review backend integration',
              outputFile: '/tmp/agent-a',
              canCheckProgress: true,
            },
          },
        },
        {
          param: {
            type: 'tool_use',
            id: 'tool-b',
            name: 'Agent',
            input: {
              description: 'review UI integration',
              prompt: 'review UI integration',
              subagent_type: 'general-purpose',
              run_in_background: true,
            },
          },
          isResolved: true,
          isError: false,
          isInProgress: false,
          progressMessages: [],
          result: {
            param: {
              type: 'tool_result',
              tool_use_id: 'tool-b',
              content: [{ type: 'text', text: '' }],
            },
            output: {
              status: 'async_launched',
              agentId: 'agent-b',
              agentName: 'Katherine',
              agentType: 'general-purpose',
              description: 'review UI integration',
              prompt: 'review UI integration',
              outputFile: '/tmp/agent-b',
              canCheckProgress: true,
            },
          },
        },
      ],
      { shouldAnimate: false, tools: [] },
    )

    const text = await renderToPlainText(node)
    expect(text).toContain('2 background agents launched')
    expect(text).toContain('@Ada: review backend integration')
    expect(text).toContain('@Katherine: review UI integration')
  })
})

describe('getBuiltInAgents in normal mode', () => {
  test('does not register or launch the retired implementor', async () => {
    delete process.env.CLAUDE_CODE_COORDINATOR_MODE
    delete process.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS

    const agentTypes = getBuiltInAgents().map(agent => agent.agentType)

    expect(agentTypes).not.toContain('implementor')
    expect(agentTypes).toContain('verification')
    await expect(AgentTool.call(
      { ...baseInput, subagent_type: 'implementor' },
      createToolContextForCwd(),
      undefined as never,
      undefined as never,
    )).rejects.toThrow("Agent type 'implementor' not found")
  })

})

describe('resolveSystemSubagentName', () => {
  test.each([undefined, 'ada'])('rechecks the live registry after pending reads (explicit=%s)', async explicitName => {
    Math.random = () => 0
    const sessionId = randomUUID()
    const appState = { agentNameRegistry: new Map<string, string>() } as never
    let currentState = appState
    const first = await resolveSystemSubagentName({ appState, sessionId })
    const pending = resolveSystemSubagentName({
      explicitName,
      appState,
      getAppState: () => currentState,
      sessionId,
    })
    // Registration replaces app state before releasing the setup reservation.
    currentState = {
      agentNameRegistry: new Map([[first.agentName, 'registered-worker']]),
    } as never
    releaseWorkerName(first.processReservationName)

    if (explicitName) {
      await expect(pending).rejects.toThrow('Subagent name "ada" is already in use')
    } else {
      const second = await pending
      expect(second.agentName).toBe('Katherine')
      releaseWorkerName(second.processReservationName)
    }

    // Removing a registered worker must still permit reuse.
    currentState = { agentNameRegistry: new Map() } as never
    const reused = await resolveSystemSubagentName({
      appState,
      getAppState: () => currentState,
      sessionId,
    })
    expect(reused.agentName).toBe('Ada')
    releaseWorkerName(reused.processReservationName)
  })

  test.each([undefined, 'Ada'])('holds its process reservation while team allocation is pending (explicit=%s)', async explicitName => {
    Math.random = () => 0
    let allocationStarted!: () => void
    const started = new Promise<void>(resolve => { allocationStarted = resolve })
    let finishAllocation!: () => void
    const pending = new Promise<void>(resolve => { finishAllocation = resolve })
    allocateTeamRecipientOverride = async args => {
      allocationStarted()
      await pending
      return { name: args.requestedName, allocationId: 'owned-allocation' } as never
    }
    const sessionId = randomUUID()
    const appState = { agentNameRegistry: new Map() } as never
    const allocation = resolveSystemSubagentName({
      explicitName,
      appState,
      sessionId,
      teamName: 'test-team',
    })
    await started
    const competing = await resolveSystemSubagentName({
      explicitName: 'ada',
      appState,
      sessionId,
    }).then(() => null, (error: Error) => error.message)
    finishAllocation()
    const allocated = await allocation

    expect(competing).toBe('Subagent name "ada" is already in use')
    expect(allocated).toEqual({
      agentName: 'Ada',
      processReservationName: 'Ada',
      teamAllocation: { teamName: 'test-team', allocationId: 'owned-allocation' },
    })
    releaseWorkerName(allocated.processReservationName)
    expect(tryReserveWorkerName('Ada')).toBe(true)
  })

  test.each([undefined, 'Ada'])('releases only its own reservation when team allocation fails (explicit=%s)', async explicitName => {
    Math.random = () => 0
    expect(tryReserveWorkerName('Katherine')).toBe(true)
    allocateTeamRecipientOverride = async () => {
      throw new Error('team store unavailable')
    }

    await expect(
      resolveSystemSubagentName({
        explicitName,
        appState: { agentNameRegistry: new Map() } as never,
        sessionId: randomUUID(),
        teamName: 'test-team',
      }),
    ).rejects.toThrow('team store unavailable')

    expect(tryReserveWorkerName('Ada')).toBe(true)
    expect(tryReserveWorkerName('katherine')).toBe(false)
  })

  test('retries a team collision and releases the rejected process reservation', async () => {
    Math.random = () => 0
    const requestedNames: string[] = []
    allocateTeamRecipientOverride = async args => {
      requestedNames.push(args.requestedName)
      if (requestedNames.length === 1) {
        throw new realTeamHelpers.RecipientConflictError('ada')
      }
      return { name: args.requestedName, allocationId: 'second-allocation' } as never
    }

    const allocated = await resolveSystemSubagentName({
      appState: { agentNameRegistry: new Map() } as never,
      sessionId: randomUUID(),
      teamName: 'test-team',
    })

    expect(requestedNames).toEqual(['Ada', 'Katherine'])
    expect(allocated).toEqual({
      agentName: 'Katherine',
      processReservationName: 'Katherine',
      teamAllocation: { teamName: 'test-team', allocationId: 'second-allocation' },
    })
    expect(tryReserveWorkerName('Ada')).toBe(true)
    expect(tryReserveWorkerName('katherine')).toBe(false)
  })

  test('allocates a friendly name for unnamed ordinary subagents', async () => {
    Math.random = () => 0

    await expect(
      resolveSystemSubagentName({
        appState: {
          agentNameRegistry: new Map(),
        } as never,
        sessionId: randomUUID(),
      }),
    ).resolves.toEqual({
      agentName: 'Ada',
      processReservationName: 'Ada',
    })
  })

  test('respects explicit subagent names', async () => {
    Math.random = () => 0

    await expect(
      resolveSystemSubagentName({
        explicitName: 'custom-worker',
        appState: {
          agentNameRegistry: new Map(),
        } as never,
        sessionId: randomUUID(),
      }),
    ).resolves.toEqual({
      agentName: 'custom-worker',
      processReservationName: 'custom-worker',
    })
  })

  test('trims explicit subagent names before reserving them', async () => {
    await expect(
      resolveSystemSubagentName({
        explicitName: '  custom-worker  ',
        appState: {
          agentNameRegistry: new Map(),
        } as never,
        sessionId: randomUUID(),
      }),
    ).resolves.toEqual({
      agentName: 'custom-worker',
      processReservationName: 'custom-worker',
    })
  })

  test('rejects explicit names already used by running subagents', async () => {
    await expect(
      resolveSystemSubagentName({
        explicitName: 'worker-one',
        appState: {
          agentNameRegistry: new Map([['worker-one', 'agent-existing']]),
        } as never,
        sessionId: randomUUID(),
      }),
    ).rejects.toThrow('Subagent name "worker-one" is already in use')
  })

  test('rejects explicit names that would render as invalid displayed aliases', async () => {
    await expect(
      resolveSystemSubagentName({
        explicitName: '@worker-one',
        appState: {
          agentNameRegistry: new Map(),
        } as never,
        sessionId: randomUUID(),
      }),
    ).rejects.toThrow('Subagent name must not include @')
  })

  test('rejects explicit names that conflict with SendMessage address syntax', async () => {
    const baseInput = {
      appState: {
        agentNameRegistry: new Map(),
      } as never,
      sessionId: randomUUID(),
    }

    await expect(
      resolveSystemSubagentName({
        ...baseInput,
        explicitName: 'bridge:worker-one',
      }),
    ).rejects.toThrow('Subagent name must not include :')

    await expect(
      resolveSystemSubagentName({
        ...baseInput,
        explicitName: '*',
      }),
    ).rejects.toThrow('Subagent name must not be "*"')
  })
})

describe('buildAgentSessionStateTracking', () => {
  test('tracks coordinator worker state without goal-specific fields', () => {
    expect(
      buildAgentSessionStateTracking({
        sessionMode: 'coordinator',
        sessionId: 'session-123',
      }),
    ).toEqual({
      sessionId: 'session-123',
      mode: 'coordinator',
      statePath: expect.any(String),
    })
  })

  test('returns undefined outside coordinator mode', () => {
    expect(
      buildAgentSessionStateTracking({
        sessionMode: 'normal',
        sessionId: 'session-123',
      }),
    ).toBeUndefined()
  })
})

describe('finalizeFailedAgentLaunch', () => {
  test('records failed launch state and returns structured error output', async () => {
    const spawnCalls: Array<Record<string, unknown>> = []
    const terminalCalls: Array<Record<string, unknown>> = []
    const sessionId = randomUUID()
    const statePath = join(tmpdir(), `${sessionId}.worker-state.json`)
    Math.random = () => 0

    const result = await finalizeFailedAgentLaunch(
      {
        prompt: 'Investigate the report flow',
        description: 'Map workspace for report flow',
        agentId: 'agent-123',
        agentType: 'Explore',
        model: 'gpt-5.6-terra',
        error: new ReferenceError('store is not defined'),
        durationMs: 42,
        spawnedAt: '2026-05-02T10:00:00.000Z',
        worktreePath: null,
        sessionStateTracking: {
          sessionId,
          mode: 'coordinator',
          statePath,
        },
      },
      {
        recordSpawn: async call => {
          spawnCalls.push(call as unknown as Record<string, unknown>)
        },
        recordTerminal: async call => {
          terminalCalls.push(call as unknown as Record<string, unknown>)
        },
      },
    )

    expect(spawnCalls).toEqual([
      {
        sessionId,
        mode: 'coordinator',
        statePath,
        handle: 'Ada',
        agentId: 'agent-123',
        role: 'Explore',
        description: 'Map workspace for report flow',
        worktreePath: null,
        spawnedAt: '2026-05-02T10:00:00.000Z',
      },
    ])
    expect(terminalCalls).toEqual([
      {
        sessionId,
        agentId: 'agent-123',
        status: 'failed',
        createStateIfMissing: {
          sessionId,
          mode: 'coordinator',
          statePath,
        },
      },
    ])
    expect(result).toEqual({
      data: {
        status: 'completed_with_error',
        prompt: 'Investigate the report flow',
        agentId: 'agent-123',
        agentType: 'Explore',
        model: 'gpt-5.6-terra',
        content: [
          {
            type: 'text',
            text:
              'Worker launch failed before initialization for Explore (Map workspace for report flow).\n' +
              'Error: store is not defined',
          },
        ],
        error: 'store is not defined',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          server_tool_use: null,
          service_tier: null,
          cache_creation: null,
        },
        totalToolUseCount: 0,
        totalDurationMs: 42,
        totalTokens: 0,
      },
    })
  })

  test('provides usage so completed_with_error launch failures serialize safely', async () => {
    const result = await finalizeFailedAgentLaunch({
      prompt: 'Investigate the report flow',
      description: 'Map workspace for report flow',
      agentId: 'agent-123',
      agentType: 'Explore',
      error: new ReferenceError('store is not defined'),
      durationMs: 42,
    })

    expect(() =>
      AgentTool.mapToolResultToToolResultBlockParam(
        result.data,
        'toolu_123',
        'assistant-msg-123',
      ),
    ).not.toThrow()
  })

  test('serializes completed_with_error results when usage is missing', () => {
    expect(() =>
      AgentTool.mapToolResultToToolResultBlockParam(
        {
          status: 'completed_with_error',
          prompt: 'Investigate websocket close',
          agentId: 'agent-123',
          agentType: 'Explore',
          content: [{ type: 'text', text: 'partial result before stream error' }],
          error: 'websocket closed by server before response.completed',
          totalToolUseCount: 0,
          totalDurationMs: 42,
          totalTokens: 0,
        },
        'toolu_123',
        'assistant-msg-123',
      ),
    ).not.toThrow()
  })

  test('identifies assigned tasks in out-of-order async launch acknowledgments', () => {
    const launches = [
      { toolUseId: 'toolu_cat', agentId: 'agent-cat', agentName: 'Ava', description: 'Draw a cat' },
      { toolUseId: 'toolu_tree', agentId: 'agent-tree', agentName: 'Ben', description: 'Draw a tree' },
    ]

    const results = launches.toReversed().map(({ toolUseId, ...assignment }) =>
      AgentTool.mapToolResultToToolResultBlockParam(
        {
          status: 'async_launched',
          ...assignment,
          agentType: 'general-purpose',
          prompt: assignment.description,
          outputFile: `/tmp/${assignment.agentId}.out`,
          canCheckProgress: false,
        },
        toolUseId,
      ),
    )

    for (const [index, result] of results.entries()) {
      const assignment = launches[launches.length - 1 - index]!
      const text = Array.isArray(result.content)
        ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
        : result.content
      expect(result.tool_use_id).toBe(assignment.toolUseId)
      expect(text).toContain(
        `${assignment.agentName} started working on: ${assignment.description}`,
      )
      expect(text).toContain(`agentId: ${assignment.agentId}`)
      expect(text).not.toContain(launches[index]!.description)
      expect(text).toStartWith('Async agent launched successfully.')
    }
  })

  test('identifies the task for an unnamed async agent', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'async_launched',
        agentId: 'agent-123',
        agentType: 'general-purpose',
        description: 'Review contracts',
        prompt: 'Review the contracts',
        outputFile: '/tmp/agent-123.out',
        canCheckProgress: false,
      },
      'toolu_123',
    )
    const text = Array.isArray(result.content)
      ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
      : result.content
    expect(text).toContain('agent-123 started working on: Review contracts')
  })

  test('omits post-completion ResumeAgent hint for async one-shot built-ins', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'async_launched',
        agentId: 'agent-123',
        agentType: 'Explore',
        description: 'Explore auth flow',
        prompt: 'Map auth flow',
        outputFile: '/tmp/agent-123.out',
        canCheckProgress: false,
      },
      'toolu_123',
    )

    const text = Array.isArray(result.content)
      ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
      : result.content
    expect(text).not.toContain('ResumeAgent')
    expect(text).not.toContain('After it completes or is stopped')
  })

  test('keeps running and stopped continuation hints for normal async agents', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'async_launched',
        agentId: 'agent-123',
        agentType: 'general-purpose',
        description: 'Implement auth flow',
        prompt: 'Implement auth flow',
        outputFile: '/tmp/agent-123.out',
        canCheckProgress: false,
        continuationCapabilities: {
          canSendMessage: true,
          canResumeAgent: true,
          canSpawnAgent: false,
        },
      },
      'toolu_123',
    )

    const text = Array.isArray(result.content)
      ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
      : result.content
    expect(text).toContain("use SendMessage with to: 'agent-123'")
    expect(text).toContain("use ResumeAgent({ agentId: 'agent-123', prompt })")
  })

  test('omits ResumeAgent hint but keeps SendMessage hint when the invoker cannot resume', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'async_launched',
        agentId: 'agent-123',
        agentType: 'general-purpose',
        description: 'Implement auth flow',
        prompt: 'Implement auth flow',
        outputFile: '/tmp/agent-123.out',
        canCheckProgress: false,
        continuationCapabilities: {
          canSendMessage: true,
          canResumeAgent: false,
          canSpawnAgent: false,
        },
      },
      'toolu_123',
    )

    const text = Array.isArray(result.content)
      ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
      : result.content
    expect(text).toContain("use SendMessage with to: 'agent-123'")
    expect(text).not.toContain('ResumeAgent')
    expect(text).not.toContain('After it completes or is stopped')
  })

  test('emits no continuation literal for historical results missing continuationCapabilities', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'async_launched',
        agentId: 'agent-123',
        agentType: 'general-purpose',
        description: 'Implement auth flow',
        prompt: 'Implement auth flow',
        outputFile: '/tmp/agent-123.out',
        canCheckProgress: false,
      },
      'toolu_123',
    )

    const text = Array.isArray(result.content)
      ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
      : result.content
    expect(text).not.toContain('SendMessage')
    expect(text).not.toContain('ResumeAgent')
  })

  test('uses system-assigned names for normal async continuation hints', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'async_launched',
        agentId: 'agent-123',
        agentName: 'Ada',
        agentType: 'general-purpose',
        description: 'Implement auth flow',
        prompt: 'Implement auth flow',
        outputFile: '/tmp/agent-123.out',
        canCheckProgress: false,
        continuationCapabilities: {
          canSendMessage: true,
          canResumeAgent: true,
          canSpawnAgent: false,
        },
      },
      'toolu_123',
    )

    const text = Array.isArray(result.content)
      ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
      : result.content
    expect(text).toContain("use SendMessage with to: '@Ada'")
    expect(text).toContain("use ResumeAgent({ agentId: '@Ada', prompt })")
    expect(text).toContain('agentName: Ada')
  })

  test('uses system-assigned names for completed continuation hints', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'completed',
        prompt: 'Implement auth flow',
        agentId: 'agent-123',
        agentName: 'Ada',
        agentType: 'general-purpose',
        model: 'gpt-5.6-terra',
        content: [{ type: 'text', text: 'finished' }],
        totalToolUseCount: 0,
        totalDurationMs: 42,
        totalTokens: 10,
        continuationCapabilities: {
          canSendMessage: true,
          canResumeAgent: true,
          canSpawnAgent: false,
        },
      },
      'toolu_123',
    )

    const text = Array.isArray(result.content)
      ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
      : result.content
    expect(text).toContain("agentName: Ada")
    expect(text).toContain("use ResumeAgent({ agentId: '@Ada', prompt })")
  })

  test('omits ResumeAgent hint for completed results when canResumeAgent is false', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'completed',
        prompt: 'Implement auth flow',
        agentId: 'agent-123',
        agentName: 'Ada',
        agentType: 'general-purpose',
        model: 'gpt-5.5',
        content: [{ type: 'text', text: 'finished' }],
        totalToolUseCount: 0,
        totalDurationMs: 42,
        totalTokens: 10,
        continuationCapabilities: {
          canSendMessage: true,
          canResumeAgent: false,
          canSpawnAgent: false,
        },
      },
      'toolu_123',
    )

    const text = Array.isArray(result.content)
      ? result.content.map(block => ('text' in block ? block.text : '')).join('\n')
      : result.content
    expect(text).toContain('agentName: Ada')
    expect(text).not.toContain('ResumeAgent')
  })

  test('records failed worker state when tracking is available before later launch steps fail', async () => {
    const spawnCalls: Array<Record<string, unknown>> = []
    const terminalCalls: Array<Record<string, unknown>> = []

    await finalizeFailedAgentLaunch(
      {
        prompt: 'Investigate the report flow',
        description: 'Map workspace for report flow',
        agentId: 'agent-123',
        agentType: 'Explore',
        error: new Error('worktree setup failed'),
        durationMs: 42,
        sessionStateTracking: buildAgentSessionStateTracking({
          sessionMode: 'coordinator',
          sessionId: 'session-123',
          threadGoalObjective: 'Deliver the report',
          description: 'Map workspace for report flow',
        }),
      },
      {
        recordSpawn: async call => {
          spawnCalls.push(call as unknown as Record<string, unknown>)
        },
        recordTerminal: async call => {
          terminalCalls.push(call as unknown as Record<string, unknown>)
        },
      },
    )

    expect(spawnCalls).toHaveLength(1)
    expect(terminalCalls).toHaveLength(1)
  })

  test('persists generic handles for tracked launch failures and excludes recorded handles', async () => {
    const tempProjectDir = mkdtempSync(join(tmpdir(), 'agent-tool-failed-launch-'))
    const sessionId = 'session-123'
    Math.random = () => 0
    resetStateForTests()
    switchSession(sessionId as never, tempProjectDir)

    try {
      await finalizeFailedAgentLaunch({
        prompt: 'Investigate the report flow',
        description: 'Map workspace for report flow',
        agentId: 'agent-123',
        agentType: 'Explore',
        error: new Error('worktree setup failed'),
        durationMs: 42,
        sessionStateTracking: buildAgentSessionStateTracking({
          sessionMode: 'coordinator',
          sessionId,
          threadGoalObjective: 'Deliver the report',
          description: 'Map workspace for report flow',
        }),
      })

      const state = await readSessionState(sessionId)
      const failedWorker = state?.knownWorkers['agent-123']

      expect(failedWorker?.handle).toBe('Ada')
      expect(failedWorker?.handle).not.toBe('agent-123')
      expect(allocateWorkerName([failedWorker!.handle!])).toBe('Katherine')
    } finally {
      await rm(tempProjectDir, { recursive: true, force: true })
    }
  })
})


describe('reportableAccount', () => {
  const account = { accountId: 'acct-1', accountAlias: 'scout' }

  test('withholds the account from a worker that is not on the Codex path', () => {
    // Second gate on the same routing function that registerWorkerCodexLease
    // uses: registration decides whether to TAKE an account, this decides
    // whether the run SPENT one, and only the second is what the transcript
    // claims.
    expect(reportableAccount(account, 'claude-sonnet-5', 'firstParty')).toBeUndefined()
  })

  test('reports it for a gpt model whatever the session provider is', () => {
    // The model string decides the request's provider, so the gate has to read
    // it and not the session default.
    expect(reportableAccount(account, 'gpt-5.6-luna', 'firstParty')).toEqual(account)
  })

  test('reports nothing when no lease was held, even on the Codex path', () => {
    expect(reportableAccount(undefined, 'gpt-5.6-luna', 'openai')).toBeUndefined()
  })
})

function buildLeasePoolAccount(accountId: string, status: PoolAccount['status'] = 'healthy'): PoolAccount {
  return {
    accountId,
    accessToken: `token-${accountId}`,
    refreshToken: `refresh-${accountId}`,
    expiresAt: Date.now() + 5 * 60_000,
    source: 'config',
    status,
    lastUsedAt: 0,
    credentialGeneration: 0,
    credentialGenerationState: 'legacy_unbound',
    usageFetchedAt: Date.now(),
  }
}

describe('registerWorkerCodexLease', () => {
  beforeEach(() => {
    resetCodexLeaseManagerForTest()
    resetCodexAccountPoolForTest()
  })

  afterEach(() => {
    resetCodexLeaseManagerForTest()
    resetCodexAccountPoolForTest()
  })

  test('does not throw when no Codex account is configured', () => {
    // An Anthropic-only machine has an empty pool, and selectAccountForLease
    // throws there. Both spawn sites sit outside the launch try/catch, so an
    // unguarded registration failed every Agent tool call on such a machine.
    // This is the Anthropic worker on that machine; the gpt case below is the
    // one that reaches the pool gate.
    resetCodexAccountPoolForTest()

    expect(() =>
      registerWorkerCodexLease({
        ownerId: 'agent_anthropic_only',
        ownerLabel: 'explore the repo',
        model: 'claude-sonnet-5',
        baseProvider: 'firstParty',
      }),
    ).not.toThrow()
    expect(getCodexLeaseForOwner('agent_anthropic_only')).toBeUndefined()
  })

  test('withholds a lease from an Anthropic worker even with a healthy pool', () => {
    seedCodexAccountPoolForTest({
      accounts: [buildLeasePoolAccount('acct-1')],
      activeAccountId: 'acct-1',
    })

    registerWorkerCodexLease({
      ownerId: 'agent_anthropic',
      ownerLabel: 'explore the repo',
      model: 'claude-sonnet-5',
      baseProvider: 'firstParty',
    })

    expect(getCodexLeaseForOwner('agent_anthropic')).toBeUndefined()
  })

  test('still leases for a non-gpt model inside a Codex session', () => {
    // Only `gpt-` prefixes decide routing on their own; every other model id
    // falls back to the session provider, and that request really does enter
    // the Codex adapter. Gating on the model name alone would strand it.
    seedCodexAccountPoolForTest({
      accounts: [buildLeasePoolAccount('acct-1')],
      activeAccountId: 'acct-1',
    })

    registerWorkerCodexLease({
      ownerId: 'agent_codex_session',
      ownerLabel: 'explore the repo',
      model: 'claude-sonnet-5',
      baseProvider: 'openai',
    })

    expect(getCodexLeaseForOwner('agent_codex_session')?.accountId).toBe('acct-1')
  })

  test('leases for a gpt worker whatever the session provider is', () => {
    seedCodexAccountPoolForTest({
      accounts: [buildLeasePoolAccount('acct-1')],
      activeAccountId: 'acct-1',
    })

    registerWorkerCodexLease({
      ownerId: 'agent_codex',
      ownerLabel: 'explore the repo',
      model: 'gpt-5.6-luna',
      baseProvider: 'firstParty',
    })

    const lease = getCodexLeaseForOwner('agent_codex')
    expect(lease?.accountId).toBe('acct-1')
    expect(lease?.ownerLabel).toBe('explore the repo')
    expect(lease?.ownerType).toBe('subagent')
  })

  test('leaves a Codex worker leaseless rather than throwing on an empty pool', () => {
    // The provider gate cannot carry this case: the worker really is on the
    // Codex path, so only the pool gate and the catch stand between an
    // uninitialised pool and a failed spawn.
    resetCodexAccountPoolForTest()

    expect(() =>
      registerWorkerCodexLease({
        ownerId: 'agent_codex_no_pool',
        ownerLabel: 'explore the repo',
        model: 'gpt-5.6-luna',
        baseProvider: 'openai',
      }),
    ).not.toThrow()
    expect(getCodexLeaseForOwner('agent_codex_no_pool')).toBeUndefined()
  })

  test('swallows a lease-selection failure instead of failing the spawn', () => {
    seedCodexAccountPoolForTest({
      accounts: [buildLeasePoolAccount('acct-1', 'capped')],
    })

    expect(() =>
      registerWorkerCodexLease({
        ownerId: 'agent_capped',
        ownerLabel: 'explore the repo',
        model: 'gpt-5.6-luna',
        baseProvider: 'openai',
      }),
    ).not.toThrow()
    expect(getCodexLeaseForOwner('agent_capped')).toBeUndefined()
  })
})
