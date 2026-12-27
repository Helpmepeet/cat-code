import { mock, spyOn } from 'bun:test'
import * as fsPromises from 'fs/promises'
import type { TaskState } from '../tasks/types.js'
import type { UUID } from 'node:crypto'
import { writeFile, readFile, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { mkdirSync } from 'node:fs'
import { YOLO_CLASSIFIER_TOOL_NAME } from '../utils/permissions/classifierShared.js'
const root = process.env.CODE_MODE_TEST_ROOT!
const workerArchive = process.env.CODE_MODE_TEST_SCENARIO === 'worker-background-archive'
const workerAncestry = process.env.CODE_MODE_TEST_SCENARIO === 'worker-background-ancestry'
const workerQuota = process.env.CODE_MODE_TEST_SCENARIO === 'worker-background-mid-run-quota'
const workerCheckpointRetry = process.env.CODE_MODE_TEST_SCENARIO === 'worker-background-checkpoint-retry'
const workerBackground = process.env.CODE_MODE_TEST_SCENARIO?.startsWith('worker-background')
const workerControlCall = workerAncestry || workerCheckpointRetry
const workerEquivalentPolicy = process.env.CODE_MODE_TEST_SCENARIO === 'worker-equivalent-policy'
const legacyWorker = process.env.CODE_MODE_TEST_SCENARIO === 'worker-legacy'
let workerSettled!: () => void
const workerSettlement = new Promise<void>(resolve => { workerSettled = resolve })
let archiveDelivered!: () => void
const archiveDelivery = new Promise<void>(resolve => { archiveDelivered = resolve })
let archivePath: string | undefined
let selectedDeliveries = 0
const workerPublishedAuditRows: string[] = []
const workerPublishedSelectedRows: string[] = []
let onArchiveFailure: (() => void) | undefined
let taskStateChanged = () => {}
let workerMidRunTasks: unknown
let workerMidRunReceipts: string[] | undefined
let failedCheckpoint: { delivery: string; fenced: boolean } | undefined
const codeModeTasks = () => Object.values(state.tasks as Record<string, TaskState>).filter(task => task.type === 'code_mode')
const waitForTaskState = async (predicate: () => boolean, limitMs: number) => {
  if (predicate()) return
  const ready = Promise.withResolvers<void>()
  taskStateChanged = () => { if (predicate()) ready.resolve() }
  const timer = setTimeout(ready.resolve, limitMs)
  try { await ready.promise } finally { clearTimeout(timer); taskStateChanged = () => {} }
}
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) throw new Error('Isolated worker fixture required')
let checkpointAttempts = 0
let failCheckpointSync = workerCheckpointRetry
const checkpointFailed = Promise.withResolvers<void>()
if (workerCheckpointRetry) {
  const open = fsPromises.open
  spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args)
    if (String(args[0]).includes('/subagents/agent-') && args[1] === 'r+') {
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        checkpointAttempts++
        if (!failCheckpointSync) return sync()
        checkpointFailed.resolve()
        throw new Error('isolated worker sidechain sync failure')
      }
    }
    return handle
  })
}
globalThis.fetch = (() => { throw new Error('Network forbidden') }) as unknown as typeof fetch
;(globalThis as any).MACRO = { VERSION: 'code-mode-worker-test' }
await writeFile(join(root, 'workspace', 'worker-source.txt'), 'model-visible-worker-read-marker\n')
const evidence = { classifiers: [] as any[], workerRequests: [] as any[], apiRequests: [] as any[], parentRequests: 0, transcript: [] as any[], workerOutput: '', tasks: {} as any, workerForbidden: null as string | null, workerAuditChain: [] as any[], workerActivityWasLive: false }
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: any) => {
    if (body.tool_choice?.name === YOLO_CLASSIFIER_TOOL_NAME) {
      evidence.classifiers.push(JSON.parse(JSON.stringify(body)))
      const first = evidence.classifiers.length % 2 === 1
      return Promise.resolve({ id: 'classifier-response', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'verdict', name: YOLO_CLASSIFIER_TOOL_NAME, input: first ? { shouldBlock: true } : { thinking: 'Isolated approved coding fixture', shouldBlock: false, reason: 'Allowed fixture' } }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 20, output_tokens: 12 } })
    }
    evidence.apiRequests.push({ system: JSON.stringify(body.system).slice(0, 256), messages: body.messages.map((message: any) => ({ role: message.role, content: JSON.stringify(message.content).slice(0, 1024) })) })
    const worker = body.messages.some((message: any) => message.role === 'user' && (typeof message.content === 'string'
      ? message.content.includes('Worker fixture:')
      : message.content.some((block: any) => block.type === 'text' && block.text.includes('Worker fixture:'))))
    const index = worker ? evidence.workerRequests.length : evidence.parentRequests++
    if (worker) evidence.workerRequests.push(JSON.parse(JSON.stringify(body)))
    const lastWorkerIndex = workerQuota ? 18 : workerBackground && !workerControlCall ? 1 : 2
    if (index > (worker ? lastWorkerIndex : 1)) throw new Error(`Unexpected ${worker ? 'worker' : 'parent'} request ${index}`)
    const launch = { name: 'Agent', input: {
      description: 'Read and test isolated worker',
      prompt: 'Worker fixture: read worker-source.txt, then run the ordinary worker command, and report.',
    } }
    const workerCommand = workerArchive || workerAncestry ? 'printf x >> worker-effects.txt; /bin/sleep 0.1' : 'printf worker-start > worker-start.txt; /bin/sleep 30; printf forbidden > worker-forbidden.txt'
    const workerCode = workerCheckpointRetry ? 'output("worker checkpoint retry result");' : `await tools.call({name:"Bash",input:{command:${JSON.stringify(workerCommand)},work_lifetime:"finite",run_in_background:false}}); output("worker background finished");`
    const workerRead = { name: 'Read', input: { file_path: join(root, 'workspace', 'worker-source.txt') } }
    const workerBash = { name: 'Bash', input: { command: 'printf ordinary-worker > worker.txt', work_lifetime: 'finite', run_in_background: false } }
    const throughScript = (call: typeof workerRead | typeof workerBash) => legacyWorker ? call : {
      name: 'REPL', input: { code: `(await tools.call(${JSON.stringify(call)})).content;`, description: `Run worker ${call.name}` },
    }
    const tool = worker && workerQuota ? index === 18 ? undefined : {
      name: 'REPL', input: index % 2 === 0
        ? { code: `output("worker-quota-result-${index / 2}");`, description: 'Publish worker result', run_in_background: true }
        : { code: `output("worker-quota-control-${(index - 1) / 2}");`, description: 'Advance worker query' },
    } : worker && workerEquivalentPolicy ? index < 2
      ? { name: 'REPL', input: { code: `output("worker-policy-cell-${index}");`, description: 'Test stable permission policy' } } : undefined
      : worker ? workerBackground
      ? index === 0 ? { name: 'REPL', input: { code: workerCode, description: 'Owned worker background script', run_in_background: true } } :
        workerControlCall && index === 1 ? throughScript(workerRead) : undefined
      : index === 0 ? throughScript(workerRead) : index === 1 ? throughScript(workerBash) : undefined
      : index === 0 ? launch : undefined
    const id = `${worker ? 'worker' : 'parent'}-${index}`
    const stream = Object.assign((async function* () {
      if (workerQuota && worker) {
        if (index % 2 === 1) await waitForTaskState(() => codeModeTasks().filter(task => task.settled).length >= (index + 1) / 2, 1_500)
        if (index === 16) {
          await waitForTaskState(() => codeModeTasks().every(task => task.delivery === 'delivered'), 1_500)
          workerMidRunTasks = structuredClone(codeModeTasks())
          const { getAgentTranscriptPath } = await import('../utils/sessionStorage.js')
          const saved = await readFile(getAgentTranscriptPath(codeModeTasks()[0]!.owner.agentId!), 'utf8')
          workerMidRunReceipts = saved.split('\n').filter(Boolean).map(line => JSON.parse(line))
            .filter(isSelectedReceipt).map(row => row.uuid)
        }
      } else if ((workerArchive || workerControlCall) && worker && index === 1) await workerSettlement
      else if (workerBackground && worker && index === 1) {
        const started = join(process.cwd(), 'worker-start.txt')
        while (!await Bun.file(started).exists()) await Bun.sleep(20)
      }
      yield { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      yield { type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', id, name: tool.name, input: {} } : { type: 'text', text: '' } }
      yield { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text: 'Worker fixture finished.' } }
      yield { type: 'content_block_stop', index: 0 }
      yield { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
      if (workerCheckpointRetry && worker && index === 2) {
        await checkpointFailed.promise
        const { getInterruptedToolRun } = await import('../services/tools/interruptedToolRun.js')
        const owner = codeModeTasks()[0]!.owner
        const interrupted = getInterruptedToolRun(owner.sessionId, owner.agentId)
        await new Promise<void>(resolve => {
          const check = () => { if (interrupted.waitingForRetry) { unsubscribe(); resolve() } }
          const unsubscribe = interrupted.subscribe(check)
          check()
        })
        failedCheckpoint = { delivery: codeModeTasks()[0]!.delivery, fenced: session.hasUnresolvedToolEffects() }
        failCheckpointSync = false
        session.retryInterruptedToolReceipts()
        await archiveDelivery
      }
      yield { type: 'message_stop' }
    })(), { controller: new AbortController() })
    return { withResponse: async () => ({ data: stream, request_id: id, response: new Response('', { status: 200 }) }) }
  } } } }),
}))
const { enableConfigs } = await import('../utils/config.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { AgentTool } = await import('../tools/AgentTool/AgentTool.js')
const { GENERAL_PURPOSE_AGENT } = await import('../tools/AgentTool/built-in/generalPurposeAgent.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
enableConfigs()
if (legacyWorker) {
  const { getSessionId, switchSession } = await import('../bootstrap/state.js')
  switchSession(getSessionId())
}
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: { ...state.toolPermissionContext,
  mode: workerEquivalentPolicy ? 'default' : 'auto', isAutoModeAvailable: true,
  ...(workerEquivalentPolicy ? { alwaysAllowRules: { session: ['Agent'] } } : {}),
} }
const workerDefinition = workerEquivalentPolicy ? { ...GENERAL_PURPOSE_AGENT, permissionMode: 'default' as const } : GENERAL_PURPOSE_AGENT
const session = createQueryEngineAppSession({
  cwd: process.cwd(), tools: [REPLTool, BashTool, FileReadTool, AgentTool], commands: [], mcpClients: [], agents: [workerDefinition],
  getAppState: () => state, setAppState: update => {
    state = update(state)
    taskStateChanged()
    if (Object.values(state.tasks).some((task: any) => task.type === 'code_mode' && task.settled)) workerSettled()
    if (Object.values(state.tasks).some((task: any) => task.type === 'code_mode' && task.delivery === 'failed')) onArchiveFailure?.()
    if (Object.values(state.tasks).some((task: any) => task.type === 'code_mode' && task.delivery === 'delivered')) archiveDelivered()
  },
  publishSubagentFrame: frame => {
    if (workerArchive && frame.type === 'user' && (frame.tool_use_result as any)?.kind === 'code-mode' &&
        (frame.tool_use_result as any)?.status === 'completed') {
      selectedDeliveries++
      if (!archivePath) {
        archivePath = (Object.values(state.tasks).find((task: any) => task.type === 'code_mode') as any).outputFile
        mkdirSync(archivePath!, { recursive: true })
      }
    }
    if (frame.type === 'assistant' || frame.type === 'user') {
      if ('code_mode' in frame && frame.code_mode) {
        workerPublishedAuditRows.push(frame.uuid)
        if (codeModeTasks().some(task => !task.settled)) evidence.workerActivityWasLive = true
      }
      if (frame.type === 'user' && (frame.tool_use_result as any)?.kind === 'code-mode' &&
          typeof frame.message.content === 'string' && frame.message.content.includes('<background-code-mode-data>')) {
        workerPublishedSelectedRows.push(frame.uuid)
      }
    }
  },
  readFileCache: createFileStateCacheWithSizeLimit(20), customSystemPrompt: 'Run the isolated parent script.', userSpecifiedModel: 'claude-sonnet-4-5',
  recordTranscript: async messages => { evidence.transcript = JSON.parse(JSON.stringify(messages)); return null },
})
const controller = createQueryEngineSessionController(session)
await controller.submit('Run the parent script. Parent-only conversation marker.')
let failedWorkerArchive: unknown
if (workerArchive) {
  await new Promise<void>(resolve => {
    onArchiveFailure = resolve
    if (Object.values(state.tasks).some((task: any) => task.type === 'code_mode' && task.delivery === 'failed')) resolve()
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  failedWorkerArchive = structuredClone(Object.values(state.tasks).find((task: any) => task.type === 'code_mode'))
  await rmdir(archivePath!)
  session.retryInterruptedToolReceipts()
  await archiveDelivery
  await new Promise<void>(resolve => setImmediate(resolve))
}
evidence.workerOutput = await readFile(join(root, 'workspace', 'worker.txt'), 'utf8').catch(() => '')
evidence.tasks = state.tasks
evidence.workerForbidden = await readFile(join(root, 'workspace', 'worker-forbidden.txt'), 'utf8').catch(() => null)
function isSelectedReceipt(row: any): boolean {
  return !!row.codeModeReceipt && typeof row.message.content === 'string' && row.message.content.includes('<background-code-mode-data>')
}
function withoutFinalAssistantMetadata(row: any) {
  const { usage, stop_reason, stop_sequence, ...message } = row.message
  return { ...row, message }
}
let workerDuplicateRows: number | undefined
const workerFinalizedRows: Array<{ stopReason?: string | null; outputTokens?: number }> = []
let workerChainHitCycle: boolean | undefined
let recoveredLegacyWorkerLaunch: boolean | undefined
if (workerBackground) {
  const task = Object.values(state.tasks).find((task: any) => task.type === 'code_mode') as any
  const storage = await import('../utils/sessionStorage.js')
  const path = storage.getAgentTranscriptPath(task.owner.agentId)
  await storage.flushSessionStorage()
  const archived = await readFile(path, 'utf8')
  const rows = archived.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.isSidechain && row.agentId === task.owner.agentId && row.uuid)
  const byId = new Map<string, any>()
  const finalizedIds: UUID[] = []
  workerDuplicateRows = 0
  for (const row of rows) {
    const earlier = byId.get(row.uuid)
    if (earlier) {
      // A sync can flush the assistant before the provider adds its final metadata.
      if (earlier.type === 'assistant' && row.type === 'assistant' &&
          earlier.message.stop_reason == null && row.message.stop_reason != null &&
          isDeepStrictEqual(withoutFinalAssistantMetadata(earlier), withoutFinalAssistantMetadata(row))) {
        finalizedIds.push(row.uuid)
      } else {
        workerDuplicateRows++
      }
    }
    byId.set(row.uuid, row)
  }
  if (workerCheckpointRetry) {
    const loaded = await storage.loadTranscriptFile(path, { keepAllLeaves: true, strict: true })
    for (const uuid of finalizedIds) {
      const row = loaded.messages.get(uuid)
      if (row?.type === 'assistant') workerFinalizedRows.push({
        stopReason: row.message.stop_reason,
        outputTokens: row.message.usage?.output_tokens,
      })
    }
  }
  let cursor = rows.at(-1)?.uuid
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    const row = byId.get(cursor)
    if (!row) break
    evidence.workerAuditChain.push(row)
    cursor = row.parentUuid
  }
  workerChainHitCycle = Boolean(cursor && seen.has(cursor))
  if (workerAncestry && !workerChainHitCycle) {
    const tip = rows.at(-1)!.uuid
    const duplicate = rows.find(row => row.type === 'assistant' && row.codeMode)
    const legacy = join(root, 'legacy-worker.jsonl')
    await writeFile(legacy, archived + JSON.stringify({ ...duplicate, parentUuid: tip }) + '\n')
    const loaded = await storage.loadTranscriptFile(legacy, { keepAllLeaves: true, strict: true })
    const chain = storage.buildConversationChain(loaded.messages, loaded.messages.get(tip)!)
    recoveredLegacyWorkerLaunch = chain.some(row => row.type === 'assistant' &&
      row.message.content.some(block => block.type === 'tool_use' && block.id === 'worker-0'))
  }
}
await writeFile(join(root, 'evidence.json'), JSON.stringify({
  ...evidence, failedWorkerArchive, selectedDeliveries, workerDuplicateRows, workerChainHitCycle, recoveredLegacyWorkerLaunch, workerMidRunTasks,
  workerMidRunReceipts, failedCheckpoint, checkpointAttempts, workerPublishedAuditRows, workerPublishedSelectedRows, workerFinalizedRows,
  workerEffects: await readFile(join(root, 'workspace', 'worker-effects.txt'), 'utf8').catch(() => null),
}))
session.dispose?.()
