import { mock } from 'bun:test'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = process.env.CODE_MODE_HANDOFF_ROOT!
const scenario = process.env.CODE_MODE_HANDOFF_SCENARIO!
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) {
  throw new Error('An isolated handoff fixture workspace is required.')
}
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-handoff-test' } })

const slow = scenario !== 'quick'
const permissionWait = scenario === 'auto-permission'
const holdProviderTerminal = scenario === 'stream-open'
const expectHandoff = scenario === 'bypass' || scenario === 'auto' || permissionWait || holdProviderTerminal
const stopAfterHandoff = scenario === 'stop'
const hasPoll = scenario !== 'no-poll'
const requestPoll = hasPoll && scenario !== 'denied-poll' && scenario !== 'direct-tools'
const marker = 'reviewed-selected-handoff-result'
const privateText = 'unreviewed-selected-handoff-result'
const source = [
  'await file("before.txt").text();',
  ...(slow ? ['await sh`printf x >> effects.txt; while [ ! -f release ]; do sleep 0.02; done`.text();'] : []),
  'output(await file("after.txt").text());',
].join('\n')
const receiptReady = Promise.withResolvers<void>()
const taskRegistered = Promise.withResolvers<void>()
let pollStartedBeforeTerminal: boolean | undefined
const requests: { messages: unknown[]; tools: { name: string }[] }[] = []
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: (typeof requests)[number]) => {
    const index = requests.push({ messages: body.messages, tools: body.tools }) - 1
    if (index > 1) throw new Error('Unexpected provider request')
    const script = { name: 'REPL', id: 'handoff-script', args: {
      code: source, description: 'Record one isolated effect',
      ...(scenario === 'explicit-foreground' ? { run_in_background: false } : {}),
    } }
    const tools = index ? [] : [script, ...(requestPoll ? [{ name: 'Poll', id: 'handoff-poll', args: {} }] : [])]
    const stream = Object.assign((async function* () {
      yield { type: 'message_start', message: { id: `response-${index}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      for (const [block, tool] of tools.entries()) {
        yield { type: 'content_block_start', index: block, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } }
        yield { type: 'content_block_delta', index: block, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) } }
        yield { type: 'content_block_stop', index: block }
      }
      if (!tools.length) {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Finished.' } }
        yield { type: 'content_block_stop', index: 0 }
      }
      if (holdProviderTerminal && index === 0) {
        await waitForFile('reviews.txt')
        await Bun.sleep(150)
        pollStartedBeforeTerminal = await access('poll-started').then(() => true, () => false)
      }
      yield { type: 'message_delta', delta: { stop_reason: tools.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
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
const { stopTask } = await import('../tasks/stopTask.js')
const { addSessionHook } = await import('../utils/hooks/sessionHooks.js')
const { setAllHookEventsEnabled } = await import('../utils/hooks/hookEvents.js')
const { flushSessionStorage, getTranscriptPath } = await import('../utils/sessionStorage.js')

await writeFile('before.txt', 'before')
await writeFile('after.txt', privateText)
const hookPath = join(root, 'review.mjs')
await writeFile(hookPath, `
import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync('reviews.txt', 'x');
if (${expectHandoff}) {
  while (!fs.existsSync('release-review')) await new Promise(resolve => setTimeout(resolve, 10));
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PostToolUse',
  updatedToolOutput: { ...input.tool_response, result: ${JSON.stringify(marker)} },
}}));
`)

const mode = scenario === 'auto' || permissionWait ? 'auto' : scenario === 'accept-edits' ? 'acceptEdits'
  : scenario === 'default' ? 'default' : 'bypassPermissions'
let state = getDefaultAppState()
state = { ...state,
  ...(scenario === 'direct-tools' ? { codeModePreference: { sessionId: getSessionId(), enabled: false } } : {}),
  toolPermissionContext: {
  ...state.toolPermissionContext, mode, isBypassPermissionsModeAvailable: true, isAutoModeAvailable: true,
  alwaysAllowRules: { session: ['REPL', 'Poll', 'Bash', ...(permissionWait ? [] : ['Read'])] },
  ...(permissionWait ? { alwaysAskRules: { session: ['Read'] } } : {}),
  ...(scenario === 'denied-poll' ? { alwaysDenyRules: { session: ['Poll'] } } : {}),
} }
const taskIds = new Set<string>()
const setAppState: Parameters<typeof addSessionHook>[0] = update => {
  state = update(state)
  for (const id of Object.keys(state.tasks)) if (state.tasks[id]?.type === 'code_mode') {
    taskIds.add(id)
    taskRegistered.resolve()
  }
}
const session = createQueryEngineAppSession({
  cwd: process.cwd(), tools: [REPLTool, FileReadTool, BashTool, ...(hasPoll ? [PollTool] : [])], commands: [], mcpClients: [], agents: [],
  codeModeHost: new CodeModeHost({ foregroundMs: 2000, backgroundMs: 10000, runtimeMs: 10000, handoffMs: 200 }),
  getAppState: () => state, setAppState,
  readFileCache: createFileStateCacheWithSizeLimit(20),
  customSystemPrompt: 'Run the isolated handoff fixture.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  publishLateToolMessage: async frame => { controller.emitMessage(frame) },
})
const controller = createQueryEngineSessionController(session)
const events: unknown[] = []
const permissionRequests: unknown[] = []
let taskCountBeforeApproval: number | undefined
controller.subscribe(event => {
  if (event.type === 'permission.requested') {
    permissionRequests.push(event.request)
    if (permissionWait) {
      const first = permissionRequests.length === 1
      setTimeout(() => {
        if (first) taskCountBeforeApproval = taskIds.size
        controller.respondToPermissionRequest(event.request.requestId, {
          behavior: 'allow', updatedInput: event.request.request.input,
        })
      }, first ? 450 : 0)
    }
  }
  if (event.type !== 'message') return
  events.push(event.message)
  if (event.message.type === 'user' && (event.message.tool_use_result as { status?: string } | undefined)?.status === 'running') {
    receiptReady.resolve()
  }
})
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
addSessionHook(setAppState, getSessionId(), 'PostToolUse', '^REPL$', {
  type: 'command', command: `${quote(process.execPath)} ${quote(hookPath)}`,
})
if (holdProviderTerminal) {
  const pollHook = join(root, 'poll-start.mjs')
  await writeFile(pollHook, 'import fs from "node:fs"; fs.writeFileSync("poll-started", "");')
  addSessionHook(setAppState, getSessionId(), 'PreToolUse', '^Poll$', {
    type: 'command', command: `${quote(process.execPath)} ${quote(pollHook)}`,
  })
  // The isolated override only chooses scheduling. Loading optional internal
  // tools at startup would require files absent from this external checkout.
  const { setGrowthBookConfigOverride, checkStatsigFeatureGate_CACHED_MAY_BE_STALE } = await import('../services/analytics/growthbook.js')
  process.env.USER_TYPE = 'ant'
  setGrowthBookConfigOverride('tengu_streaming_tool_execution2', true)
  if (!checkStatsigFeatureGate_CACHED_MAY_BE_STALE('tengu_streaming_tool_execution2')) {
    throw new Error('Streaming tool execution was not enabled.')
  }
}
setAllHookEventsEnabled(true)

const turn = controller.submit('Run the isolated Script with its declared wait tools.')
async function waitForFile(path: string) {
  const started = Date.now()
  while (!(await access(path).then(() => true, () => false))) {
    if (Date.now() - started > 5000) throw new Error(`Fixture did not create ${path}.`)
    await Bun.sleep(10)
  }
}
let requestsBeforeRelease: number | undefined
let requestsBeforeReviewRelease: number | undefined
if (slow) {
  await waitForFile('effects.txt')
  if (expectHandoff || stopAfterHandoff) {
    await Promise.race([(holdProviderTerminal ? taskRegistered : receiptReady).promise, Bun.sleep(900)])
  }
  else await Bun.sleep(680)
  requestsBeforeRelease = requests.length
  const taskId = stopAfterHandoff ? [...taskIds][0] : undefined
  if (taskId) await stopTask(taskId, { getAppState: () => state, setAppState })
  else await writeFile('release', '')
}
if (expectHandoff) {
  await waitForFile('reviews.txt')
  await Bun.sleep(100)
  requestsBeforeReviewRelease = requests.length
  await writeFile('release-review', '')
}
await turn
await flushSessionStorage()
const readOptional = (path: string) => readFile(path, 'utf8').catch(() => '')
const records = (await readFile(getTranscriptPath(), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
await writeFile(join(root, 'evidence.json'), JSON.stringify({
  requests, events, records, taskIds: [...taskIds], permissionRequests,
  marker, privateText, requestsBeforeRelease, requestsBeforeReviewRelease, taskCountBeforeApproval,
  pollStartedBeforeTerminal, pollHookRan: await access('poll-started').then(() => true, () => false),
  effects: await readOptional('effects.txt'), reviews: await readOptional('reviews.txt'),
}))
process.exit(0)
