import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { getDefaultAppState, type AppState } from './state/AppStateStore.js'
import { createFileStateCacheWithSizeLimit } from './utils/fileStateCache.js'
import { createUserMessage } from './utils/messages.js'
import type {
  AssistantMessage,
  Message,
  SystemCompactBoundaryMessage,
} from './types/message.js'

const calls: string[] = []

// Every mock spreads the real module: bun installs mock.module during the
// import phase of every file in the invocation and never restores it, so a
// replacement that drops exports breaks unrelated importers. Spreading is not
// enough on its own, because a stub that is always live also rewrites behaviour
// other suites assert on. Each stub is therefore gated on this file's own tests
// being in flight; every other file in the same run gets the real function. The
// real implementation must be captured into a local binding BEFORE the mock is
// installed, because mock.module rewrites the live namespace object and reading
// it back off the namespace afterwards yields the stub. The transcript writers
// are injected through QueryEngineConfig rather than mocked at all, because
// stubbing sessionStorage.js this way silently disarmed the durable-barrier
// coverage in the sibling deferred-continuation suites.
let stubsActive = false
let queryMessages: Message[] = []
let failAfterHandoff = false

const actualProcessUserInput = await import(
  './utils/processUserInput/processUserInput.js'
)
const realProcessUserInput = actualProcessUserInput.processUserInput
mock.module('./utils/processUserInput/processUserInput.js', () => ({
  ...actualProcessUserInput,
  processUserInput: async (
    ...args: Parameters<typeof realProcessUserInput>
  ) => {
    if (!stubsActive) return realProcessUserInput(...args)
    const { input, uuid } = args[0] as unknown as {
      input: string
      uuid?: string
    }
    return {
      messages: [createUserMessage({ content: input, uuid })],
      shouldQuery: true,
      allowedTools: [],
      model: undefined,
      resultText: undefined,
    }
  },
}))

const actualQueryContext = await import('./utils/queryContext.js')
const realFetchSystemPromptParts = actualQueryContext.fetchSystemPromptParts
mock.module('./utils/queryContext.js', () => ({
  ...actualQueryContext,
  fetchSystemPromptParts: async (
    ...args: Parameters<typeof realFetchSystemPromptParts>
  ) => {
    if (!stubsActive) return realFetchSystemPromptParts(...args)
    return {
      defaultSystemPrompt: [],
      userContext: {},
      systemContext: {},
    }
  },
}))

const actualQuery = await import('./query.js')
const realQuery = actualQuery.query
mock.module('./query.js', () => ({
  ...actualQuery,
  query: async function* (...args: Parameters<typeof realQuery>) {
    if (!stubsActive) {
      yield* realQuery(...args)
      return
    }
    calls.push('provider')
    yield* queryMessages
    if (failAfterHandoff) {
      const context = args[0].toolUseContext
      const request = { operationId: 'move', toolUseId: 'move-call' }
      context.turnHandoff!.reserve(context, request)
      context.turnHandoff!.accept(context, request)
      throw new Error('Interrupted handoff')
    }
  },
}))

const { QueryEngine } = await import('./QueryEngine.js')
const commands = await import('./commands.js')

let originalApiKey: string | undefined
let restoreSkills: () => void
const macroState = globalThis as typeof globalThis & { MACRO?: { VERSION: string } }
let originalMacro: { VERSION: string } | undefined
beforeEach(() => {
  stubsActive = true
  // This isolated SDK fixture has no commands. Avoid scanning the host's
  // skill directories before the deferred transcript and replay assertions.
  const skills = spyOn(commands, 'getSlashCommandToolSkills').mockResolvedValue([])
  restoreSkills = () => skills.mockRestore()
  originalApiKey = process.env.ANTHROPIC_API_KEY
  // Init reports a credential source before the stubbed provider loop runs.
  process.env.ANTHROPIC_API_KEY = 'test-only-query-engine-no-network'
  originalMacro = macroState.MACRO
  macroState.MACRO = { VERSION: 'test-version' }
})

afterEach(() => {
  restoreSkills()
  stubsActive = false
  calls.length = 0
  queryMessages = []
  failAfterHandoff = false
  if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = originalApiKey
  if (originalMacro === undefined) delete macroState.MACRO
  else macroState.MACRO = originalMacro
})

