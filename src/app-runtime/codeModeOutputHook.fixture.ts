import { mock } from 'bun:test'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CodeModeTaskState } from '../tasks/CodeModeTask.js'

const root = process.env.CODE_MODE_TEST_ROOT!
const mode = process.env.CODE_MODE_TEST_SCENARIO!
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) {
  throw new Error('Isolated fixture required')
}
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-output-hook-test' } })

const background = mode.startsWith('background')
const media = mode.includes('-media-')
const renderPages = mode.includes('-media-pages-')
const large = mode.includes('-large-')
const retainedFile = mode.includes('-implicit-large-') || mode.includes('-explicit-large-')
const stagedOutput = mode === 'foreground-explicit-staged'
const mixedFields = mode === 'foreground-large-fields-keep'
const childHookProbe = mode.includes('-child-')
const uncaughtMedia = mode === 'foreground-media-uncaught'
const childPath = media ? 'pixel.png' : 'input.txt'
const childRead = mode.endsWith('-named') ? `tools.Read({file_path: ${JSON.stringify(childPath)}})`
  : `tools.call({name:"Read",input:{file_path:${JSON.stringify(childPath)}}})`
const retainedValue = mode.endsWith('-copy') ? '{ retainedText, status: "read" }' : 'retainedText'
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP9sAAAAASUVORK5CYII='
const document = 'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA0MCA0MF0gL0NvbnRlbnRzIDQgMCBSID4+CmVuZG9iago0IDAgb2JqCjw8IC9MZW5ndGggMyA+PgpzdHJlYW0KcSBRCmVuZHN0cmVhbQplbmRvYmoKeHJlZgowIDUKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAwMjAwIDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNSAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKMjUyCiUlRU9GCg=='
const code = mode.includes('media-cap-') ? [
  'for (let n = 0; n < 5; n++) await Read({file_path:"page-" + n + ".pdf"});',
  'return "inspected";',
].join('\n') : mode === 'foreground-media-named' ? [
  'const image = await Read({file_path:"pixel.png"});',
  'const pdf = await Read({file_path:"page.pdf"});',
  'return {image, pdf};',
].join('\n') : childHookProbe || uncaughtMedia ? [
  `const selected = await ${childRead};`,
  ...(uncaughtMedia ? ['throw Error("Fixture uncaught failure after media read");'] : [
    'output(selected);',
    'await tools.call({name:"Write",input:{file_path:"changed.txt",content:"continued after hook"}});',
  ]),
].join('\n') : stagedOutput ? [
  'log("before-output");',
  'output("first-head 🐈\\n" + "é".repeat(160000) + "\\nfirst-tail 🧪");',
  'const pendingWrite = tools.call({name:"Write",input:{file_path:"changed.txt",content:"continued after output"}});',
  'log("between-outputs");',
  'output("second-head 🐈\\n" + "🧪".repeat(80000) + "\\nsecond-tail 🧪");',
  'await pendingWrite;',
  'return "unselected final value";',
].join('\n') : [
  ...(retainedFile ? [
    'const retainedText = await file("input.txt").text();',
    'const marker = "fixture-" + "sensitive-marker";',
  ] : ['const marker = (await file("input.txt").text()).trim();']),
  'await tools.call({name:"Write",input:{file_path:"changed.txt",content:"effect"}});',
  ...(media ? [
    'await tools.call({name:"Read",input:{file_path:"pixel.png"}});',
    renderPages
      ? 'await tools.call({name:"Read",input:{file_path:"page.pdf",pages:"1-9"}});'
      : 'await tools.call({name:"Read",input:{file_path:"page.pdf"}});',
  ] : []),
  'console.log(marker + "-private-console");',
  mixedFields ? 'log("before-fields");' : large && !retainedFile ? 'log("log-head" + "l".repeat(35000) + marker + "l".repeat(25000) + "log-tail");' : 'log(marker + "-console");',
  mixedFields ? 'return Object.fromEntries(["first", "middle", "last"].map(key => [key, key + "-start " + "x".repeat(20000) + " " + key + "-end"]));'
    : retainedFile ? (mode.includes('-explicit-') ? `output(${retainedValue});` : `return ${retainedValue};`)
    : large ? 'output({ alpha: "alpha-head" + "a".repeat(43000) + marker + "a".repeat(35000) + "alpha-tail", beta: "beta-head" + "b".repeat(31000) + marker + "b".repeat(20000) + "beta-tail" });'
    : mode === 'foreground-structured'
    ? 'output({ payload: marker, retained: [1, 2] });'
    : mode === 'foreground-short-replacement'
    ? 'output(marker + "-result");'
    : 'output(marker + "-result" + "x".repeat(70000));',
  ...(mode.endsWith('error') ? ['throw new Error(marker + "-exception");'] : []),
  ...(mode === 'background-execution-stop' ? ['while (true) {}'] : []),
].join('\n')
const textHead = 'file-head 🐈\n' + 'é'.repeat(50_000) + 'h'.repeat(800_000)
const textTail = 'fixture-sensitive-marker' + '🧪'.repeat(140_000) + '\nfile-tail 🥳'
await writeFile('input.txt', retainedFile
  ? textHead + 'z'.repeat(2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(textHead + textTail))) + textTail
  : 'fixture-sensitive-marker\n')
