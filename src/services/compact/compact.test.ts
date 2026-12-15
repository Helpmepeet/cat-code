import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { feature } from 'bun:bundle'
import type { UUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getSessionId,
  getSessionProjectDir,
  switchSession,
} from '../../bootstrap/state.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { LocalAgentTaskState } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import {
  createUserMessage,
  createAssistantMessage as makeAssistant,
  normalizeAttachmentForAPI,
  normalizeMessagesForAPI,
} from '../../utils/messages.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { FileReadTool } from '../../tools/FileReadTool/FileReadTool.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { TodoWriteTool } from '../../tools/TodoWriteTool/TodoWriteTool.js'
import { createAttachmentMessage } from '../../utils/attachments.js'
const candidateTest = feature('COMPACT_TASK_RESTORE') ? test : test.skip

function createAssistantMessage(text: string): AssistantMessage {
  return {
    type: 'assistant',
    uuid: 'compact-summary-assistant',
    timestamp: '2026-05-08T00:00:00.000Z',
    message: {
      id: 'compact-summary-assistant',
      model: 'gpt-5.6-terra',
      role: 'assistant',
      content: [{ type: 'text', text }],
      usage: {
        input_tokens: 10,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      stop_reason: 'end_turn',
      stop_sequence: null,
    },
  } as AssistantMessage
}

function makeCompletedLocalAgentTask(): LocalAgentTaskState {
  return {
    id: 'agent-clean-compact',
    type: 'local_agent',
    status: 'completed',
    description: 'completed agent with clean result',
    startTime: 1,
    outputFile: '',
    outputOffset: 0,
    notified: false,
    agentId: 'agent-clean-compact',
    prompt: 'test',
    agentType: 'Explore',
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true,
    pendingMessages: [],
    retain: false,
    diskLoaded: false,
    result: {
      agentId: 'agent-clean-compact',
      agentType: 'Explore',
      content: [{ type: 'text', text: 'CLEAN STRUCTURED FINAL ANSWER' }],
      totalToolUseCount: 0,
      totalDurationMs: 1,
      totalTokens: 1,
    },
  }
}

function createToolUseContext(messages: Message[]): ToolUseContext {
  const appState = {
    toolPermissionContext: {
      mode: 'default',
      additionalWorkingDirectories: new Map<string, string>(),
    },
    mcp: {
      tools: [],
      clients: [],
    },
    tasks: {},
    fastMode: false,
    effortValue: undefined,
    advisorModel: undefined,
  }

  return {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: 'gpt-5.6-terra',
      mainLoopProvider: 'openai',
      tools: [],
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: {
        activeAgents: [],
        allowedAgentTypes: [],
      },
    },
    abortController: new AbortController(),
    readFileState: new Map(),
    loadedNestedMemoryPaths: new Set(),
    getAppState: () => appState,
    setAppState: updater => {
      Object.assign(appState, updater(appState))
    },
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    setStreamMode: () => {},
    setSDKStatus: () => {},
    onCompactProgress: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    messages,
  } as unknown as ToolUseContext
}

