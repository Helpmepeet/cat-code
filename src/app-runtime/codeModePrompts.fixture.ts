import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'

const root = process.env.HOME
if (!root || process.cwd() !== join(root, 'workspace') || process.env.CLAUDE_CONFIG_DIR !== join(root, 'config')) {
  throw new Error('Isolated Script prompt fixture required')
}
const gpt = process.env.CLAUDE_CODE_USE_OPENAI === '1'
const model = process.env.ANTHROPIC_MODEL!
const endpoint = gpt ? 'https://chatgpt.com/backend-api/codex/responses' : 'https://code-mode.invalid/v1/messages'
const roles = ['general-purpose', 'Explore', 'read-script', 'fixed-list', 'background-build']
const file = join(process.cwd(), 'source.txt')
await writeFile(file, 'read-only-fixture-source')
await Promise.all([mkdir('src'), mkdir('test')])
const definition = 'export function retryPolicy() { return { maxAttempts: 3 } }\n'
await writeFile('src/retry.ts', definition)
await writeFile('src/consumer with spaces.ts', 'const retry = retryPolicy()\n')
await writeFile('test/retry.test.ts', [
  'import { test, expect } from "bun:test"',
  'import { retryPolicy } from "../src/retry"',
  'test("checks the edited policy", () => expect(retryPolicy().maxAttempts).toBe(5))',
].join('\n'))
// A finite build with a deliberate failure proves that collecting the task
// preserves its exit status and that the example launches the command once.
await writeFile('package.json', JSON.stringify({ scripts: { build: [
  'printf x >> build-effects.txt',
  'n=0',
  'while [ ! -f release-build ] && [ "$n" -lt 350 ]; do sleep 0.02; n=$((n + 1)); done',
  '[ -f release-build ] || exit 8',
  'printf y >> build-effects.txt',
  'exit 7',
].join('; ') } }))
const edits: string[] = []
let workerDirectResult: string | undefined
const requests: { role: string; parent: string | undefined; phase: number; system: string; tools: unknown[]; messages: unknown[] }[] = []
const unexpectedRequests: string[] = []
const counts = new Map<string, number>()

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input)
  const method = input instanceof Request ? input.method : init?.method
  if (gpt && method === 'GET' && url.href === 'https://chatgpt.com/backend-api/wham/usage') {
    return Response.json({ rate_limit: { allowed: true, primary_window: { used_percent: 0 } } })
  }
  if (url.origin + url.pathname !== endpoint) {
    unexpectedRequests.push(url.href)
    throw new Error('Unexpected Script prompt fixture request')
  }
  const body = JSON.parse(input instanceof Request ? await input.text() : String(init?.body))
  const messages = body.messages ?? body.input
  const userText = (messages as { role?: string; content?: unknown }[])
    .filter(message => message.role === 'user').map(message => JSON.stringify(message.content)).join('\n')
  const worker = [...userText.matchAll(/Fixture worker request for (general-purpose|Explore|read-script|fixed-list)/g)].at(-1)?.[1]
  const parent = [...userText.matchAll(/Fixture parent request for (general-purpose|Explore|read-script|fixed-list|background-build)/g)].at(-1)?.[1]
  const role = worker ?? 'main'
  const key = worker ?? `main:${parent}`
  const phase = counts.get(key) ?? 0
  counts.set(key, phase + 1)
  requests.push({
    role, parent, phase, messages, tools: body.tools,
    system: JSON.stringify(gpt ? [body.instructions, messages.filter((message: { role?: string }) => message.role === 'developer')] : body.system),
  })
  const id = `prompt-fixture-${requests.length}`
  const launch = (type: string) => ({
    description: 'Check worker tool routing', prompt: `Fixture worker request for ${type}`, subagent_type: type,
  })
  const denialCheck = `
    const text = await file(${JSON.stringify(file)}).text();
    const requests = [
      { name:"Write", input:{ file_path:${JSON.stringify(join(process.cwd(), 'forbidden.txt'))}, content:"unexpected" } },
      { name:"Edit", input:{ file_path:${JSON.stringify(file)}, old_string:"read-only-fixture-source", new_string:"unexpected" } },
      { name:"apply_patch", input:{ patch:"*** Begin Patch\\n*** Add File: forbidden-patch.txt\\n+unexpected\\n*** End Patch" } }
    ];
    const reasons = [];
    for (const request of requests) {
      try { await tools.call(request); } catch (error) { reasons.push(error.message); }
    }
    output({ read: text, reasons, sh: typeof sh, shell: typeof $, edit: typeof edit, write: typeof write });
  `
  const example = body.tools.find((tool: { name: string }) => tool.name === 'REPL')?.description
    ?.match(/```js\n([\s\S]*?)\n```/)?.[1]
  const runExample = { name: 'REPL', input: { code: example, description: 'Run the example from this worker’s actual request' } }
  const restricted = worker === 'Explore' || worker === 'read-script'
  const write = (path: string) => ({ name: 'Write', input: { file_path: join(process.cwd(), path), content: 'direct write' } })
  let invocation
  if (!worker && parent && phase === 0 && parent !== 'background-build') invocation = { name: 'Agent', input: launch(parent) }
  if (!worker && parent === 'general-purpose' && phase === 1) invocation = gpt
    ? { name: 'apply_patch', input: { input: '*** Begin Patch\n*** Add File: direct-main.txt\n+direct patch\n*** End Patch' } }
    : write('direct-main.txt')
  if (!worker && parent === 'general-purpose' && phase === 2) invocation = write('denied-edit.txt')
  if (!worker && parent === 'background-build') {
    if (phase === 0) {
      const description = body.tools.find((tool: { name: string }) => tool.name === 'REPL')?.description ?? ''
      const examples = [...description.matchAll(/```js\n([\s\S]*?)\n```/g)]
      const backgroundExample = examples.find(match => match[1].includes('work_lifetime: "finite"'))?.[1]
      if (!backgroundExample) throw new Error('Missing finite background Bash example in provider request')
      invocation = { name: 'REPL', input: { code: backgroundExample, description: 'Run the actual finite build example' } }
    } else if (phase === 1) {
      const deadline = Date.now() + 5000
      while (!(await Bun.file('build-effects.txt').exists())) {
        if (Date.now() > deadline) throw new Error('Build example did not start')
        await Bun.sleep(20)
      }
      invocation = { name: 'REPL', input: { code: 'output(await file("build-effects.txt").text())', description: 'Inspect a file while the build runs' } }
    } else if (phase === 2) {
      await writeFile('release-build', '')
      invocation = { name: 'Poll', input: {} }
    } else if (phase === 3) {
      invocation = { name: 'REPL', input: {
        code: 'output(await TaskOutput({task_id:build.backgroundTaskId,block:false}))',
        description: 'Collect the finite build result by its task ID',
      } }
    }
  }
  if (worker === 'fixed-list' && phase === 0) invocation = write('fixed-list.txt')
  if (restricted && phase === 0) invocation = { name: 'REPL', input: { code: denialCheck, description: 'Inspect read-only grant in Script' } }
  if (restricted && phase === 1) invocation = runExample
  if (worker === 'general-purpose') {
    if (phase > 0 && phase <= 3) edits.push(await readFile('src/retry.ts', 'utf8'))
    if (phase === 1) {
      await writeFile('src/retry.ts', definition)
      await writeFile('src/second.ts', definition)
    } else if (phase === 2) {
      await writeFile('src/retry.ts', '// no definition\n')
      await writeFile('src/second.ts', '// no definition\n')
    } else if (phase === 3) await writeFile('src/retry.ts', definition)
    if (phase < 3) invocation = runExample
    if (phase === 3) invocation = gpt ? write('direct-worker.txt') : {
      name: 'Edit', input: { file_path: join(process.cwd(), 'src/retry.ts'), old_string: 'maxAttempts: 3', new_string: 'maxAttempts: 99' },
    }
    if (phase === 4) {
      workerDirectResult = await readFile(gpt ? 'direct-worker.txt' : 'src/retry.ts', 'utf8').catch(() => undefined)
      if (!gpt) await writeFile('src/retry.ts', definition)
      invocation = write('direct-worker-second.txt')
    }
  }
  if ((invocation === runExample && !example) || phase > 5 || (!worker && !parent)) {
    throw new Error(`Unexpected request ${key} ${phase}`)
  }

  const events: Record<string, unknown>[] = []
  if (gpt) {
    if (invocation) {
      const item = { id, type: 'function_call', call_id: id, name: invocation.name }
      const args = JSON.stringify(invocation.input)
      events.push(
        { type: 'response.output_item.added', item: { ...item, arguments: '' }, output_index: 0 },
        { type: 'response.function_call_arguments.delta', item_id: id, delta: args },
        { type: 'response.function_call_arguments.done', item_id: id, arguments: args },
        { type: 'response.output_item.done', item: { ...item, arguments: args }, output_index: 0 },
      )
    } else events.push({ type: 'response.output_text.delta', delta: 'Fixture finished.' })
    events.push({ type: 'response.completed', response: { usage: { input_tokens: 40, output_tokens: 8 } } })
  } else {
    events.push(
      { type: 'message_start', message: {
        id, model, type: 'message', role: 'assistant', content: [], stop_reason: null,
        stop_sequence: null, usage: { input_tokens: 40, output_tokens: 0 },
      } },
      { type: 'content_block_start', index: 0, content_block: invocation ?
        { type: 'tool_use', id, name: invocation.name, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: invocation ?
        { type: 'input_json_delta', partial_json: JSON.stringify(invocation.input) } : { type: 'text_delta', text: 'Fixture finished.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: invocation ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 8 } },
      { type: 'message_stop' },
    )
  }
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream', 'request-id': id },
  })
}, { preconnect: () => { throw new Error('Network preconnect forbidden') } })

