import { mock, spyOn } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = process.env.CODE_MODE_TEST_ROOT!
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) throw new Error('Isolated fixture required')
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-grep-test' } })
const scopedInstructions = process.env.CODE_MODE_TEST_SCOPED_INSTRUCTIONS === '1'
await mkdir('nested')
await writeFile('nested/input.txt', 'first second third\n')
if (scopedInstructions) await writeFile('nested/CLAUDE.md', 'GREP-NESTED-INSTRUCTION: Keep search output concise.')

const code = `
const grep = (pattern, path) => tools.call({name:'Grep', input:{pattern, ...(path === undefined ? {} : {path})}});
const write = () => tools.call({name:'Write',input:{file_path:'created.txt',content:'after-write-marker'}});
${scopedInstructions ? `await Promise.all([grep('first', 'nested'), write()]);` : `
const group = await Promise.all([grep('first'), grep('second', '.'), grep('third'), grep('first', 'nested'), write(), grep('after-write-marker')]);
output(group.map(result => result.data.filenames ?? []));`}
`
const requests: unknown[] = []
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: { messages: unknown }) => {
    const index = requests.length
    requests.push(body.messages)
    if (index > 1) throw new Error('Unexpected provider request')
    const stream = Object.assign((async function* () {
      yield { type: 'message_start', message: { id: `response-${index}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      yield { type: 'content_block_start', index: 0, content_block: index === 0 ? { type: 'tool_use', id: 'cell', name: 'REPL', input: {} } : { type: 'text', text: '' } }
      yield { type: 'content_block_delta', index: 0, delta: index === 0 ? { type: 'input_json_delta', partial_json: JSON.stringify({ code, description: 'Search isolated files' }) } : { type: 'text_delta', text: 'Finished.' } }
      yield { type: 'content_block_stop', index: 0 }
      yield { type: 'message_delta', delta: { stop_reason: index === 0 ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
      yield { type: 'message_stop' }
    })(), { controller: new AbortController() })
    return { withResponse: async () => ({ data: stream, request_id: `request-${index}`, response: new Response('', { status: 200 }) }) }
  } } } }),
}))
const { enableConfigs } = await import('../utils/config.js')
enableConfigs()
const grepModule = await import('../utils/ripgrep.js')
const ripGrep = grepModule.ripGrep
const entered = Promise.withResolvers<void>()
const trace: string[] = []
let peak = 0
let active = 0
spyOn(grepModule, 'ripGrep').mockImplementation(async (...args) => {
  const pattern = ['first', 'second', 'third', 'after-write-marker'].find(value => args[0].includes(value))
  if (!pattern) return ripGrep(...args)
  const label = args[1] === process.cwd() ? pattern : `${pattern}:nested`
  trace.push(`start:${label}`)
  peak = Math.max(peak, ++active)
  if (active === 2) entered.resolve()
  try {
    if (!scopedInstructions && (label === 'first' || label === 'second')) {
      const timer = setTimeout(() => entered.reject(new Error('Grep calls did not overlap')), 3000)
      try { await entered.promise } finally { clearTimeout(timer) }
    }
    return await ripGrep(...args)
  } finally {
    active--
    trace.push(`end:${label}`)
  }
})
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const { GrepTool } = await import('../tools/GrepTool/GrepTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
let transcript: unknown[] = []
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: { ...state.toolPermissionContext, mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true } }
const session = createQueryEngineAppSession({
  cwd: process.cwd(), tools: [REPLTool, GrepTool, FileWriteTool], commands: [], mcpClients: [], agents: [],
  getAppState: () => state, setAppState: update => { state = update(state) },
  readFileCache: createFileStateCacheWithSizeLimit(20), customSystemPrompt: 'Run the requested isolated script.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  recordTranscript: async messages => { transcript = JSON.parse(JSON.stringify(messages)); return null },
})
const controller = createQueryEngineSessionController(session)
await controller.submit('Run the isolated Grep fixture.')
await writeFile(join(root, 'evidence.json'), JSON.stringify({ trace, peak, transcript, requests }))
process.exit(0)