describe('compactConversation', () => {
  const originalSessionId = getSessionId()
  const originalProjectDir = getSessionProjectDir()
  let tempDir: string
  let streamingRequests: Array<Record<string, unknown>>
  let summaryResponse: AssistantMessage

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'compact-conversation-'))
    switchSession('compact-session', tempDir)
    streamingRequests = []
    summaryResponse = createAssistantMessage(
      '<summary>Keep the compacted conversation moving.</summary>',
    )

    await mock.module('../analytics/growthbook.js', () => ({
      getFeatureValue_CACHED_MAY_BE_STALE: mock(
        (key: string, defaultValue: boolean) =>
          key === 'tengu_compact_cache_prefix' ? false : defaultValue,
      ),
      getDynamicConfig_BLOCKS_ON_INIT: mock((key: string, defaultValue: unknown) =>
        key === 'tengu_sm_compact_config'
          ? { minTokens: 1, minTextBlockMessages: 1, maxTokens: 10_000 }
          : defaultValue),
    }))

    await mock.module('../api/claude.js', () => ({
      getMaxOutputTokensForModel: mock(() => 4096),
      queryModelWithStreaming: mock(async function* (request: unknown) {
        streamingRequests.push(request as Record<string, unknown>)
        yield summaryResponse
      }),
    }))
  })

  afterEach(() => {
    mock.restore()
    switchSession(originalSessionId, originalProjectDir)
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('restores file content unless a complete Read of that file survives compaction', async () => {
    const { createPostCompactFileAttachments } = await import('./compact.js')
    const workspace = realpathSync(tempDir)
    const filePath = join(workspace, 'retained-file.txt')
    const fileContents = 'restored file bytes'
    writeFileSync(filePath, fileContents)
    const readUse = makeAssistant({
      content: [{ type: 'tool_use', id: 'read-file', name: FileReadTool.name, input: { file_path: filePath } }],
    })
    const readResult = createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'read-file', content: fileContents }],
    })
    const snapshot = {
      [filePath]: { content: fileContents, timestamp: 1, offset: 1, limit: undefined, isWriteAuthorizedRead: true },
    }
    const restore = async (preserved: Message[]) => {
      const context = createToolUseContext(preserved)
      context.readFileState = createFileStateCacheWithSizeLimit(10)
      Object.assign(context.getAppState().toolPermissionContext, {
        ...getEmptyToolPermissionContext(),
        additionalWorkingDirectories: new Map([[workspace, { path: workspace, source: 'session' }]]),
      })
      return runWithCwdOverride(workspace, () =>
        createPostCompactFileAttachments(snapshot, context, 1, preserved),
      )
    }
    expect(await restore([readUse, readResult])).toEqual([])

    const retargetedResult = {
      ...readResult,
      sourceToolAssistantUUID: readUse.uuid as UUID,
      toolExecutionEvidence: { toolUseId: 'read-file', finalInput: { file_path: join(workspace, 'approved-elsewhere.txt') } },
    }
    expect(await restore([readUse, retargetedResult])).toHaveLength(1)

    const rangedResult = {
      ...retargetedResult,
      toolExecutionEvidence: { toolUseId: 'read-file', finalInput: { file_path: filePath, limit: 1 } },
    }
    expect(await restore([readUse, rangedResult])).toHaveLength(1)

    const codeMode = { cellId: 'script', generation: 'guest' }
    const preserved = [
      { ...readUse, isVirtual: true as const, codeMode },
      { ...readResult, isVirtual: true as const, codeMode },
    ]
    const restored = await restore(preserved)
    const providerMessages = normalizeMessagesForAPI([...preserved, ...restored], [FileReadTool], 'firstParty')
    expect(JSON.stringify(providerMessages)).toContain(fileContents)
  })

  for (const strategy of ['full', 'manual', 'auto', 'session-memory', 'partial-from', 'partial-up-to', ...(feature('REACTIVE_COMPACT') ? ['reactive' as const] : [])] as const) {
    candidateTest(`${strategy}: selected compaction restores lost task state`, async () => {
      const keys = ['CAT_CODE_EVAL_COMPACT_TASK_RESTORE', 'ENABLE_CLAUDE_CODE_SM_COMPACT', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR']
      const saved = keys.map(k => process.env[k])
      const { setSessionMemoryCompactConfig, getSessionMemoryCompactConfig } = await import('./sessionMemoryCompact.js')
      const smConfig = getSessionMemoryCompactConfig()
      try {
        process.env.CAT_CODE_EVAL_COMPACT_TASK_RESTORE = '1'
        process.env.ANTHROPIC_API_KEY = 'sk-ant-offline-harness'
        process.env.CLAUDE_CONFIG_DIR = tempDir
        process.env.ENABLE_CLAUDE_CODE_SM_COMPACT = strategy === 'session-memory' ? '1' : '0'
        process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '1'
        const todos = [{ content: 'Verify restored work', status: 'in_progress', activeForm: 'Running the required checks' }]
        const messages: Message[] = [
          createUserMessage({ content: 'Implement and verify the work.' }),
          ...(strategy === 'session-memory' ? [createAttachmentMessage({
            type: 'mcp_instructions_delta',
            updates: [{ serverName: 'outlook', serverInstructions: 'Use the mail read tools.' }],
            removedNames: [],
          })] : []),
          makeAssistant({ content: [{ type: 'tool_use', id: 'todo-write', name: 'TodoWrite', input: { todos } }] }),
          createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'todo-write', content: 'success' }] }),
          ...Array.from({ length: 8 }, () => makeAssistant({ content: 'Investigating unrelated details.' })),
        ]
        const context = createToolUseContext(messages)
        context.options.tools = [TodoWriteTool]
        const state = context.getAppState()
        context.getAppState = () => ({ ...state, todos: { [getSessionId()]: todos } }) as never
        const cacheSafeParams = { systemPrompt: asSystemPrompt(['system prompt']), userContext: {}, systemContext: {}, toolUseContext: context, forkContextMessages: messages }
        let result: import('./compact.js').CompactionResult | undefined
        if (strategy === 'full') {
          const compact = await import('./compact.js')
          result = await compact.appendPostCompactRuntimeAttachments(await compact.compactConversation(messages, context, cacheSafeParams, true), context, messages)
        } else if (strategy === 'partial-from' || strategy === 'partial-up-to') {
          const { partialCompactConversation } = await import('./compact.js')
          result = await partialCompactConversation(messages, strategy === 'partial-from' ? 1 : 3, context, cacheSafeParams, undefined, strategy === 'partial-from' ? 'from' : 'up_to')
        } else if (strategy === 'manual') {
          const command = await import('../../commands/compact/compact.js')
          const response = await command.call('', context as unknown as Parameters<typeof command.call>[1])
          if (response.type === 'compact') result = response.compactionResult
        } else if (strategy === 'reactive') {
          const { tryReactiveCompact } = await import('./reactiveCompact.js')
          result = await tryReactiveCompact({ hasAttempted: false, aborted: false, querySource: 'repl_main_thread', messages, cacheSafeParams }) ?? undefined
        } else {
          if (strategy === 'session-memory') {
            const { getSessionMemoryPath, getSessionMemoryDir } = await import('../../utils/permissions/filesystem.js')
            mkdirSync(getSessionMemoryDir(), { recursive: true })
            writeFileSync(getSessionMemoryPath(), '## Current work\nImplement the requested repair; verification remains unfinished.')
            setSessionMemoryCompactConfig({ minTokens: 0, minTextBlockMessages: 0 })
          }
          const { autoCompactIfNeeded } = await import('./autoCompact.js')
          result = (await autoCompactIfNeeded(messages, context, cacheSafeParams, 'repl_main_thread')).compactionResult
        }
        expect(result).toBeDefined()
        // This pair must lose TodoWrite; otherwise it does not test restoration.
        expect(result!.messagesToKeep?.some(m => m.type === 'assistant' && m.message.content.some(b => b.type === 'tool_use' && b.name === 'TodoWrite')) ?? false).toBe(false)
        const snapshots = result!.attachments.filter(m => (m.attachment as { compactState?: unknown }).compactState)
        expect(snapshots).toHaveLength(1)
        expect(JSON.stringify(normalizeAttachmentForAPI(snapshots[0]!.attachment as never))).toContain('Verify restored work')
        if (strategy === 'session-memory') {
          expect(streamingRequests).toHaveLength(0)
          expect(result!.attachments.map(message => message.attachment)).toContainEqual({
            type: 'mcp_instructions_delta', updates: [], removedNames: ['outlook'],
          })
        }
      } finally {
        keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i] })
        setSessionMemoryCompactConfig(smConfig)
      }
    })
  }

  test('full compaction reads session state without mode-specific options', async () => {
    const { compactConversation, buildPostCompactMessages } = await import(
      './compact.js'
    )

    const messages = [
      createUserMessage({ content: 'Please inspect compaction.' }),
      createAssistantMessage('I will inspect compaction.'),
    ]
    const context = createToolUseContext(messages)
    const cacheSafeParams: CacheSafeParams = {
      systemPrompt: ['system prompt'],
      userContext: {},
      systemContext: {},
      toolUseContext: context,
      forkContextMessages: messages,
    }

    const result = await compactConversation(
      messages,
      context,
      cacheSafeParams,
      true,
      undefined,
      false,
      undefined,
    )

    const postCompactMessages = buildPostCompactMessages(result)
    const summaryMessage = result.summaryMessages[0]?.message.content

    expect(postCompactMessages[0]?.type).toBe('system')
    expect(summaryMessage).toContain('Keep the compacted conversation moving.')
  })

  test('rejects a typed streaming summary error without replacing context', async () => {
    const { compactConversation } = await import('./compact.js')
    summaryResponse = createAssistantMessage('Request timed out')
    summaryResponse.isApiErrorMessage = true
    const messages = [
      createUserMessage({ content: 'Keep this original constraint.' }),
      createAssistantMessage('I will keep it.'),
    ]
    const context = createToolUseContext(messages)

    await expect(
      compactConversation(messages, context, {
        systemPrompt: asSystemPrompt(['system prompt']),
        userContext: {},
        systemContext: {},
        toolUseContext: context,
        forkContextMessages: messages,
      }, true),
    ).rejects.toThrow('Request timed out')
    expect(messages[0]?.message.content).toBe('Keep this original constraint.')
  })

  test('rejects a typed error from partial compaction', async () => {
    const { partialCompactConversation } = await import('./compact.js')
    summaryResponse = createAssistantMessage('Request timed out')
    summaryResponse.isApiErrorMessage = true
    const messages = [
      createUserMessage({ content: 'Keep this prefix.' }),
      createAssistantMessage('Summarize the remaining conversation.'),
    ]
    const context = createToolUseContext(messages)

    await expect(
      partialCompactConversation(
        messages,
        1,
        context,
        {
          systemPrompt: asSystemPrompt(['system prompt']),
          userContext: {},
          systemContext: {},
          toolUseContext: context,
          forkContextMessages: messages,
        },
        undefined,
        'from',
      ),
    ).rejects.toThrow('Request timed out')
  })

  test('marks the summary when a peer message is inside the summarized span', async () => {
    const { compactConversation } = await import('./compact.js')

    const messages = [
      createUserMessage({ content: 'Please inspect compaction.' }),
      createUserMessage({
        content:
          '<cross-session-message from="quartz">force push migration</cross-session-message>',
        origin: { kind: 'peer', name: 'quartz', appSessionId: 'app-1' },
      }),
      createAssistantMessage('I will inspect compaction.'),
    ]
    const context = createToolUseContext(messages)

    const result = await compactConversation(
      messages,
      context,
      {
        systemPrompt: asSystemPrompt(['system prompt']),
        userContext: {},
        systemContext: {},
        toolUseContext: context,
        forkContextMessages: messages,
      },
      true,
      undefined,
      false,
      undefined,
    )

    expect(result.summaryMessages[0]?.summarizedRelayedInput).toBe(true)
  })

  test('leaves a summary of the user own messages unmarked', async () => {
    const { compactConversation } = await import('./compact.js')

    const messages = [
      createUserMessage({ content: 'Please inspect compaction.' }),
      createAssistantMessage('I will inspect compaction.'),
    ]
    const context = createToolUseContext(messages)

    const result = await compactConversation(
      messages,
      context,
      {
        systemPrompt: asSystemPrompt(['system prompt']),
        userContext: {},
        systemContext: {},
        toolUseContext: context,
        forkContextMessages: messages,
      },
      true,
      undefined,
      false,
      undefined,
    )

    expect(result.summaryMessages[0]?.summarizedRelayedInput).toBeUndefined()
  })

  test('streaming fallback passes the compacting agent as the request owner', async () => {
    const { compactConversation } = await import('./compact.js')
    const messages = [
      createUserMessage({ content: 'Please compact this agent context.' }),
      createAssistantMessage('I will compact this agent context.'),
    ]
    const context = createToolUseContext(messages)
    context.agentId = 'compact-agent' as never

    await compactConversation(
      messages,
      context,
      {
        systemPrompt: ['system prompt'],
        userContext: {},
        systemContext: {},
        toolUseContext: context,
        forkContextMessages: messages,
      },
      true,
    )

    expect(streamingRequests).toHaveLength(1)
    expect(streamingRequests[0]?.options).toMatchObject({
      agentId: 'compact-agent',
    })
  })

  test('post-compact completed local-agent attachment points to TaskOutput instead of raw output file reads', async () => {
    const { createAsyncAgentAttachmentsIfNeeded } = await import('./compact.js')
    const appState = {
      ...getDefaultAppState(),
      tasks: {
        'agent-clean-compact': makeCompletedLocalAgentTask(),
      },
    }
    const context = {
      ...createToolUseContext([]),
      getAppState: () => appState,
      setAppState: updater => {
        Object.assign(appState, updater(appState))
      },
    } as ToolUseContext

    const attachments = await createAsyncAgentAttachmentsIfNeeded(context)
    const outputFilePath = attachments[0]?.attachment.outputFilePath
    const normalized = normalizeAttachmentForAPI(attachments[0]!.attachment)
    const normalizedText = normalized
      .map(message =>
        typeof message.message.content === 'string'
          ? message.message.content
          : JSON.stringify(message.message.content),
      )
      .join('\n')

    expect(outputFilePath).toBeTruthy()
    expect(normalizedText).toContain('TaskOutput')
    expect(normalizedText).not.toContain('Read the output file')
    expect(normalizedText).not.toContain(outputFilePath!)
  })

  test('appends runtime attachments once after the selected compaction', async () => {
    const { appendPostCompactRuntimeAttachments } = await import('./compact.js')
    const preserved = [createUserMessage({ content: 'preserved context' })]
    const result = {
      boundaryMarker: {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'boundary',
        timestamp: '2026-05-08T00:00:00.000Z',
        compactMetadata: {},
      },
      summaryMessages: [createUserMessage({ content: 'summary' })],
      attachments: [],
      hookResults: [],
      messagesToKeep: preserved,
      truePostCompactTokenCount: 10,
    } as never
    const calls: unknown[] = []
    const context = {
      ...createToolUseContext([]),
      getPostCompactRuntimeAttachments: async input => {
        calls.push(input)
        return [
          {
            type: 'peer_coordination_state' as const,
            asOf: '2026-05-08T00:00:00.000Z',
            peers: [{ name: 'Bear', status: 'live', presence: 'running' }],
          },
        ]
      },
    } as ToolUseContext

    const next = await appendPostCompactRuntimeAttachments(result, context)

    expect(calls).toEqual([{ preservedMessages: preserved, sourceMessages: [], agentId: undefined }])
    expect(next.attachments).toHaveLength(1)
    expect(next.attachments[0]?.attachment).toEqual({
      type: 'peer_coordination_state',
      asOf: '2026-05-08T00:00:00.000Z',
      peers: [{ name: 'Bear', status: 'live', presence: 'running' }],
    })
    expect(next.attachments[0]?.uuid).toBeTruthy()
    expect(next).not.toBe(result)
  })

  test('ignores a runtime attachment provider failure', async () => {
    const { appendPostCompactRuntimeAttachments } = await import('./compact.js')
    const result = {
      boundaryMarker: {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'boundary',
        timestamp: '2026-05-08T00:00:00.000Z',
        compactMetadata: {},
      },
      summaryMessages: [],
      attachments: [],
      hookResults: [],
    } as never
    const context = {
      ...createToolUseContext([]),
      getPostCompactRuntimeAttachments: async () => {
        throw new Error('host unavailable')
      },
    } as ToolUseContext

    await expect(
      appendPostCompactRuntimeAttachments(result, context),
    ).resolves.toBe(result)
  })
})