test('acceptance captures proposal before iteration and persists it before acknowledgement', async () => {
  const proposal = (text: string) => ({
    type: 'assistant', uuid: randomUUID(), message: { model: 'claude', content: [{ type: 'text', text }] },
  }) as AssistantMessage
  const a = proposal('Do A?')
  let state = getDefaultAppState()
  let persisted: Message[] = []
  const engine = new QueryEngine({
    cwd: process.cwd(), tools: [], commands: [], mcpClients: [], agents: [],
    canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
    getAppState: () => state, setAppState: update => { state = update(state) },
    initialMessages: [a], readFileCache: createFileStateCacheWithSizeLimit(20),
    customSystemPrompt: '',
    recordTranscript: async messages => { persisted = [...messages]; return null },
  })
  const submitted = engine.submitMessage('Sure', {
    onInputPersisted: () => {
      const user = persisted.find(message => message.type === 'user')
      expect(user?.type === 'user' && user.priorAssistantContext?.messageUuid).toBe(a.uuid)
    },
  })
  ;(engine.getMessages() as Message[]).push(proposal('Do B?'))
  for await (const _ of submitted) { /* drain the isolated provider stub */ }
  const user = persisted.find(message => message.type === 'user')
  expect(user?.type === 'user' && user.priorAssistantContext?.messageUuid).toBe(a.uuid)
  for await (const _ of engine.submitMessage('Legacy queued input', { priorAssistantContext: null })) { /* drain */ }
  const lastUser = persisted.filter(message => message.type === 'user').at(-1)
  expect(lastUser?.type === 'user' && lastUser.priorAssistantContext).toBeNull()
})

test('a public deferred submit cannot enter the provider before UUID durability succeeds', async () => {
  const attemptUuid = randomUUID()
  let state: AppState = getDefaultAppState()
  const engine = new QueryEngine({
    cwd: process.cwd(),
    tools: [],
    commands: [],
    mcpClients: [],
    agents: [],
    canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
    getAppState: () => state,
    setAppState: update => {
      state = update(state)
    },
    initialMessages: [],
    readFileCache: createFileStateCacheWithSizeLimit(20),
    customSystemPrompt: '',
    deferredAttemptUuid: attemptUuid,
    deferredJobId: randomUUID(),
    recordTranscript: async () => {
      calls.push('record')
      return null
    },
    flushCurrentTranscriptDurably: async () => {
      calls.push('durability-barrier')
      throw new Error('injected durability failure')
    },
  })

  await expect(
    (async () => {
      for await (const _message of engine.submitMessage('continue safely', {
        uuid: attemptUuid,
        isMeta: false,
      })) {
        // The injected durability failure occurs before any yielded provider data.
      }
    })(),
  ).rejects.toThrow('injected durability failure')

  expect(calls).toEqual(['record', 'durability-barrier'])
  expect(calls).not.toContain('provider')
})

test('a task notification origin is persisted before the sidecar acknowledgement', async () => {
  let state: AppState = getDefaultAppState()
  let persisted: Message[] = []
  const inputUuid = randomUUID()
  let durable = false
  let acknowledgementSawPersistedOrigin = false
  const engine = new QueryEngine({
    cwd: process.cwd(),
    tools: [],
    commands: [],
    mcpClients: [],
    agents: [],
    canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
    getAppState: () => state,
    setAppState: update => {
      state = update(state)
    },
    initialMessages: [],
    readFileCache: createFileStateCacheWithSizeLimit(20),
    customSystemPrompt: '',
    recordTranscript: async messages => {
      persisted = messages
      return inputUuid
    },
    flushCurrentTranscriptDurably: async expectedUuid => {
      expect(expectedUuid).toBe(inputUuid)
      expect(persisted.some(message => message.type === 'user' && message.uuid === inputUuid))
        .toBe(true)
      durable = true
    },
  })

  try {
    for await (const _message of engine.submitMessage('worker result', {
      uuid: inputUuid,
      origin: {
        kind: 'task-notification',
        taskId: 'worker-1',
        summary: 'Agent @Ada completed',
        result: 'done',
      },
      onInputPersisted: () => {
        acknowledgementSawPersistedOrigin = durable && persisted.some(
          message =>
            message.type === 'user' &&
            message.origin?.kind === 'task-notification' &&
            message.origin.taskId === 'worker-1',
        )
      },
    })) {
      // The test needs only the pre-provider persistence boundary.
    }
  } catch {
    // This isolated engine fixture deliberately has no provider credentials.
  }

  expect(acknowledgementSawPersistedOrigin).toBe(true)
})