Object.assign(globalThis, { MACRO: { VERSION: 'script-prompt-fixture' } })
const { enableConfigs, saveGlobalConfig } = await import('../utils/config.js')
const { getSessionId, switchSession } = await import('../bootstrap/state.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { FileEditTool } = await import('../tools/FileEditTool/FileEditTool.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { PollTool } = await import('../tools/PollTool/PollTool.js')
const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
const { AgentTool } = await import('../tools/AgentTool/AgentTool.js')
const { GENERAL_PURPOSE_AGENT } = await import('../tools/AgentTool/built-in/generalPurposeAgent.js')
const { EXPLORE_AGENT } = await import('../tools/AgentTool/built-in/exploreAgent.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')

enableConfigs()
if (gpt) {
  const { _getConversationIdForRequestForTest, _markStickyHttpFallbackForTest } = await import('../services/api/codex-fetch-adapter.js')
  const { _setWebSocketFactoryForTest } = await import('../services/api/codex-websocket-transport.js')
  _setWebSocketFactoryForTest((_url, options) => {
    _markStickyHttpFallbackForTest(String(options?.headers?.session_id), 'fixture')
    throw new Error('Synthetic transport unavailable. Use intercepted HTTP.')
  })
  _markStickyHttpFallbackForTest(_getConversationIdForRequestForTest('fixture-account', model), 'fixture')
  if (!saveGlobalConfig(config => ({ ...config, codexOAuth: {
    accessToken: 'fixture-access-token', refreshToken: 'fixture-refresh-token', accountId: 'fixture-account',
    credentialGeneration: 0, expiresAt: Date.now() + 86_400_000,
  } }))) throw new Error('Could not seed the isolated Codex credential')
}
switchSession(getSessionId(), null, { fresh: true })
const fixed: AgentDefinition = {
  agentType: 'fixed-list', source: 'projectSettings', whenToUse: 'Exercise a fixed tool list.',
  tools: ['Read', 'Write'], getSystemPrompt: () => 'Fixture with direct Read and Write.',
}
const readScript: AgentDefinition = {
  agentType: 'read-script', source: 'projectSettings', whenToUse: 'Exercise Script with Read only.',
  tools: ['REPL', 'Read'], getSystemPrompt: () => 'Read-only fixture using Script.',
}
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: { ...state.toolPermissionContext, mode: 'bypassPermissions',
  isBypassPermissionsModeAvailable: true, alwaysDenyRules: { session: ['Edit(denied-edit.txt)'] },
} }
const session = createQueryEngineAppSession({
  cwd: process.cwd(), tools: [REPLTool, PollTool, BashTool, FileReadTool, FileEditTool, FileWriteTool, AgentTool, TaskOutputTool],
  agents: [GENERAL_PURPOSE_AGENT, EXPLORE_AGENT, readScript, fixed], commands: [], mcpClients: [],
  getAppState: () => state, setAppState: update => { state = update(state) },
  readFileCache: createFileStateCacheWithSizeLimit(10), recordTranscript: async () => null,
  userSpecifiedModel: model,
})
try {
  for (const role of roles) {
    const frames = await Array.fromAsync(session.submitMessage(`Fixture parent request for ${role}`))
    const result = frames.at(-1)
    if (result?.type !== 'result' || result.subtype !== 'success' || unexpectedRequests.length) {
      throw new Error(JSON.stringify({ unexpectedRequests, result }))
    }
  }
  await writeFile(join(root, 'evidence.json'), JSON.stringify({
    requests, edits, file: await readFile(file, 'utf8'),
    fixedWrite: await readFile('fixed-list.txt', 'utf8').catch(() => null),
    mainDirectResult: await readFile('direct-main.txt', 'utf8').catch(() => null),
    workerDirectResult, workerSecondWrite: await readFile('direct-worker-second.txt', 'utf8').catch(() => null),
    deniedWrite: await Bun.file('denied-edit.txt').exists(), buildEffects: await readFile('build-effects.txt', 'utf8'),
    forbidden: await Bun.file('forbidden.txt').exists() || await Bun.file('forbidden-patch.txt').exists(),
  }))
} finally { session.dispose?.() }
