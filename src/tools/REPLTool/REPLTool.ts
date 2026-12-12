import { z } from 'zod/v4'
import { buildTool, findToolByName, type Tool, type ToolDef, type ToolResult } from '../../Tool.js'
import { getDenyRuleForTool } from '../../utils/permissions/permissions.js'
import { BashTool } from '../BashTool/BashTool.js'
import { FileEditTool } from '../FileEditTool/FileEditTool.js'
import { FilePatchTool } from '../FilePatchTool/FilePatchTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { GlobTool } from '../GlobTool/GlobTool.js'
import { GrepTool } from '../GrepTool/GrepTool.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { SCRIPT_BASH_DIRECTORY_GUIDANCE } from '../BashTool/prompt.js'
import { consumeCodeModeWrapperApproval } from './codeModeAdmission.js'
import { isReplModeEnabled, REPL_TOOL_NAME, SCRIPT_SH_INTERPOLATION_GUIDANCE } from './constants.js'
import type { CodeModeResult } from './codeModeHost.js'

const MAX_LEGACY_AUTO_SCRIPT_REVIEW_CHARS = 32_000

// eslint-disable-next-line custom-rules/no-process-env-top-level -- Match the fixed Bash background schema for this process.
const backgroundTasksDisabled = isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS)

const fullInputSchema = lazySchema(() => z.strictObject({
  code: z.string().min(1).max(128 * 1024).describe('JavaScript to execute in the isolated persistent session interpreter'),
  description: z.string().min(1).max(512).describe('Brief description of what this script does'),
  run_in_background: z.boolean().optional().describe('Return a real task receipt while the script continues; completion is delivered separately'),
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
    const { getEffectiveAutoMode } = await import('../../utils/permissions/permissions.js')
    return getEffectiveAutoMode(context.getAppState().toolPermissionContext) !== null
      ? { behavior: 'passthrough' as const, message: 'The submitted script requires automatic admission before execution.' }
      : { behavior: 'allow' as const, updatedInput: input }
  },
  userFacingName: () => 'SCRIPT',
  async description() { return 'Run JavaScript with granted tools and select the output' },
  async prompt(options?: Parameters<Tool['prompt']>[0]) {
    const policy = await options?.getToolPermissionContext()
    const has = (tool: Tool) => Boolean(options && policy &&
      findToolByName(options.tools, tool.name) === tool && !getDenyRuleForTool(policy, tool))
    const bash = has(BashTool)
    const read = has(FileReadTool)
    const edit = has(FileEditTool)
    const patch = has(FilePatchTool)
    const searches = [has(GlobTool) && 'filename-only Glob patterns', has(GrepTool) && 'cwd-root Grep searches'].filter(Boolean)
    return [
      'Run JavaScript in an isolated cell. Use granted tools for filesystem, network and shell access.',
      'Use await tools.discover({op:"search",query:"..."}) to find tools and await tools.discover({op:"describe",name:"..."}) for syntax and schema. Check completeness before trusting discovery or tool output.',
      'Invoke with await tools.call({name,input}). A failed tool receipt throws unless you pass nothrow:true and check isError. Invalid bridge requests, unavailable tools and host-level stops still reject.',
      read
        ? 'Read a whole text file with await file(path).text(). For example, use output((await file("/absolute/path").text()).slice(0, 2000)).'
        : bash ? 'For example, use output(await sh`pwd`.text()).' : '',
      bash && 'Use await sh`command`.text() for complete inline text (stdout and stderr merged). It throws if the command fails or full text is unavailable inline. For richer status or saved-output references, inspect the result of await sh`command`.',
      bash && SCRIPT_SH_INTERPOLATION_GUIDANCE,
      bash && SCRIPT_BASH_DIRECTORY_GUIDANCE,
      edit && 'For a single replacement use await edit(path, oldText, newText). Read the relevant text first.',
      patch && 'For patches use await tools.call({name:"apply_patch",input:{input:patch}}) with the patch envelope from describe.',
      'Await async work you depend on. Detached promise rejections can go unreported, and pending work can reset the interpreter. Use output(value) for the evidence you need. Without output or console text, a final top-level JSON value can be selected. Break at decisions that require your judgment.',
      'One cell runs at a time. Child calls run in submission order. Batching calls can save model turns.',
      searches.length && `Eligible ${searches.join(' and ')} can overlap without relevant hooks or instruction barriers.`,
      'An exception or awaited rejection that escapes the cell body stops new tool work, as does a user or hook stop. Completed effects remain. Completed assignments survive ordinary cell failures. An unfinished assignment can make a persistent name fail on access until reassigned. A restart, resume, fork, workspace transition or forced interpreter reset clears state. Earlier cells are never replayed.',
      'Normal permissions and hooks apply. Contextual Auto reviews the cell once when a child first needs review. Legacy Auto uses its separate admission check. New applicable file instructions arrive on the next model request without stopping the cell.',
      !backgroundTasksDisabled && 'Use run_in_background:true for a task receipt. Final output arrives separately and later cells queue behind the active cell.',
    ].filter(Boolean).join('\n')
  },
  async validateInput(input, context) {
    if (Buffer.byteLength(input.code) > 128 * 1024) return {
      result: false, errorCode: 3, message: 'Script source exceeds 128 KiB. Split it into smaller cells. No script code ran.',
    }
    const { getEffectiveAutoMode } = await import('../../utils/permissions/permissions.js')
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
    const source = { code: input.code, description: input.description }
    if ('run_in_background' in input && input.run_in_background === true) {
      if (backgroundTasksDisabled) throw new Error('Background scripts are disabled.')
      const data = context.codeModeHost.runBackground(source, context.toolUseId, context, canUseTool, policyIsCurrent, parentMessage.uuid)
      return { data }
    }
    const completed = await context.codeModeHost.run(source, context.toolUseId, context, canUseTool, policyIsCurrent)
    const newMessages = completed.messages.filter(
      (message): message is NonNullable<ToolResult<CodeModeResult>['newMessages']>[number] =>
        message.type === 'assistant' || message.type === 'user' ||
        message.type === 'attachment' || message.type === 'system',
    )
    return { data: completed.result, newMessages }
  },
} satisfies ToolDef<InputSchema, CodeModeResult>)