test.each([false, true])('preserved compaction messages remain live without new SDK activity (failed handoff %s)', async failedHandoff => {
  failAfterHandoff = failedHandoff
  let state: AppState = getDefaultAppState()
  const persistedSnapshots: Message[][] = []
  const preservedUser = createUserMessage({
    content: 'already emitted user message',
    uuid: randomUUID(),
  })
  const preservedAssistant: AssistantMessage = {
    type: 'assistant',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      id: randomUUID(),
      model: 'gpt-5.6-terra',
      role: 'assistant',
      content: [{ type: 'text', text: 'already emitted assistant message' }],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      stop_reason: 'end_turn',
      stop_sequence: null,
    },
  }
  const compactSummary = createUserMessage({
    content: 'compact summary',
    isCompactSummary: true,
    isVisibleInTranscriptOnly: true,
  })
  const compactBoundary: SystemCompactBoundaryMessage = {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    compactMetadata: {
      trigger: 'auto',
      preservedSegment: {
        headUuid: preservedUser.uuid,
        anchorUuid: compactSummary.uuid,
        tailUuid: preservedAssistant.uuid,
      },
      preservedMessages: {
        anchorUuid: compactSummary.uuid,
        durableUuids: [preservedUser.uuid, preservedAssistant.uuid],
      },
    },
  }
  const freshAssistant: AssistantMessage = {
    ...preservedAssistant,
    uuid: randomUUID(),
    message: {
      ...preservedAssistant.message,
      id: randomUUID(),
      content: [{ type: 'text', text: 'fresh assistant response' }],
    },
  }
  queryMessages = [
    compactBoundary,
    compactSummary,
    preservedUser,
    preservedAssistant,
    freshAssistant,
  ]

  const engine = new QueryEngine({
    cwd: process.cwd(),
    tools: [],
    commands: [],
    mcpClients: [],
    agents: [],
    canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
    getAppState: () => state,
    setAppState: update => {
      state = update(state)
    },
    initialMessages: [preservedUser, preservedAssistant],
    readFileCache: createFileStateCacheWithSizeLimit(20),
    customSystemPrompt: '',
    recordTranscript: async messages => {
      persistedSnapshots.push([...messages])
      return null
    },
  })

  const previousApiKey = process.env.ANTHROPIC_API_KEY
  const macroState = globalThis as typeof globalThis & {
    MACRO?: { VERSION: string }
  }
  const previousMacro = macroState.MACRO
  process.env.ANTHROPIC_API_KEY = 'test-api-key'
  macroState.MACRO = { VERSION: 'test-version' }
  const sdkMessages = []
  try {
    for await (const message of engine.submitMessage('new prompt')) {
      sdkMessages.push(message)
    }
  } finally {
    if (previousApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY
    } else {
      process.env.ANTHROPIC_API_KEY = previousApiKey
    }
    macroState.MACRO = previousMacro
  }

  expect(sdkMessages.map(message => message.uuid)).not.toContain(
    preservedUser.uuid,
  )
  expect(sdkMessages.map(message => message.uuid)).not.toContain(
    preservedAssistant.uuid,
  )
  expect(sdkMessages.map(message => message.uuid)).toContain(compactBoundary.uuid)
  expect(sdkMessages.map(message => message.uuid)).toContain(compactSummary.uuid)
  expect(sdkMessages.map(message => message.uuid)).toContain(freshAssistant.uuid)
  expect(engine.getMessages().map(message => message.uuid)).toEqual([
    compactBoundary.uuid,
    compactSummary.uuid,
    preservedUser.uuid,
    preservedAssistant.uuid,
    freshAssistant.uuid,
  ])
  const boundarySnapshotIndex = persistedSnapshots.findIndex(messages =>
    messages.some(message => message.uuid === compactBoundary.uuid),
  )
  const postBoundarySnapshots = persistedSnapshots.slice(boundarySnapshotIndex + 1)
  expect(boundarySnapshotIndex).toBeGreaterThanOrEqual(0)
  expect(postBoundarySnapshots.length).toBeGreaterThan(0)
  expect(
    postBoundarySnapshots.every(
      messages =>
        !messages.some(
          message =>
            message.uuid === preservedUser.uuid ||
            message.uuid === preservedAssistant.uuid,
        ),
    ),
  ).toBe(true)
  expect(sdkMessages.at(-1)).toMatchObject({
    type: 'result',
    subtype: failedHandoff ? 'error_during_execution' : 'success',
    num_turns: 2,
  })
})
