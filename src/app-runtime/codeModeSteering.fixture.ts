import { mock } from 'bun:test'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TaskState } from '../tasks/types.js'
import type { AgentId } from '../types/ids.js'

const root = process.env.CODE_MODE_STEERING_ROOT!
const scenario = process.env.CODE_MODE_STEERING_SCENARIO!
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) {
  throw new Error('An isolated steering fixture workspace is required.')
}
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-steering-test' } })

const inputText = 'STEERING_FIXTURE_USER_INPUT'
const queued = scenario === 'queued'
const finalizing = scenario === 'output-review'
const human = scenario === 'human-wait'
const foreground = scenario === 'explicit-foreground'
const capacity = scenario === 'capacity'
const ineligible = scenario === 'ineligible'
const cancel = scenario === 'cancel'
const stopBeforeTransfer = scenario === 'stop-before-transfer'
const source = finalizing ? 'output("FIRST_DONE")' : [
  ...(human ? ['await file("before.txt").text();'] : []),
  'await sh`printf x >> effects.txt; while [ ! -f release ]; do sleep 0.02; done; printf y >> effects.txt`.text();',
  'output("FIRST_DONE")',
].join('\n')
const requests: { messages: unknown[]; tools: { name: string }[] }[] = []
const nextRequest = Promise.withResolvers<void>()

mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: (typeof requests)[number]) => {
    if (queued && !('stream' in body && body.stream)) {
      return Promise.resolve({ id: 'isolated-verdict', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: JSON.stringify({ decision: 'allow', risk: 'medium', rationale: 'Isolated review decision.' }) }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 20, output_tokens: 10 },
      })
    }
    const index = requests.push({ messages: body.messages, tools: body.tools }) - 1
    if (index === 1) nextRequest.resolve()
    if (index > 1) throw new Error('Unexpected provider request')
    const scripts = index === 0 ? [
      { id: 'steered-first', name: 'REPL', args: { code: source, description: 'Wait for one isolated effect',
        ...(foreground && { run_in_background: false }),
        ...(queued && { run_in_background: true }) } },
      ...(queued ? [{
        id: 'steered-second', name: 'REPL', args: { code: 'output("SECOND_DONE")', description: 'Run a queued Script' },
      }] : []),
    ] : []
    const stream = Object.assign((async function* () {
      yield { type: 'message_start', message: { id: `response-${index}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      for (const [block, tool] of scripts.entries()) {
        yield { type: 'content_block_start', index: block, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } }
        yield { type: 'content_block_delta', index: block, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) } }
        yield { type: 'content_block_stop', index: block }
      }
      if (!scripts.length) {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Finished.' } }
        yield { type: 'content_block_stop', index: 0 }
      } else if (scenario === 'already-pending') {
        enqueuePrompt()
      }
      yield { type: 'message_delta', delta: { stop_reason: scripts.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
      yield { type: 'message_stop' }
    })(), { controller: new AbortController() })
    return { withResponse: async () => ({ data: stream, request_id: `request-${index}`, response: new Response('', { status: 200 }) }) }
  } } } }),
}))

const { enableConfigs } = await import('../utils/config.js')
enableConfigs()
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { getSessionId, setIsInteractive } = await import('../bootstrap/state.js')
setIsInteractive(false)
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { PollTool } = await import('../tools/PollTool/PollTool.js')
const { CodeModeHost } = await import('../tools/REPLTool/codeModeHost.js')
const { enqueue, enqueuePendingNotification, getCommandQueueSnapshot } = await import('../utils/messageQueueManager.js')
const { stopTask } = await import('../tasks/stopTask.js')
const { flushSessionStorage, getTranscriptPath, recordTranscript } = await import('../utils/sessionStorage.js')
const { registerCodeModeTask } = await import('../tasks/CodeModeTask.js')

function enqueuePrompt() {
  enqueue({ uuid: crypto.randomUUID(), mode: 'prompt', value: inputText, composer: true, priority: 'next' })
}

await writeFile('before.txt', 'before')
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: {
  ...state.toolPermissionContext, mode: queued || human ? 'auto' : 'bypassPermissions',
  isBypassPermissionsModeAvailable: true, isAutoModeAvailable: true,
  alwaysAllowRules: { session: ['REPL', 'Poll', ...(queued ? [] : ['Bash']), ...(human ? [] : ['Read'])] },
  ...(human && { alwaysAskRules: { session: ['Read'] } }),
} }
const taskIds = new Set<string>()
const setAppState: Parameters<typeof registerCodeModeTask>[0]['setAppState'] = update => {
  state = update(state)
  for (const task of Object.values<TaskState>(state.tasks)) {
    if (task.type === 'code_mode' && task.cellId.startsWith('steered-')) taskIds.add(task.id)
  }
}
if (capacity) {
  const pending = new Promise<never>(() => {})
  for (let i = 0; i < 32; i++) registerCodeModeTask({
    owner: { sessionId: getSessionId(), workerRunId: `capacity-${Math.floor(i / 8)}` },
    cellId: `capacity-${i}`, generation: 'capacity', description: 'Hold a task slot',
    setAppState, completion: pending, cancel: () => {},
  })
}
const host = new CodeModeHost({
  foregroundMs: 8000, backgroundMs: 12000, runtimeMs: 12000,
  handoffMs: 5000, queuedHandoffMs: 5000,
})
const session = createQueryEngineAppSession({
  cwd: process.cwd(), tools: [REPLTool, FileReadTool, BashTool, PollTool], commands: [], mcpClients: [], agents: [],
  codeModeHost: host, getAppState: () => state, setAppState,
  readFileCache: createFileStateCacheWithSizeLimit(20),
  customSystemPrompt: 'Run the isolated steering fixture.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  recordTranscript, publishLateToolMessage: async frame => { controller.emitMessage(frame) },
})
const controller = createQueryEngineSessionController(session)
const events: unknown[] = []
const secondQueued = Promise.withResolvers<void>()
const humanReply = Promise.withResolvers<() => void>()
controller.subscribe(event => {
  if (event.type === 'message') events.push(event.message)
  if (event.type === 'tool.activity' && event.toolUseId === 'steered-second' && event.phase === 'queued') secondQueued.resolve()
  if (event.type === 'permission.requested') {
    humanReply.resolve(() => {
      controller.respondToPermissionRequest(event.request.requestId, {
        behavior: 'allow', updatedInput: event.request.request.input,
      })
    })
  }
})

async function withinFixture<T>(promise: Promise<T>, label: string): Promise<T> {
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(() => timeout.reject(new Error(`Fixture timed out waiting for ${label}.`)), 3000)
  try { return await Promise.race([promise, timeout.promise]) }
  finally { clearTimeout(timer) }
}
async function waitForEffect() {
  const started = Date.now()
  while (!(await access('effects.txt').then(() => true, () => false))) {
    if (Date.now() - started > 3000) throw new Error('Fixture effect did not start.')
    await Bun.sleep(10)
  }
}
if (finalizing) {
  const { addSessionHook } = await import('../utils/hooks/sessionHooks.js')
  const { setAllHookEventsEnabled } = await import('../utils/hooks/hookEvents.js')
  setAllHookEventsEnabled(true)
  addSessionHook(setAppState, getSessionId(), 'PostToolUse', '^REPL$', {
    type: 'command', command: 'printf x >> effects.txt; while [ ! -f release ]; do sleep 0.02; done; printf y >> effects.txt',
  })
}
const turn = controller.submit('Run the isolated Script.')
let beforeApproval: { tasks: number; requests: number } | undefined
if (human) {
  const approve = await withinFixture(humanReply.promise, 'human approval')
  enqueuePrompt()
  await Bun.sleep(300)
  beforeApproval = { tasks: taskIds.size, requests: requests.length }
  approve()
}
await waitForEffect()
if (queued) await withinFixture(secondQueued.promise, 'queued successor')
if (ineligible || scenario === 'notification-first') {
  enqueuePendingNotification({ mode: 'task-notification', value: 'Notification fixture', priority: 'next', origin: { kind: 'task-notification' } })
}
if (ineligible) {
  enqueue({ mode: 'prompt', value: '/help', priority: 'next' })
  enqueue({ mode: 'prompt', value: 'Worker input fixture', priority: 'next', agentId: 'worker-fixture' as AgentId })
} else if (!human && scenario !== 'already-pending') {
  enqueuePrompt()
}
if (stopBeforeTransfer) controller.abort('Stop fixture Script')
if (foreground || capacity || ineligible || stopBeforeTransfer || finalizing) await Bun.sleep(350)
else await withinFixture(nextRequest.promise, 'the next request before releasing the Script')
const beforeRelease = {
  requests: requests.length,
  tasks: taskIds.size,
  effects: await readFile('effects.txt', 'utf8'),
  events: [...events],
}
if (cancel) {
  const task = Object.values<TaskState>(state.tasks).find(task => task.type === 'code_mode' && task.cellId === 'steered-first')!
  await stopTask(task.id, { getAppState: () => state, setAppState })
} else if (!stopBeforeTransfer) await writeFile('release', '')
await turn
await withinFixture(host.whenBackgroundDelivered(), 'background delivery')
await flushSessionStorage()
const records = (await readFile(getTranscriptPath(), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
await writeFile(join(root, 'evidence.json'), JSON.stringify({
  requests, events, records, beforeApproval, beforeRelease, taskIds: [...taskIds],
  effects: await readFile('effects.txt', 'utf8'), inputText, remainingQueue: getCommandQueueSnapshot(),
}))
process.exit(0)
