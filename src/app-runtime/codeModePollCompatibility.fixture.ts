import { mock } from 'bun:test'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = process.env.CODE_MODE_POLL_TEST_ROOT!
const scenario = process.env.CODE_MODE_POLL_TEST_SCENARIO!
const quiet = scenario === 'quiet' || scenario === 'quiet-1h'
const sameResponse = scenario === 'script' || quiet
const completed = scenario === 'completed'
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) {
  throw new Error('An isolated Poll fixture workspace is required.')
}
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-poll-compatibility-test' } })

const marker = 'poll-approved-script-marker'
const privateText = 'poll-private-script-text'
const inputText = 'poll-native-user-followup'
const notificationText = 'poll-native-other-task-notification'
const requests: { messages: unknown[]; tools: { name: string }[] }[] = []
const requestedPoll = Promise.withResolvers<void>()
const requestedAfterPoll = Promise.withResolvers<void>()
const quietTimer = Promise.withResolvers<{ delay: number; fire: () => void }>()
if (quiet) {
  globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
    apply(setTimer, receiver, args) {
      const [callback, delay, ...callbackArgs] = args as Parameters<typeof setTimeout>
      const upperBound = scenario === 'quiet-1h' ? 3_590_000 : 290_000
      if (delay !== undefined && delay > upperBound - 10_000 && delay <= upperBound) {
        quietTimer.resolve({ delay, fire: () => callback(...callbackArgs) })
      }
      return Reflect.apply(setTimer, receiver, args)
    },
  })
}
const hookEntered = join(root, 'hook-entered')
const hookRelease = join(root, 'hook-release')
await writeFile('script-data.txt', privateText)
const hookPath = join(root, 'poll-review-hook.mjs')
await writeFile(hookPath, `
import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const holdsScriptReview = ${JSON.stringify(sameResponse)};
if (holdsScriptReview
  ? input.tool_name !== 'REPL' || input.tool_use_id !== 'poll-script'
  : input.source !== 'poll_event') process.exit(0);
fs.writeFileSync(${JSON.stringify(hookEntered)}, '');
while (!fs.existsSync(${JSON.stringify(hookRelease)})) {
  await new Promise(resolve => setTimeout(resolve, 10));
}
if (holdsScriptReview) process.stdout.write(JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PostToolUse',
  updatedToolOutput: { ...input.tool_response, result: ${JSON.stringify(marker)} },
}}));
`)
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: (typeof requests)[number]) => {
    const index = requests.push({ messages: body.messages, tools: body.tools }) - 1
    if (index > 2) throw new Error('Unexpected provider request')
    if (index === 2 && completed) requestedAfterPoll.resolve()
    const code = 'output(await file("script-data.txt").text())'
    const launch = { name: 'REPL', id: 'poll-script', args: { code, description: 'Read fixture text', run_in_background: true } }
    const poll = { name: 'Poll', id: 'poll-call', args: {} }
    const foreground = { name: 'REPL', id: 'finished-script', args: { code: 'output("finished foreground")', description: 'Finish immediately' } }
    const tools = index === 0 ? (sameResponse ? [launch, poll] : [launch])
      : index === 1 && !sameResponse ? (completed ? [foreground, poll] : [poll]) : []
    const stream = Object.assign((async function* () {
      yield { type: 'message_start', message: { id: `response-${index}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      for (const [block, tool] of tools.entries()) {
        if (tool === poll) requestedPoll.resolve()
        yield { type: 'content_block_start', index: block, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } }
        yield { type: 'content_block_delta', index: block, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) } }
        yield { type: 'content_block_stop', index: block }
      }
      if (!tools.length) {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Finished.' } }
        yield { type: 'content_block_stop', index: 0 }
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
const { getSessionId, setIsInteractive, setPromptCache1hAllowlist, setPromptCache1hEligible } = await import('../bootstrap/state.js')
setIsInteractive(false)
if (scenario === 'quiet-1h') {
  setPromptCache1hEligible(true)
  setPromptCache1hAllowlist(['sdk'])
}
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { PollTool } = await import('../tools/PollTool/PollTool.js')
const { addSessionHook } = await import('../utils/hooks/sessionHooks.js')
const { setAllHookEventsEnabled } = await import('../utils/hooks/hookEvents.js')
const { enqueue, enqueuePendingNotification } = await import('../utils/messageQueueManager.js')

let pollTranscriptResult: unknown
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: { ...state.toolPermissionContext, mode: 'acceptEdits' } }
const setAppState: Parameters<typeof addSessionHook>[0] = update => { state = update(state) }
const session = createQueryEngineAppSession({
  cwd: process.cwd(), tools: [REPLTool, FileReadTool, PollTool], commands: [], mcpClients: [], agents: [],
  getAppState: () => state, setAppState,
  readFileCache: createFileStateCacheWithSizeLimit(20),
  customSystemPrompt: 'Run the isolated Poll fixture.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  recordTranscript: async messages => {
    for (const row of messages) {
      if (row.type === 'user' && Array.isArray(row.message.content) && row.message.content.some(
        block => block.type === 'tool_result' && block.tool_use_id === 'poll-call',
      )) {
        pollTranscriptResult = row.toolUseResult
      }
    }
    return (await import('../utils/sessionStorage.js')).recordTranscript(messages)
  },
  publishLateToolMessage: async frame => { controller.emitMessage(frame) },
})
const controller = createQueryEngineSessionController(session)
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
if (sameResponse) {
  addSessionHook(setAppState, getSessionId(), 'PostToolUse', '^REPL$', {
    type: 'command', command: `${quote(process.execPath)} ${quote(hookPath)}`,
  })
} else {
  addSessionHook(setAppState, getSessionId(), 'UserPromptSubmit', '', {
    type: 'command', command: `${quote(process.execPath)} ${quote(hookPath)}`,
  })
}
setAllHookEventsEnabled(true)

const turn = controller.submit('Run a background Script and Poll.')
await requestedPoll.promise
while (!(await access(hookEntered).then(() => true, () => false))) await Bun.sleep(10)
const timer = quiet ? await quietTimer.promise : undefined
if (completed) await requestedAfterPoll.promise
else await Bun.sleep(100)
const requestsBeforeWake = requests.length
if (scenario === 'input') enqueue({ mode: 'prompt', value: inputText, priority: 'next' })
else if (scenario === 'notification') {
  enqueuePendingNotification({
    mode: 'task-notification', value: notificationText, priority: 'next', origin: { kind: 'task-notification' },
  })
} else if (timer) timer.fire()
else if (!completed) await writeFile(hookRelease, '')
await turn
if (scenario !== 'script') await writeFile(hookRelease, '')
await writeFile(join(root, 'evidence.json'), JSON.stringify({
  requestsBeforeWake, requests, marker, privateText, inputText, notificationText, pollTranscriptResult,
  quietDelay: timer?.delay,
}))
process.exit(0)