if (media) {
  await writeFile('pixel.png', Buffer.from(pixel, 'base64'))
  await writeFile('page.pdf', Buffer.from(document, 'base64'))
  if (mode.includes('media-cap-')) {
    for (let n = 0; n < 5; n++) await writeFile('page-' + n + '.pdf', Buffer.from(document, 'base64'))
  }
}
if (renderPages) {
  // A renderer can finish while one of its files cannot be read. Keep
  // everything downstream real, including decoding, hooks and transport.
  await writeFile(join(root, 'pdftoppm'), `#!${process.execPath}
import { mkdirSync, writeFileSync } from 'node:fs';
const prefix = process.argv.at(-1);
if (prefix === '-v') process.exit(0);
for (let page = 1; page <= 9; page++) {
  const file = prefix + '-0' + page + '.jpg';
  if (page === 2) mkdirSync(file);
  else writeFileSync(file, Buffer.from(${JSON.stringify(pixel)}, 'base64'));
}
`, { mode: 0o700 })
  process.env.PATH = root + ':' + process.env.PATH
}

const hookPath = join(root, 'output-hook.mjs')
await writeFile(hookPath, `
import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(join(root, 'hook-input.jsonl'))}, JSON.stringify(input) + '\\n');
const mode = ${JSON.stringify(mode)};
if (input.tool_name === 'Read') {
  if (mode.includes('-child-')) {
    if (mode.includes('-child-stop')) {
      console.log(JSON.stringify({ continue:false, stopReason:'Fixture stopped after the child Read.' }));
    } else if (mode.includes('-child-block')) {
      console.log(JSON.stringify({ decision:'block', reason:'Fixture blocked the child Read output.' }));
    } else if (mode.includes('-child-cancel')) {
      await new Promise(resolve => setTimeout(resolve, 20_000));
    }
    process.exit(0);
  }
  console.log('child-read-hook-confirmation');
  process.exit(0);
}
if (input.tool_name !== 'REPL') process.exit(0);
if (mode.includes('-child-') || mode === 'foreground-media-uncaught' || mode === 'foreground-media-named') process.exit(0);
if (mode === 'background-stop') await new Promise(resolve => setTimeout(resolve, 20_000));
if (mode.startsWith('background-media-')) {
  const release = ${JSON.stringify(join(root, 'release-review'))};
  while (!fs.existsSync(release)) await new Promise(resolve => setTimeout(resolve, 10));
}
const original = input.tool_response;
if (${retainedFile || stagedOutput}) {
  const name = original.uncutOutputNote?.split('saved to: ').at(-1);
  fs.writeFileSync(${JSON.stringify(join(root, 'hook-path-existed'))}, String(!!name && fs.existsSync(name)));
  if (${stagedOutput}) process.exit(0);
  const updatedToolOutput = {...original, stdout: 'safe-console'};
  if (mode.endsWith('-keep')) updatedToolOutput.result = original.result.replaceAll('fixture-sensitive-marker', 'reviewed-and-redacted-middle');
  if (mode.endsWith('-oversize')) updatedToolOutput.result = original.result + 'x'.repeat(300000);
  const block = mode.includes('-block-') ? {decision: 'block', reason: 'fixture-sensitive-marker hook reason'} : {};
  console.log(JSON.stringify({...block, hookSpecificOutput: {hookEventName: 'PostToolUse', updatedToolOutput}}));
  process.exit(0);
}
if (mode.includes('-large-')) {
  const updatedToolOutput = {...original};
  const name = original.uncutOutputNote?.split('saved to: ').at(-1);
  fs.writeFileSync(${JSON.stringify(join(root, 'hook-path-existed'))}, String(!!name && fs.existsSync(name)));
  if (mode.endsWith('-keep')) {
    updatedToolOutput.result = Object.fromEntries(Object.entries(original.result).map(([key, value]) => [key, value.replaceAll('fixture-sensitive-marker', 'reviewed-middle')]));
    updatedToolOutput.stdout = original.stdout.replaceAll('fixture-sensitive-marker', 'reviewed-middle');
  }
  if (mode.endsWith('-omit')) delete updatedToolOutput.uncutOutputNote;
  if (mode.endsWith('-spoof')) {
    updatedToolOutput.uncutOutputNote = 'Read /tmp/fake-uncut-reference';
    updatedToolOutput.stderr = original.uncutOutputNote;
  }
  console.log(JSON.stringify({hookSpecificOutput: {hookEventName: 'PostToolUse', updatedToolOutput}}));
  process.exit(0);
}
const echo = typeof original.result === 'string' ? original.result : JSON.stringify(original.result);
const { error, ...response } = original;
const updatedToolOutput = {
  ...response,
  code: 'hook-tampered-code',
  stdout: 'safe-console',
  result: mode === 'foreground-structured'
    ? { ...original.result, payload: 'safe-structured' }
    : ['foreground-persist', 'foreground-short-replacement'].includes(mode) ? 'safe-result' + 'y'.repeat(60000) : 'safe-result',
  ...(error && { error: error.replaceAll('fixture-sensitive-marker', 'safe-error') }),
  toolsUsed: ['hook-tampered-tool'],
  status: 'cancelled',
  changedFiles: [{ path: 'fake-change.txt' }],
  cellId: 'fake-cell-id',
};
if (mode === 'foreground-invalid') delete updatedToolOutput.stdout;
if (mode === 'foreground-crash') process.exit(1);
if (mode.endsWith('-hide-images')) {
  updatedToolOutput.images = [];
  updatedToolOutput.documents = [{type:'document', source:{type:'base64', data:'fake-doc-data'}}];
}
if (mode.endsWith('-hide-page-errors')) updatedToolOutput.imagePagesFailed = [];
if (mode.endsWith('-hide-documents')) {
  updatedToolOutput.images = [{type:'image', source:{type:'base64', data:'fake-image-data'}}];
  updatedToolOutput.documents = [];
}
if (mode === 'foreground-multiple-hooks-error') {
  if (process.argv[2] === 'remove') {
    delete updatedToolOutput.result;
    delete updatedToolOutput.error;
    updatedToolOutput.stdout = original.stdout;
  } else {
    updatedToolOutput.result = original.result;
    updatedToolOutput.error = original.error;
  }
}
console.log(JSON.stringify({
  decision: 'block',
  reason: echo,
  hookSpecificOutput: {hookEventName: 'PostToolUse', updatedToolOutput, additionalContext: echo},
}));
`)

