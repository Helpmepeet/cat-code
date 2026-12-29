import { mock, spyOn } from 'bun:test'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = process.env.CODE_MODE_TEST_ROOT!
const mode = process.env.CODE_MODE_TEST_SCENARIO
const detached = mode === 'detached'
const activeFailure = mode === 'active-failure'
const protectedPath = mode === 'protected-path'
const separateInstructions = mode === 'separate-cells-instructions'
const separate = mode === 'separate-cells' || mode === 'next-response' || separateInstructions
const autoRead = mode?.startsWith('auto-read-')
const holdBeforeBookkeeping = mode === 'auto-read-overlap'
const changePolicyDuringDrain = mode === 'auto-read-final-drain-policy'
const releaseDuringVerification = mode === 'auto-read-final-drain' || changePolicyDuringDrain
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) {
  throw new Error('Isolated fixture required')
}
function refuseNetwork(): never { throw new Error('Network forbidden') }
globalThis.fetch = Object.assign(refuseNetwork, { preconnect: refuseNetwork })
Object.assign(globalThis, { MACRO: { VERSION: 'code-mode-concurrency-test' } })

await mkdir('src')
await mkdir('test')
await writeFile('src/one.txt', 'first-marker\n')
await writeFile('test/two.txt', 'second-marker\n')
await writeFile('src/retry\npolicy.ts', 'function retryPolicy() {}\n')
await writeFile('test/retry policy.test.ts', 'retryPolicy()\n')
const instruction = 'SHELL-SEARCH-NESTED-INSTRUCTION: Keep the wording exact.'
const unrelatedInstruction = 'THE-SEARCH-PATTERN-IS-NOT-A-PATH'
const readInstruction = 'NATIVE-READ-NESTED-INSTRUCTION: Keep the wording exact.'
if ((autoRead && !holdBeforeBookkeeping && !releaseDuringVerification) || separateInstructions) await writeFile('test/CLAUDE.md', readInstruction)
if (mode === 'instructions') {
  await writeFile('src/CLAUDE.md', instruction)
  await mkdir('function retryPolicy(')
  await writeFile('function retryPolicy(/CLAUDE.md', unrelatedInstruction)
}

const trace: string[] = []
const searchTrace = join(root, 'shell-trace')
const definitionSearch = 'rg -l -0 -F "function retryPolicy(" src'
const usageSearch = 'rg -l -0 -F "retryPolicy(" src test'
const [firstSearch, secondSearch] = activeFailure ? ['first-marker', 'second-marker'] : ['definition', 'usage']
const rg = Bun.which('rg')
if (!rg) throw new Error('The installed rg binary is required')
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const bothStarted = `test -f ${quote(join(root, firstSearch))} && test -f ${quote(join(root, secondSearch))}`
await mkdir(join(root, 'bin'))
const wrapper = join(root, 'bin', 'rg')
await writeFile(wrapper, `#!/bin/sh
set -eu
marker="$2"
if test "$marker" = '-0'; then
  case "$4" in
    'function retryPolicy(') marker=definition ;;
    'retryPolicy(') marker=usage ;;
  esac
fi
printf 'start:%s\\n' "$marker" >> ${quote(searchTrace)}
${mode === 'bash' || detached || activeFailure ? `
case "$marker" in
  ${firstSearch}|${secondSearch})
    ${detached ? `
    for attempt in $(seq 1 200); do
      if test -f ${quote(join(root, 'launch-released'))}; then break; fi
      sleep 0.01
    done
    test -f ${quote(join(root, 'launch-released'))} || exit 72
    ` : ''}
    touch ${quote(root)}/"$marker"
    for attempt in $(seq 1 200); do
      if ${bothStarted}; then break; fi
      sleep 0.01
    done
    ${bothStarted} || exit 70
    test ! -f created.txt || exit 71
    ${activeFailure ? 'if test "$marker" = first-marker; then sleep 1; fi' : ''}
    ;;
esac
` : ''}
${quote(rg)} "$@"
printf 'end:%s\\n' "$marker" >> ${quote(searchTrace)}
`)
await chmod(wrapper, 0o755)
process.env.PATH = `${join(root, 'bin')}:${process.env.PATH}`

