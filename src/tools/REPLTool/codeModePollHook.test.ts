import { afterAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'

const fixture = mkdtempSync(join(tmpdir(), 'code-mode-poll-hook-'))
const previousEnv = { ...process.env }
process.env.CLAUDE_CONFIG_DIR = fixture
process.env.DISABLE_TELEMETRY = '1'
process.env.NO_PROXY = '127.0.0.1'
const state = await import('../../bootstrap/state.js')
const interactive = state.getIsInteractive()
state.setIsInteractive(false)
await import('../../tools.js')
const { CodeModeHost } = await import('./codeModeHost.js')
const { getDefaultAppState } = await import('../../state/AppStateStore.js')
const { addSessionHook } = await import('../../utils/hooks/sessionHooks.js')
const { CodeModeTask, projectCodeModeTaskOutput, readArchivedCodeModeOutput } = await import('../../tasks/CodeModeTask.js')
const { allowCodeModePollOutput, executeUserPromptSubmitHooks } = await import('../../utils/hooks.js')
const { resetCommandQueue } = await import('../../utils/messageQueueManager.js')
const { createFileStateCacheWithSizeLimit } = await import('../../utils/fileStateCache.js')

afterAll(() => {
  resetCommandQueue()
  state.setIsInteractive(interactive)
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key]
  Object.assign(process.env, previousEnv)
  rmSync(fixture, { recursive: true, force: true })
})

test('background poll gate runs once across publication fallback and filters live and archived TaskOutput', async () => {
  let app = getDefaultAppState()
  const setAppState: ToolUseContext['setAppState'] = update => { app = update(app) }
  const inputLog = join(fixture, 'poll-input.jsonl')
  addSessionHook(setAppState, state.getSessionId(), 'UserPromptSubmit', '', {
    type: 'command', async: true,
    command: `IFS= read -r input; printf '%s\\n' "$input" >> '${inputLog}'; printf '%s' '{"decision":"block","reason":"private-poll-text"}'`,
  })
  // A prompt hook would require model inference. It must not run on poll events.
  addSessionHook(setAppState, state.getSessionId(), 'UserPromptSubmit', '', {
    type: 'prompt', prompt: 'This hook is not eligible for poll events.',
  })
  const host = new CodeModeHost()
  const accepted: Message[] = []
  let liveProjection = ''
  let fallback: Promise<void> | undefined
  let taskId: string | undefined
  const context = {
    options: { tools: [] }, messages: [], getAppState: () => app, setAppState,
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    interruptedToolRun: {
      isAttachedToSession: () => true,
      publish: async () => {
        const task = app.tasks[taskId!]
        if (task?.type === 'code_mode') liveProjection = JSON.stringify(projectCodeModeTaskOutput(task))
        throw new Error('Simulated failure before receipt acceptance')
      },
      retainAdditional: (iterator: AsyncIterator<{ message: Message }>, first: Promise<IteratorResult<{ message: Message }>>) => {
        fallback = (async () => {
          for (let next = await first; !next.done; next = await iterator.next()) accepted.push(next.value.message)
        })()
      },
    },
  } as unknown as ToolUseContext
  const canUse = async () => { throw new Error('No tools expected') }
  try {
    const code = 'output("private-" + "poll-text")'
    const foreground = await host.run({ code, description: 'Foreground' }, randomUUID(), context, canUse, () => true)
    expect(foreground.result.output).toContain('private-poll-text')
    const running = host.runBackground({ code, description: 'Background' }, randomUUID(), context, canUse, () => true, randomUUID())
    taskId = running.taskId!
    expect(running.status).toBe('running')
    await host.whenBackgroundDelivered()
    await fallback
    const inputs = readFileSync(inputLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({ hook_event_name: 'UserPromptSubmit', source: 'poll_event', prompt: 'private-poll-text' })
    expect(accepted).toHaveLength(1)
    expect(JSON.stringify(accepted)).toContain('Selected output was withheld')
    expect(JSON.stringify(accepted)).not.toContain('private-poll-text')
    expect(JSON.stringify(host.takePendingModelMessages([]))).not.toContain('private-poll-text')
    expect(liveProjection).toContain('Selected output was withheld')
    expect(liveProjection).not.toContain('private-poll-text')
    const task = app.tasks[taskId]
    expect(task?.type).toBe('code_mode')
    if (task?.type !== 'code_mode') throw new Error('Missing task')
    expect(task.status).toBe('completed')
    const archived = await readArchivedCodeModeOutput(task)
    expect(archived).toContain('Selected output was withheld')
    expect(archived).not.toContain('private-poll-text')
  } finally {
    await host.close()
  }
})

test('ordinary prompt submission does not add a poll source', async () => {
  let app = getDefaultAppState()
  addSessionHook(update => { app = update(app) }, state.getSessionId(), 'UserPromptSubmit', '', {
    type: 'command', command: 'IFS= read -r input; printf "%s" "$input"',
  })
  const context = { getAppState: () => app, abortController: new AbortController() } as ToolUseContext
  const results = await Array.fromAsync(executeUserPromptSubmitHooks('ordinary', 'default', context))
  expect(JSON.stringify(results)).toContain('ordinary')
  expect(JSON.stringify(results)).not.toContain('poll_event')
})

test('HTTP poll hooks receive selected text and can withhold it', async () => {
  const received: unknown[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const input = await request.json()
      received.push(input)
      return Response.json(input.prompt === 'block' ? { continue: false } : {})
    },
  })
  try {
    let app = getDefaultAppState()
    addSessionHook(update => { app = update(app) }, state.getSessionId(), 'UserPromptSubmit', '', {
      type: 'http', url: server.url.href, timeout: 2,
    })
    const context = { getAppState: () => app, abortController: new AbortController() } as ToolUseContext
    expect(await allowCodeModePollOutput('allow', context)).toBe(true)
    expect(await allowCodeModePollOutput('block', context)).toBe(false)
    expect(received).toMatchObject([
      { hook_event_name: 'UserPromptSubmit', source: 'poll_event', prompt: 'allow' },
      { hook_event_name: 'UserPromptSubmit', source: 'poll_event', prompt: 'block' },
    ])
  } finally {
    void server.stop(true)
  }
})

