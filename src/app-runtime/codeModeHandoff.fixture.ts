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

const queuedScript = scenario === 'queued-script'
const live = scenario === 'live-shell' || scenario === 'live-shell-reviewed'
const earlyLog = scenario === 'overlap-log'
const nestedBuild = scenario === 'nested-build'
const overlap = scenario.startsWith('overlap-')
const overlapSpill = scenario === 'overlap-spill'
const failDelivery = scenario === 'overlap-save-failure'
const resumeSession = scenario === 'overlap-resume'
const cancelOne = scenario === 'overlap-cancel' || failDelivery || resumeSession
const slow = scenario !== 'quick'
const permissionWait = scenario === 'auto-permission'
const holdProviderTerminal = scenario === 'stream-open'
const expectHandoff = scenario === 'bypass' || scenario === 'auto' || permissionWait || holdProviderTerminal
const stopAfterHandoff = scenario === 'stop' || cancelOne
const hasPoll = scenario !== 'no-poll' && !queuedScript
const requestPoll = hasPoll && scenario !== 'denied-poll' && scenario !== 'direct-tools'
const marker = 'reviewed-selected-handoff-result'
const privateText = 'unreviewed-selected-handoff-result'
const source = live ? [
  'const cmd = await $`printf x >> effects.txt; printf "%04096d\\\\n" 1; cat step.txt; while [ ! -f release ]; do sleep 0.1; done`',
  'return { exit: cmd.exitCode }',
].join('\n') : earlyLog || nestedBuild ? [
  'const earlier = await file("before.txt").text();',
  'const build = $`printf x >> effects.txt; while [ ! -f release ]; do sleep 0.02; done; printf built`.nothrow()',
  '  .then(r => { self.log("late build", r.exitCode, r.text()); return r.exitCode });',
  nestedBuild ? '({ test: build })' : '"started"',
].join('\n') : [
  overlap ? 'const earlier = await file("before.txt").text();' : 'await file("before.txt").text();',
  ...(overlapSpill ? ['const captured = await $`cat large.txt`;'] : []),
  ...(slow ? ['await sh`printf x >> effects.txt; while [ ! -f release ]; do sleep 0.02; done`.text();'] : []),
  overlap ? 'output([await file("after.txt").text(), later]);' : 'output(await file("after.txt").text());',
].join('\n')
const receiptReady = Promise.withResolvers<void>()
const followUpReady = Promise.withResolvers<void>()
const secondChild = Promise.withResolvers<void>()
const taskRegistered = Promise.withResolvers<void>()
const secondQueued = Promise.withResolvers<void>()
let pollStartedBeforeTerminal: boolean | undefined
const requests: { messages: unknown[]; tools: { name: string }[] }[] = []
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: (typeof requests)[number]) => {
    const index = requests.push({ messages: body.messages, tools: body.tools }) - 1
    if (index > (resumeSession || queuedScript ? 3 : 1)) throw new Error('Unexpected provider request')
    const script = { name: 'REPL', id: 'handoff-script', args: {
      code: source, description: 'Record one isolated effect',
      ...(scenario === 'explicit-foreground' || live ? { run_in_background: false } : {}),
      ...(scenario === 'overlap-explicit' || resumeSession || queuedScript ? { run_in_background: true } : {}),
    } }
    const later = { name: 'REPL', id: 'independent-script', args: {
      code: overlapSpill
        ? 'let later; try { later = (await captured.readRange(0, 4)).text } catch (error) { later = error.message } later'
        : queuedScript
        ? '1 + 1'
        : resumeSession
        ? 'await $`printf stale >> effects.txt`'
        : failDelivery
        ? 'await file("before.txt").text(); await $`printf unsafe >> effects.txt`'
        : cancelOne
        ? 'const later = earlier.toUpperCase(); [later,await file("before.txt").text()]'
        : 'const later = earlier.toUpperCase(); later',
      description: 'Use a completed notebook binding',
      ...(cancelOne ? { run_in_background: false } : {}),
    } }
    const tools = resumeSession || queuedScript ? (index === 0 ? [script] : index === 2 ? [later] : [])
      : index ? [] : [script, ...(overlap ? [later] : []), ...(requestPoll ? [{ name: 'Poll', id: 'handoff-poll', args: {} }] : [])]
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
const { flushSessionStorage, getTranscriptPath, recordTranscript } = await import('../utils/sessionStorage.js')

if (live) await writeFile('step.txt', 'progress from a running build\n')
await writeFile('before.txt', 'before')
await writeFile('after.txt', privateText)
if (overlapSpill) await writeFile('large.txt', 'HIDE' + 'x'.repeat(3 * 1024 * 1024))
const hookPath = join(root, 'review.mjs')
await writeFile(hookPath, `
import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (${overlap} && input.tool_input.description === 'Use a completed notebook binding') process.exit(0);
if (${earlyLog || nestedBuild}) fs.writeFileSync('combined.json', JSON.stringify([input.tool_response.result, input.tool_response.stdout]));
else if (${overlap && !cancelOne}) fs.writeFileSync('combined.json', JSON.stringify(input.tool_response.result));
fs.appendFileSync('reviews.txt', 'x');
if (${expectHandoff}) {
  while (!fs.existsSync('release-review')) await new Promise(resolve => setTimeout(resolve, 10));
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PostToolUse',
  updatedToolOutput: { ...input.tool_response, result: ${JSON.stringify(marker)} },
}}));
`)

const mode = scenario === 'auto' || scenario === 'overlap-auto' || permissionWait ? 'auto' : scenario === 'accept-edits' ? 'acceptEdits'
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
let refuseStorage = failDelivery
let storageFailures = 0
let resumed = false
let resumedDeliveries = 0
const host = new CodeModeHost({
  foregroundMs: earlyLog || live ? 9000 : 2000, backgroundMs: 10000, runtimeMs: 10000,
  // The independent Script must run before the ordinary slow-cell threshold.
  handoffMs: earlyLog || nestedBuild ? 7000 : 200,
})
const config: Parameters<typeof createQueryEngineAppSession>[0] = {
  cwd: process.cwd(), tools: [REPLTool, FileReadTool, BashTool, ...(hasPoll ? [PollTool] : [])], commands: [], mcpClients: [], agents: [],
  codeModeHost: host,
  recordTranscript: async messages => {
    const last = messages.at(-1)
    if (last?.type === 'user' && (last.toolUseResult as { status?: string })?.status === 'cancelled') {
      if (refuseStorage) {
        storageFailures++
        throw new Error('Isolated cancellation storage failure')
      }
      if (resumeSession && !resumed) {
        resumed = true
        createQueryEngineAppSession({
          ...config, codeModeHost: new CodeModeHost(), initialMessages: messages.slice(0, -1),
          publishLateToolMessage: async () => { resumedDeliveries++ },
        })
      }
    }
    return recordTranscript(messages)
  },
  getAppState: () => state, setAppState,
  readFileCache: createFileStateCacheWithSizeLimit(20),
  customSystemPrompt: 'Run the isolated handoff fixture.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  publishLateToolMessage: async frame => { controller.emitMessage(frame) },
}
const session = createQueryEngineAppSession(config)
const controller = createQueryEngineSessionController(session)
const events: unknown[] = []
const activities: unknown[] = []
const liveOutput = Promise.withResolvers<void>()
const permissionRequests: unknown[] = []
let taskCountBeforeApproval: number | undefined
controller.subscribe(event => {
  if (event.type === 'tool.activity') {
    activities.push(event)
    if (event.toolUseId === 'independent-script' && event.phase === 'queued') secondQueued.resolve()
    if (event.output?.includes('progress from a running build')) liveOutput.resolve()
  }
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
  if (event.message.type === 'assistant' &&
      (event.message as { code_mode?: { cellId: string } }).code_mode?.cellId === 'independent-script') secondChild.resolve()
  if (event.message.type === 'user' && (event.message.tool_use_result as { cellId?: string } | undefined)?.cellId === 'independent-script') {
    followUpReady.resolve()
  }
  if (event.message.type === 'user' && (event.message.tool_use_result as { status?: string } | undefined)?.status === 'running') {
    receiptReady.resolve()
  }
})
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
if (scenario !== 'live-shell') addSessionHook(setAppState, getSessionId(), 'PostToolUse', '^REPL$', {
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

const turn = resumeSession || queuedScript
  ? controller.submit('Start the background Script.').then(async () => {
      await waitForFile('effects.txt')
      return controller.submit('Use the notebook from a later turn.')
    })
  : controller.submit('Run the isolated Script with its declared wait tools.')
async function waitForFile(path: string) {
  const started = Date.now()
  while (!(await access(path).then(() => true, () => false))) {
    if (Date.now() - started > 5000) throw new Error(`Fixture did not create ${path}.`)
    await Bun.sleep(10)
  }
}
let requestsBeforeRelease: number | undefined
let requestsBeforeReviewRelease: number | undefined
let activitiesBeforeRelease: unknown[] | undefined
if (slow) {
  await waitForFile('effects.txt')
  if (queuedScript) {
    await secondQueued.promise
    activitiesBeforeRelease = [...activities]
  } else if (live) await Promise.race([liveOutput.promise, Bun.sleep(5000)])
  else if (overlap) {
    // Keep the actual long Bash call pending until another Script returns.
    // The timeout is only a failure escape and the disk assertion detects it.
    await Promise.race([cancelOne ? secondChild.promise : followUpReady.promise, Bun.sleep(3500)])
  } else if (expectHandoff || stopAfterHandoff) {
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
let storageError: string | undefined
try { await turn }
catch (error) {
  if (!(error instanceof Error) || !((failDelivery && error.message.includes('Isolated cancellation storage failure')) ||
      (resumeSession && error.message.includes('Tool receipt owner changed')))) throw error
  storageError = error.message
}
if (resumeSession) await host.whenBackgroundDelivered()
const blockedBeforeRetry = session.hasUnresolvedToolEffects?.()
if (failDelivery) {
  refuseStorage = false
  session.retryInterruptedToolReceipts?.()
  await host.whenBackgroundDelivered()
}
await flushSessionStorage()
const readOptional = (path: string) => readFile(path, 'utf8').catch(() => '')
const records = (await readFile(getTranscriptPath(), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
await writeFile(join(root, 'evidence.json'), JSON.stringify({
  requests, events, records, activities, activitiesBeforeRelease, taskIds: [...taskIds], permissionRequests,
  blockedBeforeRetry, blockedAfterRetry: session.hasUnresolvedToolEffects?.(), storageFailures, storageError, resumedDeliveries,
  marker, privateText, requestsBeforeRelease, requestsBeforeReviewRelease, taskCountBeforeApproval,
  pollStartedBeforeTerminal, pollHookRan: await access('poll-started').then(() => true, () => false),
  combined: await readOptional('combined.json'), effects: await readOptional('effects.txt'), reviews: await readOptional('reviews.txt'),
}))
process.exit(0)