const workerMode = mode === 'worker'
const workerPrompt = 'Read-only Script concurrency worker fixture.'
const secondCell = {
  code: 'const other = await Read({file_path:"test/two.txt"}); await write("created.txt", other.file.content); other.file.content',
  description: 'Read and write the second result',
}
const code = activeFailure ? `const pending = sh\`rg -l first-marker src\`;
await sh\`rg -lF second-marker src test\`;
throw Error('BROKEN_WITH_OUTSTANDING_READ')` : separate ? 'const first = await file("src/one.txt").lines(); first' : mode === 'named' ? `
const found = await searchTools('Read', 1);
const described = await describeTool('Read');
const denied = await describeTool('Write');
const [bare, scoped, invalid] = await Promise.all([
  Read({ file_path: 'src/one.txt' }),
  tools.Read({ file_path: 'test/two.txt' }),
  Read(),
]);
const refused = await tools.call({name:'Write', input:{file_path:'forbidden.txt',content:'denied'}, nothrow:true})
  .catch(error => ({isError:true, content:error.message}));
output({ names: tools.list(), found, described: described.inputSchema.required, denied, write: typeof write,
  values: [bare.file.content, scoped.file.content], invalid, refused: refused.isError });
` : mode === 'read' || workerMode || autoRead ? `
const both = await Promise.all([file("src/one.txt").text(), file("test/two.txt").text()]);
output(${workerMode ? '{ reads: both, shell: typeof sh }' : 'both'});
` : mode === 'instructions' ? `
const result = await $\`${definitionSearch}\`;
output(result.text().split("\\0").filter(Boolean));
` : protectedPath ? `
const result = await $\`rg -l -0 -F "retryPolicy(" test\`.nothrow();
output(result.error);
` : `
const [defs, uses, , later] = await Promise.all([
  $\`${definitionSearch}\`,
  $\`${usageSearch}\`,
  tools.call({name:'Write', input:{file_path:'created.txt',content:'after-write-marker'}}),
  sh\`rg -l after-write-marker created.txt\`,
]);
if (!defs.whole || !uses.whole) throw Error("Incomplete search");
const paths = r => r.text().split("\\0").filter(Boolean);
const matches = paths(defs);
if (matches.length !== 1) throw Error("Expected one definition");
const target = matches[0], callers = paths(uses).filter(p => p !== target);
output({ target, callers, later: later.data.stdout.trim() });
`