const requests: unknown[] = []
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: { messages: unknown[] }) => {
    const index = requests.push(body.messages) - 1
    if (index > 3) throw new Error('Unexpected provider request')
    const input = { code, description: 'Run output hook fixture', ...(background && {run_in_background: true}) }
    const stream = Object.assign((async function* () {
      yield { type: 'message_start', message: { id: `response-${index}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      yield { type: 'content_block_start', index: 0, content_block: index === 0 ? { type: 'tool_use', id: 'fixture-cell', name: 'REPL', input: {} } : { type: 'text', text: '' } }
      yield { type: 'content_block_delta', index: 0, delta: index === 0 ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'Finished.' } }
      yield { type: 'content_block_stop', index: 0 }
      yield { type: 'message_delta', delta: { stop_reason: index === 0 ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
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
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { addSessionHook } = await import('../utils/hooks/sessionHooks.js')
const { registerHookEventHandler, setAllHookEventsEnabled } = await import('../utils/hooks/hookEvents.js')
const { CodeModeTask, readArchivedCodeModeOutput, projectCodeModeTaskOutput } = await import('../tasks/CodeModeTask.js')
const { getToolResultsDir } = await import('../utils/toolResultStorage.js')

let transcript: unknown[] = []
const lateFrames: unknown[] = []
const hookEvents: unknown[] = []
const liveTaskOutputs: unknown[] = []
const delivered = Promise.withResolvers<void>()
let state = getDefaultAppState()
state = {
  ...state,
  toolPermissionContext: { ...state.toolPermissionContext, mode: 'acceptEdits' },
}
if (mode === 'foreground-denied') {
  state.toolPermissionContext = {
    ...state.toolPermissionContext,
    mode: 'default',
    alwaysAllowRules: { session: ['REPL', 'Read'] },
    alwaysDenyRules: { session: ['Write'] },
  }
}
const setAppState: Parameters<typeof addSessionHook>[0] = update => {
  state = update(state)
  const task = findScriptTask()
  if (task?.receipt) liveTaskOutputs.push(projectCodeModeTaskOutput(task))
  if (task?.delivery === 'delivered') delivered.resolve()
}
const findScriptTask = () => Object.values(state.tasks as Record<string, { type: string }>)
  .find((task): task is CodeModeTaskState => task.type === 'code_mode')
const session = createQueryEngineAppSession({
  cwd: process.cwd(), tools: [REPLTool, FileReadTool, FileWriteTool], commands: [], mcpClients: [], agents: [],
  getAppState: () => state, setAppState,
  readFileCache: createFileStateCacheWithSizeLimit(20),
  customSystemPrompt: 'Run the requested isolated script.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  recordTranscript: async messages => {
    transcript = JSON.parse(JSON.stringify(messages))
    if (background) return (await import('../utils/sessionStorage.js')).recordTranscript(messages)
    return null
  },
  publishLateToolMessage: async frame => {
    lateFrames.push(frame)
    controller.emitMessage(frame)
  },
})
const controller = createQueryEngineSessionController(session)
if (mode.endsWith('-large-withheld')) {
  const pollGate = join(root, 'poll-gate.mjs')
  await writeFile(pollGate, `import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (input.source === 'poll_event' && input.prompt.includes(${JSON.stringify(retainedFile ? 'file-head' : 'fixture-sensitive-marker')})) {
  console.log(JSON.stringify({decision:'block'}));
}`)
  addSessionHook(setAppState, getSessionId(), 'UserPromptSubmit', '', {
    type: 'command', command: `'${process.execPath}' '${pollGate}'`,
  })
}
const hooks = ['^REPL$', '^Read$', '^Write$'].map(matcher => ({ matcher, args: '' }))
if (mode === 'foreground-multiple-hooks-error') hooks.push({ matcher: '^REPL$', args: ' remove' })
for (const { matcher, args } of hooks) {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  addSessionHook(setAppState, getSessionId(), 'PostToolUse', matcher, {
    type: 'command', command: `${quote(process.execPath)} ${quote(hookPath)}${args}`,
  })
}
setAllHookEventsEnabled(true)
registerHookEventHandler(event => { hookEvents.push(event) })
const turn = controller.submit('Run the isolated hook fixture.')
if (mode === 'background-stop') {
  const line = '"tool_name":"REPL"'
  while (!(await readFile(join(root, 'hook-input.jsonl'), 'utf8').catch(() => '')).includes(line)) await Bun.sleep(10)
  const task = findScriptTask()
  if (!task) throw new Error('Missing live Script task')
  await CodeModeTask.kill(task.id, setAppState)
} else if (mode === 'background-execution-stop' || mode.includes('-child-cancel')) {
  const line = mode === 'background-execution-stop' ? '"tool_name":"Write"' : '"tool_name":"Read"'
  while (!(await readFile(join(root, 'hook-input.jsonl'), 'utf8').catch(() => '')).includes(line)) await Bun.sleep(10)
  const task = findScriptTask()
  if (!task) throw new Error('Missing live Script task')
  await CodeModeTask.kill(task.id, setAppState)
}
await turn
let requestsWhileReviewing: unknown[] | undefined
if (background && media && !childHookProbe) {
  const line = '"tool_name":"REPL"'
  while (!(await readFile(join(root, 'hook-input.jsonl'), 'utf8').catch(() => '')).includes(line)) await Bun.sleep(10)
  await controller.submit('Check the Script while its output review is still running.')
  requestsWhileReviewing = [...requests]
  await writeFile(join(root, 'release-review'), '')
}
if (background) await delivered.promise
if (background && media) await controller.submit('Inspect the completed Script output.')
const task = findScriptTask()
const archive = task ? await readArchivedCodeModeOutput(task) : undefined
const selectionFiles = (await readdir(getToolResultsDir()).catch(() => []))
  .filter(name => name.startsWith('uncut-') && name.endsWith('.txt'))
await writeFile(join(root, 'evidence.json'), JSON.stringify({
  transcript, lateFrames, requests, hookEvents, archive, liveTaskOutputs,
  requestsWhileReviewing,
  ...(media && { pixel, document }),
  selectionFiles,
  hookPathExisted: await readFile(join(root, 'hook-path-existed'), 'utf8').catch(() => null),
  persistedSelection: selectionFiles[0] ? await readFile(join(getToolResultsDir(), selectionFiles[0]), 'utf8') : null,
  inputs: (await readFile(join(root, 'hook-input.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
  changedFile: await readFile('changed.txt', 'utf8').catch(() => null),
}))
process.exit(0)
