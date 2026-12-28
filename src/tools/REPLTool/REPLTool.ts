import { z } from 'zod/v4'
import { buildTool, findToolByName, type Tool, type ToolDef, type ToolResult } from '../../Tool.js'
import { getDenyRuleForTool, getEffectiveAutoMode } from '../../utils/permissions/permissions.js'
import { codeModeCapabilities } from './codeModeCapabilities.js'
import { isScriptCodingTool } from './codeModeModelTools.js'
import { describeScript } from './codeModePrompt.js'
import { scriptToolInputType } from './codeModeTools.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { consumeCodeModeWrapperApproval } from './codeModeAdmission.js'
import { isReplModeEnabled, REPL_TOOL_NAME } from './constants.js'
import type { CodeModeResult } from './codeModeHost.js'

const MAX_LEGACY_AUTO_SCRIPT_REVIEW_CHARS = 32_000

// eslint-disable-next-line custom-rules/no-process-env-top-level -- Match the fixed Bash background schema for this process.
const backgroundTasksDisabled = isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS)

const fullInputSchema = lazySchema(() => z.strictObject({
  code: z.string().min(1).max(128 * 1024).describe('JavaScript to execute in the isolated persistent session interpreter'),
  description: z.string().min(1).max(512).optional().describe('Brief description of what this script does'),
  run_in_background: z.boolean().optional().describe('Return a Script task receipt and let the conversation continue. The Script or its child tools may still be waiting; completion is delivered separately. Set false to keep the Script foreground.'),
}))
const inputSchema = lazySchema(() => backgroundTasksDisabled
  ? fullInputSchema().omit({ run_in_background: true }) : fullInputSchema())
type InputSchema = ReturnType<typeof inputSchema>

export const REPLTool = buildTool({
  name: REPL_TOOL_NAME,
  maxResultSizeChars: 300_000,
  get inputSchema(): InputSchema { return inputSchema() },
  isEnabled: isReplModeEnabled,
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  toAutoClassifierInput: input => input.code,
  async checkPermissions(input, context) {
    return getEffectiveAutoMode(context.getAppState().toolPermissionContext) !== null
      ? { behavior: 'passthrough' as const, message: 'The submitted script requires automatic admission before execution.' }
      : { behavior: 'allow' as const, updatedInput: input }
  },
  userFacingName: () => 'SCRIPT',
  async description() { return 'Run JavaScript with granted tools and select the output' },
  async prompt(options?: Parameters<Tool['prompt']>[0]) {
    const policy = await options?.getToolPermissionContext()
    const tools = options?.tools ?? []
    const grants = codeModeCapabilities(tools, policy)
    const signatures = tools.filter(tool => isScriptCodingTool(tool) &&
      findToolByName(tools, tool.name) === tool && policy && !getDenyRuleForTool(policy, tool))
      .map(tool => `${tool.name}(input: ${scriptToolInputType(tool)})`)
    return describeScript(grants, signatures, !backgroundTasksDisabled)
  },
  async validateInput(input, context) {
    if (Buffer.byteLength(input.code) > 128 * 1024) return {
      result: false, errorCode: 3, message: 'Script source exceeds 128 KiB. Split it into smaller cells. No script code ran.',
    }
    const { contextualAutoReviewMode } = await import('../../utils/permissions/contextualAuthorization.js')
    if (getEffectiveAutoMode(context.getAppState().toolPermissionContext) !== null &&
        contextualAutoReviewMode() !== 'experimental') {
      const reviewed = /[\r\n\v\f\u0085\u2028\u2029<]/.test(input.code)
        ? JSON.stringify(input.code).replace(/</g, '\\u003c').replace(/\u0085/g, '\\u0085').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
        : input.code
      if (reviewed.length > MAX_LEGACY_AUTO_SCRIPT_REVIEW_CHARS) return {
        result: false, errorCode: 2,
        message: 'This script is too large for one automatic review. Split it into smaller cells. No script code ran.',
      }
    }
    return context.codeModeHost ? { result: true } : { result: false, message: 'Code Mode is unavailable in this runtime owner', errorCode: 1 }
  },
  renderToolUseMessage: () => null,
  renderToolResultMessage: () => null,
  renderToolUseErrorMessage: () => null,
  mapToolResultToToolResultBlockParam(data, toolUseID) {
    return {
      type: 'tool_result', tool_use_id: toolUseID, content: data.output,
      ...(['failed', 'cancelled', 'blocked'].includes(data.status) ? { is_error: true } : {}),
    }
  },
  async call(input, context, canUseTool, parentMessage) {
    if (!context.codeModeHost || !context.toolUseId) throw new Error('Code Mode requires an engine-owned runtime and cell identity')
    const policyIsCurrent = consumeCodeModeWrapperApproval(context, input)
    const source = {
      code: input.code, description: input.description ?? 'Script',
      ...('run_in_background' in input && input.run_in_background === false && { run_in_background: false }),
    }
    if ('run_in_background' in input && input.run_in_background === true) {
      if (backgroundTasksDisabled) throw new Error('Background scripts are disabled.')
      const data = context.codeModeHost.runBackground(source, context.toolUseId, context, canUseTool, policyIsCurrent, parentMessage.uuid)
      return { data }
    }
    const policy = context.getAppState().toolPermissionContext
    const canHandoff = !backgroundTasksDisabled && context.codeModePoll &&
      (!('run_in_background' in input) || input.run_in_background === undefined) &&
      (policy.mode === 'bypassPermissions' || getEffectiveAutoMode(policy) === 'auto') &&
      codeModeCapabilities(context.options.tools, policy).hasPoll
    const completed = canHandoff
      ? await context.codeModeHost.runResponsive(source, context.toolUseId, context, canUseTool, policyIsCurrent, parentMessage.uuid)
      : await context.codeModeHost.run(source, context.toolUseId, context, canUseTool, policyIsCurrent)
    const newMessages = completed.messages.filter(
      (message): message is NonNullable<ToolResult<CodeModeResult>['newMessages']>[number] =>
        message.type === 'assistant' || message.type === 'user' ||
        message.type === 'attachment' || message.type === 'system',
    )
    return { data: completed.result, newMessages }
  },
} satisfies ToolDef<InputSchema, CodeModeResult>)
