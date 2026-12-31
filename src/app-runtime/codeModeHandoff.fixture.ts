import { mock } from 'bun:test'
import { access, mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TaskState } from '../tasks/types.js'
import { parseContextualReviewFixtureMessages } from './contextualReviewFixtureText.js'

const root = process.env.CODE_MODE_HANDOFF_ROOT!
const scenario = process.env.CODE_MODE_HANDOFF_SCENARIO!
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) {
  throw new Error('An isolated handoff fixture workspace is required.')
}
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-handoff-test' } })

const queuedScript = scenario === 'queued-script'
const queuedReviewed = scenario.startsWith('queued-reviewed')
const queuedForeground = scenario === 'queued-reviewed-foreground'
const queuedAtCapacity = scenario === 'queued-reviewed-capacity'
const resetQueued = scenario === 'queued-reviewed-reset'
const queuedHuman = scenario === 'queued-reviewed-human'
const reviewedShellOverlap = scenario.startsWith('queued-reviewed-overlap-')
const indirectCwd = scenario === 'queued-reviewed-overlap-cwd'
const adaptiveOverlap = scenario === 'queued-reviewed-overlap-adaptive'
const scopedOverlap = scenario === 'queued-reviewed-overlap-shell'
const gitOverlap = scenario === 'queued-reviewed-overlap-git'
const bindingOverlap = scenario === 'queued-reviewed-overlap-binding'
const pendingBinding = scenario === 'queued-reviewed-overlap-pending'
const handledExit = scenario === 'queued-reviewed-overlap-handled-exit'
const privateSleep = scenario === 'queued-reviewed-overlap-private-sleep' || handledExit
const conflictingOverlap = scenario === 'queued-reviewed-overlap-write' || scenario === 'queued-reviewed-overlap-deny'
const reboundOverlap = scenario === 'queued-reviewed-overlap-rebind'
const deniedOverlap = scenario === 'queued-reviewed-overlap-deny'
const stoppedOverlap = scenario === 'queued-reviewed-overlap-stop'
const changedOverlapPolicy = scenario === 'queued-reviewed-overlap-policy'
const live = scenario === 'live-shell' || scenario === 'live-shell-reviewed'
const earlyLog = scenario === 'overlap-log'
const nestedBuild = scenario === 'nested-build'
const overlap = scenario.startsWith('overlap-')
const overlapSpill = scenario === 'overlap-spill'
const overlapWaitingRead = scenario === 'overlap-waiting-read'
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
const effectsPath = scopedOverlap ? 'inspection/effects.txt' : 'effects.txt'
const releasePath = scopedOverlap ? 'inspection/release' : 'release'
// This bounded build waits for release, while preserving its true exit code
// in the original awaited result. Only the dependency case retains a pending binding.
const heldShell = 'printf x >> effects.txt; for i in {1..500}; do test -f release && break; /bin/sleep 0.02; done; printf y >> effects.txt; printf build-finished; ' + (indirectCwd ? 'source ./setup.sh' : 'exit 7')
const shellCall = '$`' + heldShell + '`' + (scopedOverlap ? '.cwd("inspection")' : '') + '.nothrow()'
const source = privateSleep ? [
  'let notebookMark = "a";',
  handledExit ? 'await $`printf x >> effects.txt; exit 7`.nothrow();' : 'await $`printf x >> effects.txt`;',
  'await sleep(1550);',
  'await $`printf %s ${notebookMark} >> resumed.txt`;',
].join('\n') : reviewedShellOverlap
  ? [
    'let notebookMark = "a";',
    ...(scopedOverlap ? ['inspectionLabel = "B saw ";'] : []),
    pendingBinding ? 'const pendingResult = await ' + shellCall + ';'
      : 'output(await ' + shellCall + '.then(r => "A exit " + r.exitCode + " " + r.text()));',
    ...(bindingOverlap ? ['globalThis[`notebookMark`] = "a finished";'] : []),
    ...(scopedOverlap ? ['{ let inspectionLabel = "local"; inspectionLabel = "not shared"; }'] : []),
    ...(conflictingOverlap || reboundOverlap || stoppedOverlap || changedOverlapPolicy
      ? ['await $`printf %s ${notebookMark} >> resumed.txt`;']
      : []),
  ].join('\n')
  : queuedReviewed
  ? 'await sh`printf x >> effects.txt; while [ ! -f release ]; do sleep 0.02; done; printf y >> effects.txt`.text();'
  : live ? [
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
const secondBashChild = Promise.withResolvers<void>()
const taskRegistered = Promise.withResolvers<void>()
const secondQueued = Promise.withResolvers<void>()
const thirdQueued = Promise.withResolvers<void>()
const secondReceipt = Promise.withResolvers<void>()
const secondDelivered = Promise.withResolvers<void>()
const humanReply = Promise.withResolvers<() => void>()
const contextualReviews: ReturnType<typeof parseContextualReviewFixtureMessages>[] = []
let pollStartedBeforeTerminal: boolean | undefined
const requests: { messages: unknown[]; tools: { name: string }[] }[] = []
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: (typeof requests)[number]) => {
    if (queuedReviewed && !('stream' in body && body.stream)) {
      if ('tool_choice' in body || contextualReviews.length >= (reviewedShellOverlap ? 3 : 1)) throw new Error('Unexpected classifier request')
      const review = parseContextualReviewFixtureMessages(body.messages as Parameters<typeof parseContextualReviewFixtureMessages>[0])
      contextualReviews.push(review)
      const deny = (deniedOverlap || privateSleep) && JSON.stringify(review.action.input).includes('resumed.txt')
      return Promise.resolve({ id: 'isolated-verdict', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: JSON.stringify({ decision: deny ? 'deny' : queuedHuman ? 'ask' : 'allow', risk: 'medium', rationale: 'Isolated review decision.' }) }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 20, output_tokens: 10 },
      })
    }
    const index = requests.push({ messages: body.messages, tools: body.tools }) - 1
    if (index > (resumeSession || queuedScript ? 3 : 1)) throw new Error('Unexpected provider request')
    const script = { name: 'REPL', id: 'handoff-script', args: {
      code: source, description: 'Record one isolated effect',
      ...(scenario === 'explicit-foreground' || live ? { run_in_background: false } : {}),
      ...(scenario === 'overlap-explicit' || overlapWaitingRead || resumeSession || queuedScript || (queuedReviewed && !adaptiveOverlap) ? { run_in_background: true } : {}),
    } }
    const later = { name: 'REPL', id: 'independent-script', args: {
      code: scopedOverlap
        ? 'output(inspectionLabel + await $`rg -n \'x|y\' effects.txt | grep -i -e x -e y | head -55; sed -n \'1p;2p\' effects.txt; cat before.txt`.cwd("inspection").text())'
        : gitOverlap
        ? 'output("B saw " + await $`git status --short effects.txt tracked.txt`.text())'
        : pendingBinding
        ? 'output(pendingResult.exitCode)'
        : bindingOverlap
        ? 'output(notebookMark); notebookMark = "b"'
        : conflictingOverlap
        ? 'notebookMark = "b"; output("B saw " + await file("effects.txt").text()); await $`printf b >> effects.txt`; output("B wrote")'
        : reboundOverlap || stoppedOverlap || changedOverlapPolicy || privateSleep
        ? 'notebookMark = "b"; output("B saw " + await file("effects.txt").text())'
        : queuedReviewed
        ? 'output("B saw " + await file("effects.txt").text())'
        : overlapSpill
        ? 'let later; try { later = (await captured.readRange(0, 4)).text } catch (error) { later = error.message } later'
        : queuedScript
        ? '1 + 1'
        : resumeSession
        ? 'await $`printf stale >> effects.txt`'
        : failDelivery
        ? 'await file("before.txt").text(); await $`printf unsafe >> effects.txt`'
        : cancelOne || overlapWaitingRead
        ? 'const later = earlier.toUpperCase(); [later,await file("before.txt").text()]'
        : 'const later = earlier.toUpperCase(); later',
      description: 'Use a completed notebook binding',
      ...(cancelOne || queuedForeground || (reviewedShellOverlap && !pendingBinding) ? { run_in_background: false } : {}),
    } }
    const tools = resumeSession || queuedScript ? (index === 0 ? [script] : index === 2 ? [later] : [])
      : index ? [] : [script, ...(overlap || queuedReviewed ? [later] : []),
        ...(pendingBinding ? [{ name: 'REPL', id: 'third-script', args: { code: 'output(42)', description: 'Independent third Script', run_in_background: false } }] : []),
        ...(requestPoll && !queuedReviewed && !overlapWaitingRead ? [{ name: 'Poll', id: 'handoff-poll', args: {} }] : [])]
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
const { PollTool, pollCodeMode } = await import('../tools/PollTool/PollTool.js')
const { CodeModeHost } = await import('../tools/REPLTool/codeModeHost.js')
const { stopTask } = await import('../tasks/stopTask.js')
const { addSessionHook } = await import('../utils/hooks/sessionHooks.js')
const { setAllHookEventsEnabled } = await import('../utils/hooks/hookEvents.js')
const { flushSessionStorage, getTranscriptPath, recordTranscript } = await import('../utils/sessionStorage.js')