const requests: unknown[] = []
const workerRequests: unknown[] = []
let pollOffered = false
const readAdmissions: unknown[] = []
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({ beta: { messages: { create: (body: { stream?: boolean; tools?: { name: string }[]; messages: { role: string; content: unknown }[] }) => {
    if (autoRead && !body.stream) throw new Error('Native workspace Reads should not request contextual review')
    const worker = workerMode && body.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(workerPrompt))
    const target = worker ? workerRequests : requests
    const index = target.length
    if (autoRead && index === 0) pollOffered = body.tools?.some(tool => tool.name === 'Poll') ?? false
    target.push(body.messages)
    const anotherResponse = mode === 'next-response'
    if (index > (anotherResponse ? 2 : 1)) throw new Error('Unexpected provider request')
    const secondRequest = anotherResponse && index === 1
    const hasCall = index === 0 || secondRequest
    const name = workerMode && !worker ? 'Agent' : 'REPL'
    const input = name === 'Agent' ? { subagent_type: 'Explore', description: 'Run read-only Script worker', prompt: workerPrompt }
      : secondRequest ? secondCell : { code, description: 'Read isolated files', ...(detached || separate ? { run_in_background: true } : mode === 'auto-read-foreground' ? { run_in_background: false } : {}) }
    const stream = Object.assign((async function* () {
      yield { type: 'message_start', message: { id: `response-${index}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      yield { type: 'content_block_start', index: 0, content_block: hasCall ? { type: 'tool_use', id: worker ? 'worker-cell' : secondRequest ? 'second-cell' : 'cell', name, input: {} } : { type: 'text', text: '' } }
      yield { type: 'content_block_delta', index: 0, delta: hasCall ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'Finished.' } }
      yield { type: 'content_block_stop', index: 0 }
      if ((mode === 'separate-cells' || separateInstructions) && index === 0) {
        yield { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'second-cell', name, input: {} } }
        yield { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(secondCell) } }
        yield { type: 'content_block_stop', index: 1 }
      }
      yield { type: 'message_delta', delta: { stop_reason: hasCall ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
      yield { type: 'message_stop' }
    })(), { controller: new AbortController() })
    return { withResponse: async () => ({ data: stream, request_id: `request-${index}`, response: new Response('', { status: 200 }) }) }
  } } } }),
}))

const { enableConfigs } = await import('../utils/config.js')
enableConfigs()
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { CodeModeHost } = await import('../tools/REPLTool/codeModeHost.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { PollTool } = await import('../tools/PollTool/PollTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { AgentTool } = await import('../tools/AgentTool/AgentTool.js')
const { EXPLORE_AGENT } = await import('../tools/AgentTool/built-in/exploreAgent.js')
const { getSessionId, setSessionTrustAccepted } = await import('../bootstrap/state.js')
const { addSessionHook } = await import('../utils/hooks/sessionHooks.js')
const { recordTranscript } = await import('../utils/sessionStorage.js')

if (mode === 'read' || workerMode || separate) {
  const read = FileReadTool.call.bind(FileReadTool)
  const entered = Promise.withResolvers<void>()
  let active = 0
  spyOn(FileReadTool, 'call').mockImplementation(async (...args) => {
    const label = args[0].file_path.split('/').at(-1)
    trace.push(`start:${label}`)
    if (++active === 2) entered.resolve()
    const timer = separateInstructions ? undefined : setTimeout(() => entered.reject(new Error('Read calls did not overlap')), 3000)
    try {
      if (separateInstructions) {
        // Hold the first cell's read long enough for the second cell to reach
        // onToolFinalInput and discover test/CLAUDE.md while one.txt is active.
        if (label === 'one.txt') await Bun.sleep(200)
      } else {
        await entered.promise
        if (separate && label === 'one.txt') await Bun.sleep(120)
      }
      return await read(...args)
    } finally {
      if (timer) clearTimeout(timer)
      active--
      trace.push(`end:${label}`)
    }
  })
}

if (autoRead) {
  const validatingSecond = Promise.withResolvers<void>()
  const firstBookkept = Promise.withResolvers<void>()
  const secondValidated = Promise.withResolvers<void>()
  const secondStarted = Promise.withResolvers<void>()
  const firstIdentityReady = Promise.withResolvers<void>()
  if (releaseDuringVerification) {
    const files = await import('../utils/fileAuthorization.js')
    const preparedFileIdentity = files.preparedFileIdentity
    let firstIdentities = 0
    let releaseFirstIdentity: (() => void) | undefined
    spyOn(files, 'preparedFileIdentity').mockImplementation(prepared => {
      const identity = preparedFileIdentity(prepared)
      if (!prepared.originalPath.endsWith('/one.txt') || ++firstIdentities !== 2) return identity
      // Hold the real post-I/O identity result, so resolving it lets FileRead
      // publish its own trigger on the verifier's next microtask.
      const held = Promise.withResolvers<Awaited<typeof identity>>()
      void identity.then(result => {
        releaseFirstIdentity = () => held.resolve(result)
        firstIdentityReady.resolve()
      }, error => {
        firstIdentityReady.reject(error)
        held.reject(error)
      })
      return held.promise
    })
    const authorization = await import('../utils/permissions/contextualAuthorization.js')
    const createAttempt = authorization.createContextualAttempt
    spyOn(authorization, 'createContextualAttempt').mockImplementation(async (...args) => {
      const attempt = await createAttempt(...args)
      if (attempt && String(args[1].file_path).endsWith('/two.txt')) {
        const verify = attempt.verifyBeforeRelease.bind(attempt)
        spyOn(attempt, 'verifyBeforeRelease').mockImplementation((...input) => {
          if (releaseFirstIdentity) {
            trace.push('verify:two.txt')
            releaseFirstIdentity()
            releaseFirstIdentity = undefined
          } else {
            trace.push('reverify:two.txt')
          }
          return verify(...input)
        })
      }
      return attempt
    })
  }
  const hooks = await import('../services/tools/toolHooks.js')
  const preToolUse = hooks.runPreToolUseHooks
  spyOn(hooks, 'runPreToolUseHooks').mockImplementation((...args) => {
    if (args[1] === FileReadTool && String(args[2].file_path).endsWith('/two.txt')) trace.push('pre-hook:two.txt')
    return preToolUse(...args)
  })
  const validate = FileReadTool.validateInput!.bind(FileReadTool)
  let validations = 0
  spyOn(FileReadTool, 'validateInput').mockImplementation(async (...args) => {
    const result = await validate(...args)
    if (args[0].file_path.endsWith('/two.txt') && ++validations === 1) {
      trace.push('validate:two.txt')
      validatingSecond.resolve()
      if (releaseDuringVerification) await firstIdentityReady.promise
      else if (!holdBeforeBookkeeping) await firstBookkept.promise
      trace.push('validated:two.txt')
      secondValidated.resolve()
    }
    return result
  })
  const read = FileReadTool.call.bind(FileReadTool)
  spyOn(FileReadTool, 'call').mockImplementation(async (...args) => {
    const { file_path: path } = args[0]
    const context = args[1]
    readAdmissions.push([context.getAppState().toolPermissionContext.mode, context.contextualAutoAttempt?.mode])
    const label = path.split('/').at(-1)
    trace.push(`start:${label}`)
    if (label === 'one.txt') {
      await validatingSecond.promise
      if (holdBeforeBookkeeping) await secondStarted.promise
      const result = await read(...args)
      if (!context.nestedMemoryAttachmentTriggers?.has(resolve(path))) throw new Error('The real Read did not queue its instruction trigger')
      trace.push('bookkept:one.txt')
      firstBookkept.resolve()
      if (!holdBeforeBookkeeping) {
        await secondValidated.promise
        // Keep the first tool active until the second crosses the tested
        // boundary (pre-hook admission or final release verification).
        await new Promise<void>(resolve => setImmediate(resolve))
        if (changePolicyDuringDrain) {
          trace.push('policy:changed')
          setAppState(state => ({
            ...state, toolPermissionContext: { ...state.toolPermissionContext, alwaysDenyRules: { session: ['Read'] } },
          }))
        }
      }
      trace.push('end:one.txt')
      return result
    }
    secondStarted.resolve()
    const result = await read(...args)
    trace.push('end:two.txt')
    return result
  })
}

if (separate) {
  const write = FileWriteTool.call.bind(FileWriteTool)
  spyOn(FileWriteTool, 'call').mockImplementation(async (...args) => {
    trace.push('write')
    return write(...args)
  })
}
let transcript: unknown[] = []
const backgroundResult = Promise.withResolvers<unknown>()
let state = getDefaultAppState()
state = {
  ...state,
  toolPermissionContext: {
    ...state.toolPermissionContext, mode: autoRead ? 'auto' : separate ? 'bypassPermissions' : 'acceptEdits', alwaysAllowRules: { session: ['Agent'] },
    ...(autoRead && { isAutoModeAvailable: true }),
    ...(mode === 'named' ? { alwaysDenyRules: { session: ['Write'] } } : {}),
    ...(protectedPath ? { alwaysDenyRules: { session: ['Read(./test)'] } } : {}),
  },
}
const setAppState: Parameters<typeof addSessionHook>[0] = update => { state = update(state) }
const session = createQueryEngineAppSession({
  ...(separate && { codeModeHost: new CodeModeHost({ foregroundMs: 10000, backgroundMs: 10000, runtimeMs: 10000, evaluationOverlapMs: 100 }) }),
  cwd: process.cwd(), tools: [REPLTool, BashTool, FileReadTool, FileWriteTool, AgentTool, ...(separate || autoRead ? [PollTool] : [])], commands: [], mcpClients: [],
  agents: workerMode ? [{ ...EXPLORE_AGENT, model: 'inherit', tools: ['REPL', 'Read'] }] : [],
  getAppState: () => state, setAppState,
  readFileCache: createFileStateCacheWithSizeLimit(20), customSystemPrompt: 'Run the requested isolated script.',
  userSpecifiedModel: 'claude-sonnet-4-5',
  recordTranscript: async messages => {
    transcript = JSON.parse(JSON.stringify(messages))
    return detached || separate ? recordTranscript(messages) : null
  },
  publishLateToolMessage: async frame => {
    if (frame.type !== 'user') return
    const result = frame.tool_use_result as { kind?: string; status?: string } | undefined
    if (result?.kind === 'code-mode' && result.status !== 'running') backgroundResult.resolve(result)
  },
})
const controller = createQueryEngineSessionController(session)
setSessionTrustAccepted(true)
const permissionCommands: unknown[] = []
controller.subscribe(event => {
  if (event.type !== 'permission.requested') return
  const { tool_name: tool, input } = event.request.request
  permissionCommands.push(input.command)
  const approved = tool === 'Bash' && (input.command === definitionSearch || input.command === usageSearch)
  controller.respondToPermissionRequest(event.request.requestId, approved
    ? { behavior: 'allow', updatedInput: input }
    : { behavior: 'deny', message: 'Unexpected fixture permission request' })
})
if (mode === 'bash' || mode === 'hook' || detached) {
  const tool = mode === 'hook' ? 'Bash' : 'Write'
  addSessionHook(setAppState, getSessionId(), 'PreToolUse', `^${tool}$`, {
    type: 'command', command: `printf 'hook:${tool}\\n' >> ${quote(searchTrace)}`,
  })
}
if (workerMode) {
  addSessionHook(setAppState, getSessionId(), 'PreToolUse', '*', { type: 'command', command: 'true' })
}
await controller.submit('Run the isolated read fixture.')
let completed: unknown
if (detached || separate) {
  if (detached) await writeFile(join(root, 'launch-released'), '')
  const failed = setTimeout(() => backgroundResult.reject(new Error(JSON.stringify({
    tasks: state.tasks,
    transcript,
  }))), 8_000)
  try { completed = await backgroundResult.promise }
  finally { clearTimeout(failed) }
}
if (mode === 'bash' || mode === 'hook' || mode === 'instructions' || detached || activeFailure || protectedPath) {
  trace.push(...(await readFile(searchTrace, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean))
}
await writeFile(join(root, 'evidence.json'), JSON.stringify({ trace, transcript, requests, workerRequests, permissionCommands, instruction, unrelatedInstruction, completed, pollOffered, readInstruction, readAdmissions }))
process.exit(0)
