import { mock } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ToolPermissionContext, ToolUseContext } from '../Tool.js'
import type { AppPermissionRequest } from './sessionEvents.js'
import { YOLO_CLASSIFIER_TOOL_NAME } from '../utils/permissions/classifierShared.js'

const root = process.env.PERMISSION_SAFETY_TEST_ROOT!
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) {
  throw new Error('Isolated environment required')
}

const config = join(root, 'config')
const hookApproval = JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
})
await writeFile(join(config, 'settings.json'), JSON.stringify({
  hooks: {
    PermissionRequest: [{ matcher: 'Bash',
      hooks: [{ type: 'command', command: `printf '%s' '${hookApproval}'` }] }],
  },
}))

globalThis.fetch = (() => {
  throw new Error('Network forbidden in permission safety fixture')
}) as unknown as typeof fetch
;(globalThis as unknown as { MACRO: unknown }).MACRO = { VERSION: 'permission-safety-test' }
let classifierRequests = 0
// Only the API response is replaced: tool checks, rule evaluation, Auto routing,
// classifier adjudication, and the app permission handoff all run normally.
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async () => ({
    beta: { messages: { create: (body: Record<string, unknown>) => {
      const choice = body.tool_choice as { name?: string } | undefined
      if (choice?.name !== YOLO_CLASSIFIER_TOOL_NAME) {
        throw new Error('Only classifier requests are permitted')
      }
      classifierRequests++
      return Promise.resolve({
        id: 'classifier-response', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'tool_use', id: 'classifier-verdict', name: choice.name,
          input: { thinking: 'Isolated approval verdict', shouldBlock: false, reason: 'Fixture allows action' } }],
        stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 20, output_tokens: 12 },
      })
    } } },
  }),
}))

const { createAppRuntimeCanUseTool } = await import('./appRuntimeCanUseTool.js')
const { checkRuleBasedPermissions } = await import('../utils/permissions/permissions.js')
const { resolveHookPermissionDecision } = await import('../services/tools/toolHooks.js')
const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { createAssistantMessage } = await import('../utils/messages.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { enableConfigs } = await import('../utils/config.js')
const { setIsInteractive } = await import('../bootstrap/state.js')
setIsInteractive(false)
enableConfigs()

const scenarios: Array<{
  name: string
  path: string
  overrides?: Partial<ToolPermissionContext>
  tool?: typeof BashTool | typeof FileReadTool
  command?: string
  beforeHookCommand?: string
}> = [
  { name: 'manual safety', path: join(process.cwd(), 'GIT~1/config') },
  { name: 'headless safety', path: join(process.cwd(), 'GIT~1/config'),
    overrides: { shouldAvoidPermissionPrompts: true } },
  { name: 'classifier safety', path: join(process.cwd(), '.git/config') },
  { name: 'ordinary ask', path: join(root, 'outside.txt') },
  { name: 'unruled outside write', path: join(root, 'outside.txt'),
    overrides: { alwaysAskRules: {} } },
  { name: 'ordinary local write', path: join(process.cwd(), 'local.txt'),
    overrides: { alwaysAskRules: {} } },
  { name: 'local write with ask rule', path: join(process.cwd(), 'local.txt') },
  { name: 'headless explicit ask', path: join(process.cwd(), 'local.txt'),
    overrides: { shouldAvoidPermissionPrompts: true } },
  { name: 'headless permission request hook', path: process.cwd(), tool: BashTool,
    command: 'printf hookFixture',
    overrides: { shouldAvoidPermissionPrompts: true, alwaysAskRules: { session: ['Bash(printf hookFixture)'] } } },
  { name: 'allowlisted read with ask rule', path: join(process.cwd(), 'local.txt'), tool: FileReadTool,
    overrides: { alwaysAskRules: { session: ['Read'] } } },
  { name: 'compound Bash with ask rule', path: process.cwd(), tool: BashTool,
    command: 'printf ordinary; printf review; bun --version',
    overrides: { alwaysAskRules: { session: ['Bash(printf review)'] } } },
  { name: 'piped Bash with ask rule', path: process.cwd(), tool: BashTool,
    command: 'printf review | cat',
    overrides: { alwaysAskRules: { session: ['Bash(printf review)'] } } },
  { name: 'Bash file argument with ask rule', path: process.cwd(), tool: BashTool,
    command: 'cat local.txt | head -1',
    overrides: { alwaysAskRules: { session: ['Read(./local.txt)'] } } },
  { name: 'Bash output path with ask rule', path: process.cwd(), tool: BashTool,
    command: 'printf fixture > local.txt',
    overrides: { alwaysAskRules: { session: ['Edit(./local.txt)'] } } },
  { name: 'hook allow with explicit ask', path: process.cwd(), tool: BashTool,
    beforeHookCommand: 'printf ordinary', command: 'printf review | cat',
    overrides: { alwaysAskRules: { session: ['Bash(printf review)'] } } },
  { name: 'hook allow with explicit deny', path: process.cwd(), tool: BashTool,
    beforeHookCommand: 'printf ordinary', command: 'printf review | cat',
    overrides: { alwaysAskRules: { session: ['Bash(printf review)'] },
      alwaysDenyRules: { session: ['Bash(cat)'] } } },
  { name: 'content deny', path: join(process.cwd(), 'GIT~1/config'),
    overrides: { alwaysDenyRules: { session: ['Edit(./GIT~1/**)'] } } },
  { name: 'tool deny', path: join(process.cwd(), 'GIT~1/config'),
    overrides: { alwaysDenyRules: { session: ['Write'] } } },
]

const results = []
for (const scenario of scenarios) {
  let state = getDefaultAppState()
  state = {
    ...state,
    toolPermissionContext: {
      ...state.toolPermissionContext,
      mode: 'auto',
      alwaysAskRules: { session: ['Write'] },
      ...scenario.overrides,
    },
  }
  const context = {
    abortController: new AbortController(),
    getAppState: () => state,
    setAppState: (update: Parameters<ToolUseContext['setAppState']>[0]) => {
      state = update(state)
    },
    messages: [],
    options: { tools: [scenario.tool ?? FileWriteTool], isNonInteractiveSession: true },
  } as unknown as ToolUseContext
  const tool = scenario.tool ?? FileWriteTool
  const input = tool.inputSchema.parse(scenario.command ? { command: scenario.command }
    : { file_path: scenario.path, ...(tool === FileWriteTool ? { content: 'fixture content' } : {}) })
  const toolDecision = await tool.checkPermissions(input as never, context)
  const ruleDecision = await checkRuleBasedPermissions(tool, input, context)
  const requests: AppPermissionRequest[] = []
  const before = classifierRequests
  const canUseTool = createAppRuntimeCanUseTool({
    getPermissionRequestHandler: () => async request => {
      requests.push(request)
      return { behavior: 'deny', message: 'User declined fixture approval' }
    },
  })
  const message = createAssistantMessage({ content: 'Run the fixture action.' })
  const toolUseId = `permission-safety-${scenario.name}`
  const decision = scenario.beforeHookCommand
    ? (await resolveHookPermissionDecision(
      { behavior: 'allow', updatedInput: input }, tool, { command: scenario.beforeHookCommand },
      context, canUseTool, message, toolUseId,
    )).decision
    : await canUseTool(tool, input, context, message, toolUseId)
  results.push({
    name: scenario.name, toolDecision, ruleDecision, decision, requests,
    classifierRequests: classifierRequests - before,
  })
}
console.log(JSON.stringify(results))