if (live) await writeFile('step.txt', 'progress from a running build\n')
await writeFile('before.txt', 'before')
await writeFile('after.txt', privateText)
if (indirectCwd) {
  await mkdir('subdir')
  await writeFile('setup.sh', 'cd subdir')
}
let gitIndex: Buffer | undefined
if (gitOverlap) {
  await writeFile('tracked.txt', 'tracked')
  for (const args of [['init', '--quiet'], ['add', 'tracked.txt']]) {
    if (Bun.spawnSync(['git', ...args]).exitCode !== 0) throw new Error(`git ${args[0]} failed`)
  }
  // An ordinary git status now locks and rewrites the index to record this time.
  await utimes('tracked.txt', 1, 1)
  gitIndex = await readFile('.git/index')
}
if (scopedOverlap) {
  await mkdir('inspection')
  await writeFile('inspection/before.txt', 'scoped-before')
}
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

const mode = queuedReviewed || scenario === 'auto' || scenario === 'overlap-auto' || permissionWait ? 'auto' : scenario === 'accept-edits' ? 'acceptEdits'
  : scenario === 'default' ? 'default' : 'bypassPermissions'
let state = getDefaultAppState()
state = { ...state,
  ...(scenario === 'direct-tools' ? { codeModePreference: { sessionId: getSessionId(), enabled: false } } : {}),
  toolPermissionContext: {
  ...state.toolPermissionContext, mode, isBypassPermissionsModeAvailable: true, isAutoModeAvailable: true,
  alwaysAllowRules: { session: ['REPL', 'Poll', ...(queuedReviewed ? [] : ['Bash']), ...(permissionWait ? [] : ['Read'])] },
  ...(permissionWait ? { alwaysAskRules: { session: ['Read'] } } : {}),
  ...(scenario === 'denied-poll' ? { alwaysDenyRules: { session: ['Poll'] } } : {}),
} }
const taskIds = new Set<string>()
const secondTaskPhases: string[] = []
const setAppState: Parameters<typeof addSessionHook>[0] = update => {
  state = update(state)
  for (const task of Object.values<TaskState>(state.tasks)) if (task.type === 'code_mode' && !task.cellId.startsWith('capacity-fixture-')) {
    taskIds.add(task.id)
    taskRegistered.resolve()
    if (task.cellId === 'independent-script') {
      const phase = task.settled ? 'settled' : task.executionPhase!
      if (secondTaskPhases.at(-1) !== phase) secondTaskPhases.push(phase)
      if (task.delivery === 'delivered') secondDelivered.resolve()
    }
  }
}
if (queuedAtCapacity) {
  const { registerCodeModeTask } = await import('../tasks/CodeModeTask.js')
  const pending = new Promise<never>(() => {})
  // Fill other incarnations' slots, leaving room for the explicit predecessor.
  for (let i = 0; i < 31; i++) registerCodeModeTask({
    owner: { sessionId: getSessionId(), workerRunId: `capacity-owner-${Math.floor(i / 8)}` },
    cellId: `capacity-fixture-${i}`, generation: 'capacity-fixture', description: 'Hold a task slot',
    setAppState, completion: pending, cancel: () => {},
  })
}
let refuseStorage = failDelivery
let storageFailures = 0
let resumed = false
let resumedDeliveries = 0
const host = new CodeModeHost({
  foregroundMs: earlyLog || live ? 9000 : 2000, backgroundMs: 10000, runtimeMs: 10000,
  // Scale the two independent clocks, keeping production ordering.
  handoffMs: earlyLog || nestedBuild ? 7000 : adaptiveOverlap ? 500 : queuedReviewed || !slow ? 1000 : 200,
  ...(queuedReviewed && { queuedHandoffMs: 120 }),
  ...((queuedHuman || reviewedShellOverlap || !queuedReviewed) && {
    evaluationOverlapMs: queuedHuman ? 30 : scopedOverlap || bindingOverlap || pendingBinding || privateSleep ? 700 : 200,
  }),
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
let phasesBeforeOverlap: unknown[] | undefined
let originalAdmission: number | undefined
let admissionDelayMs: number | undefined
let taskCountBeforeApproval: number | undefined
controller.subscribe(event => {
  if (event.type === 'tool.activity') {
    activities.push(event)
    if (event.phase === 'executing') {
      if (event.toolUseId === 'handoff-script') originalAdmission ??= performance.now()
      if (event.toolUseId === 'independent-script' && originalAdmission !== undefined) admissionDelayMs ??= performance.now() - originalAdmission
    }
    if (event.toolUseId === 'independent-script' && event.phase === 'queued') {
      phasesBeforeOverlap ??= [...activities]
      secondQueued.resolve()
    }
    if (event.toolUseId === 'third-script' && event.phase === 'queued') thirdQueued.resolve()
    if (event.output?.includes('progress from a running build')) liveOutput.resolve()
  }
  if (event.type === 'permission.requested') {
    permissionRequests.push(event.request)
    if (queuedHuman) humanReply.resolve(() => {
      controller.respondToPermissionRequest(event.request.requestId, {
        behavior: 'allow', updatedInput: event.request.request.input,
      })
    })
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
      (event.message as { code_mode?: { cellId: string } }).code_mode?.cellId === 'independent-script') {
    secondChild.resolve()
    if (event.message.message.content.some(block => {
      const child = block as { type?: string; name?: string }
      return child.type === 'tool_use' && child.name === 'Bash'
    })) {
      secondBashChild.resolve()
    }
  }
  if (event.message.type === 'user') {
    const result = event.message.tool_use_result as { cellId?: string; status?: string } | undefined
    if (result?.cellId === 'independent-script') {
      followUpReady.resolve()
      if (result.status === 'running') secondReceipt.resolve()
    }
  }
  if (event.message.type === 'user' && (event.message.tool_use_result as { status?: string } | undefined)?.status === 'running') {
    receiptReady.resolve()
  }
})
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
if (scenario !== 'live-shell' && !queuedReviewed) addSessionHook(setAppState, getSessionId(), 'PostToolUse', '^REPL$', {
  type: 'command', command: `${quote(process.execPath)} ${quote(hookPath)}`,
})
if (failDelivery || overlapWaitingRead) {
  // The Read must be queued behind the shell when cancellation/save is
  // exercised. Under load the first handoff can precede even Bash startup.
  const gate = join(root, 'wait-for-shell.mjs')
  await writeFile(gate, `
import fs from 'node:fs';
if (JSON.parse(fs.readFileSync(0, 'utf8')).tool_input.description === 'Use a completed notebook binding') {
  const start = Date.now();
  while (!fs.existsSync('effects.txt') && Date.now() - start < 5000) await new Promise(resolve => setTimeout(resolve, 10));
}
`)
  addSessionHook(setAppState, getSessionId(), 'PreToolUse', '^REPL$', {
    type: 'command', command: `${quote(process.execPath)} ${quote(gate)}`,
  })
}
if (overlapWaitingRead || cancelOne || queuedHuman) {
  addSessionHook(setAppState, getSessionId(), 'PostToolUse', '^Bash$', { type: 'command', command: '/usr/bin/true' })
}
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
    if (Date.now() - started > 5000) throw new Error(`Fixture did not create ${path}. ${JSON.stringify({ contextualReviewCount: contextualReviews.length, permissionRequests, activities })}`)
    await Bun.sleep(10)
  }
}
let requestsBeforeRelease: number | undefined
let requestsBeforeReviewRelease: number | undefined
let activitiesBeforeRelease: unknown[] | undefined
let eventsBeforeRelease: unknown[] | undefined
let effectsBeforeRelease: string | undefined
let secondTaskPhasesBeforeRelease: string[] | undefined
let effectsBeforeHumanReply: string | undefined
let workspaceReset: string | undefined
let pollBeforeRelease: unknown
async function withinFixture<T>(promise: Promise<T>, label: string): Promise<T> {
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(() => timeout.reject(new Error(`Fixture timed out waiting for ${label}.`)), 3500)
  try { return await Promise.race([promise, timeout.promise]) }
  finally { clearTimeout(timer) }
}
if (reviewedShellOverlap) {
  await waitForFile(effectsPath)
  if (bindingOverlap || pendingBinding) {
    if (pendingBinding) await withinFixture(thirdQueued.promise, 'the third Script to queue')
    await Bun.sleep(950)
  } else if (conflictingOverlap) {
    // B's Bash child has been submitted, but must not begin the actual write
    // alongside the held shell. Its earlier Read must have completed.
    await withinFixture(secondBashChild.promise, 'the overlapping write submission')
    await Bun.sleep(250)
  } else {
    await withinFixture(followUpReady.promise, 'the overlapping read result before release')
    await withinFixture(turn, 'the original turn to finish before release')
  }
  eventsBeforeRelease = [...events]
  activitiesBeforeRelease = [...activities]
  effectsBeforeRelease = await readFile(effectsPath, 'utf8')
  requestsBeforeRelease = requests.length
  if (stoppedOverlap) {
    const task = Object.values<TaskState>(state.tasks).find(task => task.type === 'code_mode' && task.cellId === 'handoff-script')!
    await stopTask(task.id, { getAppState: () => state, setAppState })
  } else {
    if (changedOverlapPolicy) {
      setAppState(current => ({ ...current, toolPermissionContext: { ...current.toolPermissionContext, mode: 'default' } }))
    }
    await writeFile(releasePath, '')
  }
} else if (queuedReviewed) {
  const reply = queuedHuman ? await withinFixture(humanReply.promise, 'the predecessor approval request') : undefined
  if (!reply) await waitForFile('effects.txt')
  await withinFixture(secondQueued.promise, 'the later Script to queue')
  if (queuedForeground || queuedAtCapacity) await Bun.sleep(300)
  else {
    await withinFixture(secondReceipt.promise, 'the later Script queued receipt before releasing the reviewed child')
    await withinFixture(turn, 'the original turn to finish with queued work')
  }
  activitiesBeforeRelease = [...activities]
  secondTaskPhasesBeforeRelease = [...secondTaskPhases]
  requestsBeforeRelease = requests.length
  if (reply) {
    effectsBeforeHumanReply = await readFile('effects.txt', 'utf8').catch(() => '')
    reply()
    await waitForFile('effects.txt')
  }
  if (scenario === 'queued-reviewed-stop') {
    const task = Object.values<TaskState>(state.tasks).find(task => task.type === 'code_mode' && task.cellId === 'independent-script')!
    await stopTask(task.id, { getAppState: () => state, setAppState })
    await withinFixture(secondDelivered.promise, 'the queued Script cancellation while the predecessor still runs')
  }
  if (scenario === 'queued-reviewed-policy') {
    setAppState(current => ({ ...current, toolPermissionContext: { ...current.toolPermissionContext, mode: 'default' } }))
  }
  if (resetQueued) workspaceReset = host.prepareWorkspaceChange()
  else await writeFile('release', '')
} else if (overlapWaitingRead) {
  await waitForFile('effects.txt')
  await withinFixture(secondReceipt.promise, 'the waiting Read handoff before release')
  await withinFixture(turn, 'the model response including the wait receipt')
  eventsBeforeRelease = [...events]
  effectsBeforeRelease = await readFile('effects.txt', 'utf8')
  requestsBeforeRelease = requests.length
  const poll = await pollCodeMode({
    codeModeHost: host, getAppState: () => state, abortController: new AbortController(),
    codeModePoll: { getQueuedEvent: () => undefined, getQuietWaitMs: () => 0, getEarlierScriptCalls: () => [] },
  }, 0)
  pollBeforeRelease = PollTool.mapToolResultToToolResultBlockParam(poll, 'poll-before-release').content
  await writeFile('release', '')
} else if (slow && scenario !== 'direct-tools') {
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
if (overlapWaitingRead) await withinFixture(host.whenBackgroundDelivered(), 'the original Script outcomes')
if (queuedReviewed) await withinFixture(host.whenBackgroundDelivered(), 'background delivery')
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
  requests, events, records, activities, activitiesBeforeRelease, eventsBeforeRelease, effectsBeforeRelease, phasesBeforeOverlap, admissionDelayMs, taskIds: [...taskIds], permissionRequests,
  contextualReviews, gitIndexUnchanged: gitIndex?.equals(await readFile('.git/index')), secondTaskPhases, secondTaskPhasesBeforeRelease, effectsBeforeHumanReply, workspaceReset, pollBeforeRelease,
  blockedBeforeRetry, blockedAfterRetry: session.hasUnresolvedToolEffects?.(), storageFailures, storageError, resumedDeliveries,
  cwdUnchanged: (await import('../utils/cwd.js')).getCwd() === process.cwd(),
  marker, privateText, requestsBeforeRelease, requestsBeforeReviewRelease, taskCountBeforeApproval,
  pollStartedBeforeTerminal, pollHookRan: await access('poll-started').then(() => true, () => false),
  combined: await readOptional('combined.json'), effects: await readOptional(effectsPath), resumedValue: await readOptional('resumed.txt'), reviews: await readOptional('reviews.txt'),
}))
process.exit(0)
