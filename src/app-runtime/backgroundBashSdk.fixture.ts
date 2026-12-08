import { mock } from 'bun:test'
import type { MessageParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const home = process.env.HOME
if (!home || process.env.CLAUDE_CONFIG_DIR !== join(home, 'config') || process.cwd() !== join(home, 'workspace')) {
  throw new Error('Isolated background Bash fixture required')
}
const [strategy, exitCode] = Bun.argv.slice(2)
if (!['detached', 'wait'].includes(strategy ?? '') || (exitCode !== '0' && exitCode !== '19')) {
  throw new Error('Unexpected background Bash fixture case')
}
const wait = strategy === 'wait'
const model = 'claude-sonnet-4-5'
const description = 'Run the isolated check'
const outputMarker = 'fixture-shell-output'
const firstAnswer = 'The check is running.'
const finalAnswer = 'The check has finished.'
const requests: MessageParam[][] = []
const taskStarted = Promise.withResolvers<string>()
let taskId: string | undefined

function refuseNetwork(): never { throw new Error('Network forbidden in background Bash fixture') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'background-bash-sdk-fixture' } })

mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: refuseNetwork,
  getAnthropicClient: async () => ({ beta: { messages: { create(body: { stream: boolean; messages: MessageParam[] }) {
    const round = requests.length
    if (!body.stream || round > 2) throw new Error('Unexpected provider request')
    requests.push(body.messages)
    const id = `fixture-response-${round}`
    const stream = Object.assign((async function* () {
      let call: { name: string; input: Record<string, unknown> } | undefined
      if (round === 0) {
        call = { name: 'Bash', input: {
          command: `while [ ! -f .release-check ]; do sleep 0.05; done; printf '%s\\n' '${outputMarker}'; exit ${exitCode}`,
          description, run_in_background: true, timeout: 8000,
        } }
      } else if (round === 1 && wait) {
        call = { name: 'TaskOutput', input: { task_id: await taskStarted.promise, block: true, timeout: 8000 } }
      }
      yield { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      yield { type: 'content_block_start', index: 0, content_block: call
        ? { type: 'tool_use', id: `tool-${round}`, name: call.name, input: {} }
        : { type: 'text', text: '' } }
      yield { type: 'content_block_delta', index: 0, delta: call
        ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) }
        : { type: 'text_delta', text: round === 1 ? firstAnswer : finalAnswer } }
      yield { type: 'content_block_stop', index: 0 }
      yield { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } }
      yield { type: 'message_stop' }
    })(), { controller: new AbortController() })
    return { withResponse: async () => ({ data: stream, request_id: id, response: new Response('') }) }
  } } } }),
}))

const { getSessionId, setIsInteractive } = await import('../bootstrap/state.js')
const { runHeadlessStreaming } = await import('../cli/print.js')
const { StructuredIO } = await import('../cli/structuredIO.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
const { enableConfigs } = await import('../utils/config.js')
const { hasPermissionsToUseTool } = await import('../utils/permissions/permissions.js')
enableConfigs()
setIsInteractive(false)
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: { ...state.toolPermissionContext, mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true } }

const clientDone = Promise.withResolvers<void>()
const input = new StructuredIO((async function* () {
  yield JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), session_id: getSessionId(), parent_tool_use_id: null,
    message: { role: 'user', content: 'Run the isolated check.' } }) + '\n'
  await clientDone.promise
})(), false)
const frames: { type: string; subtype: string; task_id?: string; status?: string; summary?: string; output_file?: string; answer?: string }[] = []
for await (const frame of runHeadlessStreaming(input, [], [], [BashTool, TaskOutputTool], [], hasPermissionsToUseTool, {},
  () => state, update => { state = update(state) }, [], {
    verbose: true, jsonSchema: undefined, permissionPromptToolName: undefined, allowedTools: undefined,
    thinkingConfig: { type: 'disabled' }, maxTurns: undefined, maxBudgetUsd: undefined, taskBudget: undefined,
    systemPrompt: 'Run the isolated background Bash SDK fixture.', appendSystemPrompt: undefined,
    userSpecifiedModel: model, fallbackModel: undefined,
  }, { kind: 'none' })) {
  if (frame.type === 'system' && frame.subtype === 'task_started') {
    taskId = frame.task_id
    taskStarted.resolve(taskId)
    frames.push({ type: frame.type, subtype: frame.subtype, task_id: frame.task_id })
  } else if (frame.type === 'system' && frame.subtype === 'task_notification') {
    frames.push({ type: frame.type, subtype: frame.subtype, task_id: frame.task_id,
      status: frame.status, summary: frame.summary, output_file: frame.output_file })
  } else if (wait && frame.type === 'assistant' && frame.message.content.some(block =>
    typeof block === 'object' && block !== null &&
    'type' in block && block.type === 'tool_use' && 'name' in block && block.name === 'TaskOutput',
  )) {
    await writeFile('.release-check', '')
  } else if (frame.type === 'result') {
    const answer = frame.subtype === 'success' ? frame.result : undefined
    frames.push({ type: frame.type, subtype: frame.subtype, answer })
    if (!wait && answer === firstAnswer) await writeFile('.release-check', '')
    else clientDone.resolve()
  }
}

const task = taskId ? state.tasks[taskId] : undefined
const actualExit = task?.type === 'local_bash' ? task.result?.code : undefined
const finalBlocks = requests[2]?.flatMap(message => typeof message.content === 'string' ? [] : message.content) ?? []
const taskOutput = finalBlocks.find(block => block.type === 'tool_result' && block.tool_use_id === 'tool-1')
const notificationText = finalBlocks.flatMap(block => {
  if (block.type === 'text') return block.text
  if (block.type === 'tool_result' && typeof block.content === 'string') return block.content
  return []
}).join('\n')
await writeFile(join(home, 'evidence.json'), JSON.stringify({ frames, actualExit, taskOutput, notificationText }))
await (await import('../utils/transcriptLease.js')).releaseActiveTranscriptLease()
process.exit(0)
