import { mock } from 'bun:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const root = process.env.CODE_MODE_TEST_ROOT!
const mode = process.env.CODE_MODE_TEST_SCENARIO
const workerPollInput = mode === 'async-poll-input'
const workerPoll = mode === 'async-poll' || workerPollInput
const resume = mode === 'resume'
const workerInput = 'Fixture input directed to the waiting worker.'
const verificationResume = mode === 'verification-resume'
const recordedVerifierId = 'a0123456789abcdef'
const asynchronous = mode === 'async' || mode === 'async-direct' || workerPoll || verificationResume
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) throw new Error('Isolated fixture required')
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-agent-fixture' } })
await writeFile('worker.txt', 'isolated worker text')

const workerPrompt = 'SCRIPT-AGENT-FIXTURE: read worker.txt.'
const agentInput = {
  description: 'Read an isolated worker file',
  ...(mode === 'fork' ? {} : { subagent_type: 'Explore', run_in_background: asynchronous }),
  ...(mode === 'team' ? { team_name: 'fixture-team', name: 'worker' } : {}),
  prompt: workerPrompt,
}
const parentCode = verificationResume
  ? `output(await ResumeAgent({agentId: ${JSON.stringify(recordedVerifierId)}, prompt: ${JSON.stringify(workerPrompt)}}));`
  : `
var parentOnly = 'parent-notebook-only';
const launched = await Agent(${JSON.stringify(agentInput)});
var savedWorker = launched.agentId;
output({status: launched.status ?? null, worker: launched.agentId ?? null, error: launched.error ?? null});
`
const resumeCode = 'output(await ResumeAgent({agentId:savedWorker,prompt:"Resume this isolated worker."}));'
const workerCode = `${workerPollInput ? 'await new Promise(resolve => setTimeout(resolve, 2500));' : ''}
output({ parent: typeof parentOnly, names: tools.list(), text: await file("worker.txt").text() });`
const allowWorkerStart = Promise.withResolvers<void>()
const workerPollRequested = Promise.withResolvers<void>()
const requests: unknown[] = []
const workerRequests: unknown[] = []
const workerToolNames: string[][] = []
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: { messages: { role: string; content: unknown }[]; tools?: { name: string }[] }) => {
    const worker = body.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(workerPrompt))
    const target = worker ? workerRequests : requests
    const index = target.length
    target.push(body.messages)
    if (worker) workerToolNames.push((body.tools ?? []).map(tool => tool.name))
    if (index > (worker && workerPoll || !worker && resume ? 2 : 1)) throw new Error('Unexpected provider request')
    const id = `${worker ? 'worker' : 'main'}-${index}`
    const nativeAsyncRead = worker && mode === 'async-direct'
    const poll = worker && workerPoll && index === 1
    if (poll) workerPollRequested.resolve()
    const toolName = poll ? 'Poll' : nativeAsyncRead ? 'Read' : 'REPL'
    const input = poll ? {} : nativeAsyncRead ? { file_path: 'worker.txt' }
      : { code: worker ? workerCode : resume && index === 1 ? resumeCode : parentCode,
          description: worker ? 'Read as worker' : 'Launch or resume worker from Script',
          ...(worker && workerPoll ? { run_in_background: true } : {}) }
    const callsTool = resume ? !worker && index < 2 : index === 0 || poll
    const stream = Object.assign((async function* () {
      if (worker && asynchronous) await allowWorkerStart.promise
      yield { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      yield { type: 'content_block_start', index: 0, content_block: callsTool ? { type: 'tool_use', id, name: toolName, input: {} } : { type: 'text', text: '' } }
      yield { type: 'content_block_delta', index: 0, delta: callsTool ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'Fixture complete.' } }
      yield { type: 'content_block_stop', index: 0 }
      yield { type: 'message_delta', delta: { stop_reason: callsTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
      yield { type: 'message_stop' }
    })(), { controller: new AbortController() })
    return { withResponse: async () => ({ data: stream, request_id: id, response: new Response('', { status: 200 }) }) }
  } } } }),
}))
const { enableConfigs } = await import('../utils/config.js')
enableConfigs()
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const { AgentTool } = await import('../tools/AgentTool/AgentTool.js')
const { EXPLORE_AGENT } = await import('../tools/AgentTool/built-in/exploreAgent.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { PollTool } = await import('../tools/PollTool/PollTool.js')
const { ResumeAgentTool } = await import('../tools/ResumeAgentTool/ResumeAgentTool.js')
const { CodeModeHost } = await import('../tools/REPLTool/codeModeHost.js')
const { getAgentTranscriptPath, getTranscriptPath, recordTranscript, flushSessionStorage, writeAgentMetadata } = await import('../utils/sessionStorage.js')
const { isLocalAgentTask, queuePendingMessageIfRunning } = await import('../tasks/LocalAgentTask/LocalAgentTask.js')
const { getInterruptedToolRun } = await import('../services/tools/interruptedToolRun.js')
const { getSessionId } = await import('../bootstrap/state.js')
if (verificationResume) {
  const { asAgentId } = await import('../types/ids.js')
  const agentId = asAgentId(recordedVerifierId)
  const transcriptPath = getAgentTranscriptPath(agentId)
  await mkdir(dirname(transcriptPath), { recursive: true })
  await writeFile(transcriptPath, JSON.stringify({
    type: 'user', uuid: crypto.randomUUID(), parentUuid: null, isSidechain: true,
    sessionId: getSessionId(), agentId, timestamp: new Date().toISOString(),
    message: { role: 'user', content: workerPrompt },
  }) + '\n')
  await writeAgentMetadata(agentId, {
    agentType: 'verification', originalToolNames: ['REPL', 'Read', 'Bash'],
  })
}
if (mode === 'fork') {
  // This checkout lacks the optional /fork command entry. Exercise the Agent
  // route with the same feature election without loading that command.
  const fork = await import('../tools/AgentTool/forkSubagent.js')
  mock.module('../tools/AgentTool/forkSubagent.js', () => ({ ...fork, isForkSubagentEnabled: () => true }))
}

let transcript: unknown[] = []
let state = getDefaultAppState()
state = {
  ...state, toolPermissionContext: {
    ...state.toolPermissionContext, mode: 'acceptEdits', alwaysAllowRules: { session: ['Agent', 'REPL', 'ResumeAgent'] },
    ...(!asynchronous ? { alwaysAskRules: { session: ['Read'] } } : {}),
  },
}
const workerFinished = Promise.withResolvers<void>()
const workerFrames: unknown[] = []
const permissionRequests: unknown[] = []
const setAppState = (update: (current: typeof state) => typeof state) => {
  state = update(state)
  if ((!resume || workerRequests.length >= 2) && Object.values(state.tasks).some(
    task => isLocalAgentTask(task) && task.status !== 'running' && task.status !== 'pending',
  )) workerFinished.resolve()
}
const session = createQueryEngineAppSession({
  cwd: process.cwd(), tools: [REPLTool, AgentTool, FileReadTool, FileWriteTool, ...(workerPoll ? [PollTool] : []), ...(resume || verificationResume ? [ResumeAgentTool] : [])], commands: [], mcpClients: [],
  agents: [{ ...EXPLORE_AGENT, model: 'inherit', tools: mode === 'async-direct' ? ['Read'] : ['REPL', 'Read', ...(workerPoll ? ['Poll'] : [])],
    ...(mode === 'remote' ? { isolation: 'remote' } : {}) }],
  codeModeHost: new CodeModeHost({ foregroundMs: 2000, backgroundMs: 10_000, runtimeMs: 2000 }),
  getAppState: () => state,
  setAppState,
  readFileCache: createFileStateCacheWithSizeLimit(20), customSystemPrompt: 'Run the isolated parent Script.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  recordTranscript: async messages => {
    transcript = JSON.parse(JSON.stringify(messages))
    return recordTranscript(messages)
  },
  publishSubagentFrame: frame => { workerFrames.push(frame) },
})
const controller = createQueryEngineSessionController(session)
const watchdog = setTimeout(() => {
  console.error(JSON.stringify({ mode, requests: requests.length, workerRequests: workerRequests.length,
    workerFrames, permissionRequests, tasks: state.tasks, abort: controller.getAbortState(),
    blocked: getInterruptedToolRun(getSessionId()).blocked }))
  process.exit(1)
}, 15_000)
controller.subscribe(event => {
  if (event.type !== 'permission.requested') return
  permissionRequests.push(event.request)
  if (mode === 'cancel') {
    void controller.abort('Stop the waiting Script.')
    return
  }
  setTimeout(() => controller.respondToPermissionRequest(event.request.requestId, {
    behavior: 'allow', updatedInput: event.request.request.input,
  }), 2300)
})
await controller.submit('Run the isolated Script Agent fixture.')
const finishedBeforeParent = workerRequests.length === 2
if (asynchronous || resume) {
  allowWorkerStart.resolve()
  if (workerPollInput) {
    await workerPollRequested.promise
    await Bun.sleep(100)
    const worker = Object.values(state.tasks).filter(isLocalAgentTask).find(task => task.status === 'running')
    if (!worker || !queuePendingMessageIfRunning(worker.id, workerInput, setAppState)) throw new Error('Worker input was not accepted')
  }
  const deadline = setTimeout(() => workerFinished.reject(new Error('Worker did not finish after parent launch receipt.')), 8000)
  try { await workerFinished.promise }
  finally { clearTimeout(deadline) }
}
await flushSessionStorage()
const records = (await readFile(getTranscriptPath(), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
await writeFile(join(root, 'evidence.json'), JSON.stringify({
  requests, workerRequests, workerToolNames, permissionRequests, workerFrames, transcript, finishedBeforeParent, workerInput,
  spawned: records.filter(row => row.type === 'subagent-spawned'),
  terminal: records.filter(row => row.type === 'subagent-terminal'),
  abort: controller.getAbortState(),
}))
clearTimeout(watchdog)
controller.dispose()
process.exit(0)
