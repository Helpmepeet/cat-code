import { mock } from 'bun:test'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { initializeDesktopShellEnvironment } from '../../app/sidecar/packagedEnvironment.js'
import { installDesktopShellLocale } from '../utils/shell/characterLocale.js'

const root = process.env.CODE_MODE_SHELL_TEST_ROOT
const code = process.env.CODE_MODE_SHELL_TEST_SOURCE
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace') || !code) {
  throw new Error('Isolated Script shell fixture required')
}
if (process.env.CODE_MODE_SHELL_TEST_DESKTOP_LOCALE === '1') {
  installDesktopShellLocale(await initializeDesktopShellEnvironment(process.env))
}
const cells = code.split('\n// fixture-next-cell\n')
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-shell-text-test' } })

let requests = 0
const sentImages: number[] = []
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: { messages: unknown[] }) => {
    const index = requests++
    sentImages.push(JSON.stringify(body.messages).match(/"type":"image","source":/g)?.length ?? 0)
    if (index > cells.length) throw new Error('Unexpected provider request')
    const source = cells[index]
    const stream = Object.assign((async function* () {
      yield { type: 'message_start', message: { id: 'fixture-' + index, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      yield { type: 'content_block_start', index: 0, content_block: source !== undefined ? { type: 'tool_use', id: 'shell-text-cell-' + index, name: 'REPL', input: {} } : { type: 'text', text: '' } }
      yield { type: 'content_block_delta', index: 0, delta: source !== undefined ? { type: 'input_json_delta', partial_json: JSON.stringify({ code: source, description: 'Run isolated shell text fixture' }) } : { type: 'text_delta', text: 'Finished.' } }
      yield { type: 'content_block_stop', index: 0 }
      yield { type: 'message_delta', delta: { stop_reason: source !== undefined ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
      yield { type: 'message_stop' }
    })(), { controller: new AbortController() })
    return { withResponse: async () => ({ data: stream, request_id: 'fixture-' + index, response: new Response('', { status: 200 }) }) }
  } } } }),
}))
const { enableConfigs } = await import('../utils/config.js')
enableConfigs()
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')

let transcript: readonly unknown[] = []
let state = getDefaultAppState()
state = {
  ...state,
  toolPermissionContext: { ...state.toolPermissionContext, mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true },
}
function getFixtureAppState() {
  if (existsSync(join(process.cwd(), 'fixture-revoke-cat.txt'))) {
    state = {
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { session: ['Bash(cat:*)'] },
      },
    }
  }
  return state
}
const session = createQueryEngineAppSession({
  cwd: process.cwd(),
  tools: [REPLTool, BashTool, TaskOutputTool, ...(existsSync(join(root, 'config', 'fixture-grant-read')) ? [FileReadTool] : [])],
  commands: [], mcpClients: [], agents: [],
  getAppState: getFixtureAppState, setAppState: update => { state = update(state) },
  readFileCache: createFileStateCacheWithSizeLimit(20), customSystemPrompt: 'Run the requested isolated script.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  recordTranscript: async messages => { transcript = JSON.parse(JSON.stringify(messages)); return null },
})
await createQueryEngineSessionController(session).submit('Run the isolated shell text fixture.')
await writeFile(join(root, 'evidence.json'), JSON.stringify(transcript))
await writeFile(join(root, 'images.json'), JSON.stringify(sentImages))
process.exit(0)