test('stopping a background Script settles it while the output hook is still waiting', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    await request.text()
    entered.resolve()
    await release.promise
    return Response.json({})
  } })
  const host = new CodeModeHost()
  let app = getDefaultAppState()
  const setAppState: ToolUseContext['setAppState'] = update => { app = update(app) }
  addSessionHook(setAppState, state.getSessionId(), 'UserPromptSubmit', '', { type: 'http', url: server.url.href, timeout: 20 })
  const accepted: Message[] = []
  const context = {
    options: { tools: [] }, messages: [], getAppState: () => app, setAppState,
    abortController: new AbortController(), readFileState: createFileStateCacheWithSizeLimit(10),
    interruptedToolRun: {
      isAttachedToSession: () => true,
      publish: async (message: Message) => { accepted.push(message) },
      retainAdditional: (iterator: AsyncIterator<{ message: Message }>, first: Promise<IteratorResult<{ message: Message }>>) => {
        void (async () => {
          for (let next = await first; !next.done; next = await iterator.next()) accepted.push(next.value.message)
        })()
      },
    },
  } as unknown as ToolUseContext
  const canUse = async () => { throw new Error('No tools expected') }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const running = host.runBackground({ code: 'output("private-" + "cancelled-hook")', description: 'Background' }, randomUUID(), context, canUse, () => true, randomUUID())
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('Background Script did not settle before the hook returned')), 4_000) })
    await Promise.race([entered.promise, deadline])
    await CodeModeTask.kill(running.taskId!, setAppState)
    await Promise.race([host.whenBackgroundDelivered(), deadline])
    const task = app.tasks[running.taskId!]
    expect(task).toMatchObject({ status: 'killed', settled: true, delivery: 'delivered' })
    expect(accepted.find(message => message.type === 'user' && message.origin?.kind === 'task-notification'))
      .toMatchObject({ toolUseResult: { status: 'cancelled' } })
    expect(JSON.stringify(accepted)).toContain('Stopped before background Script output was delivered')
    expect(JSON.stringify(accepted)).not.toContain('private-cancelled-hook')
    if (task?.type !== 'code_mode') throw new Error('Missing task')
    expect(await readArchivedCodeModeOutput(task)).not.toContain('private-cancelled-hook')
  } finally {
    clearTimeout(timer)
    release.resolve()
    await host.close()
    void server.stop(true)
  }
})

test('background implicit display diagnostics keep guest property names behind the output hook', async () => {
  const host = new CodeModeHost()
  let app = getDefaultAppState()
  const setAppState: ToolUseContext['setAppState'] = update => { app = update(app) }
  const inputLog = join(fixture, 'omission-hook.jsonl')
  addSessionHook(setAppState, state.getSessionId(), 'UserPromptSubmit', '', {
    type: 'command', async: true,
    command: `cat > '${inputLog}'; printf '%s' '{"decision":"block","reason":"omit"}'`,
  })
  const accepted: Message[] = []
  const context = {
    options: { tools: [] }, messages: [], getAppState: () => app, setAppState,
    abortController: new AbortController(), readFileState: createFileStateCacheWithSizeLimit(10),
    interruptedToolRun: {
      isAttachedToSession: () => true,
      publish: async (message: Message) => { accepted.push(message) },
    },
  } as unknown as ToolUseContext
  try {
    const running = host.runBackground({ code: '({["private-" + "guest-property"]: Promise.resolve(1)})', description: 'Omission' },
      randomUUID(), context, async () => { throw new Error('No child tools expected') }, () => true, randomUUID())
    await host.whenBackgroundDelivered()
    expect(JSON.parse(readFileSync(inputLog, 'utf8')).prompt).toContain('private-guest-property')
    expect(JSON.stringify(accepted)).toContain('Selected output was withheld')
    expect(JSON.stringify(accepted)).toContain('1 display diagnostic')
    expect(JSON.stringify(accepted)).not.toContain('private-guest-property')
    const task = app.tasks[running.taskId!]
    expect(task?.type).toBe('code_mode')
    if (task?.type === 'code_mode') expect(await readArchivedCodeModeOutput(task)).not.toContain('private-guest-property')
  } finally { await host.close() }
})