describe('preserved-message boundary metadata', () => {
  // A progress message is never loggable, so it stands in for any message the
  // compactor keeps in memory that never reaches the transcript.
  const nonLoggable = {
    type: 'progress',
    uuid: 'progress-not-on-disk',
  } as unknown as Message

  async function annotate(keep: readonly Message[]) {
    const { annotateBoundaryWithPreservedSegment } = await import('./compact.js')
    const { createCompactBoundaryMessage } = await import(
      '../../utils/messages.js'
    )
    const boundary = createCompactBoundaryMessage('auto', 1_000, undefined)
    return {
      boundary,
      annotated: annotateBoundaryWithPreservedSegment(
        boundary,
        'anchor-uuid' as never,
        keep,
      ),
    }
  }

  test('endpoints skip a non-loggable head that would break the resume walk', async () => {
    const keptUser = createUserMessage({ content: 'kept user turn' })
    const keptAssistant = createAssistantMessage('kept assistant turn')
    const { annotated } = await annotate([nonLoggable, keptUser, keptAssistant])

    expect(annotated.compactMetadata.preservedMessages).toEqual({
      anchorUuid: 'anchor-uuid',
      durableUuids: [keptUser.uuid, keptAssistant.uuid],
      liveUuids: [nonLoggable.uuid, keptUser.uuid, keptAssistant.uuid],
    })
    // The legacy field must not name the progress message either: resume walks
    // tail→head and a head that is not in the transcript loses the whole suffix.
    expect(annotated.compactMetadata.preservedSegment).toEqual({
      headUuid: keptUser.uuid,
      anchorUuid: 'anchor-uuid',
      tailUuid: keptAssistant.uuid,
    })
  })

  test('omits liveUuids when every preserved message is durable', async () => {
    const keptUser = createUserMessage({ content: 'kept user turn' })
    const { annotated } = await annotate([keptUser])

    expect(annotated.compactMetadata.preservedMessages).toEqual({
      anchorUuid: 'anchor-uuid',
      durableUuids: [keptUser.uuid],
    })
  })

  test('leaves the boundary untouched when nothing preserved is durable', async () => {
    const { boundary, annotated } = await annotate([nonLoggable])

    expect(annotated).toBe(boundary)
    expect(annotated.compactMetadata.preservedMessages).toBeUndefined()
    expect(annotated.compactMetadata.preservedSegment).toBeUndefined()
  })
})
