import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { z } from 'zod/v4'
import { buildTool, type ToolDef } from '../Tool.js'
import {
  getHarnessFeedbackPath,
  REPORT_HARNESS_FEEDBACK_TOOL_NAME,
} from '../constants/harnessFeedback.js'
import { getPathsForPermissionCheck } from '../utils/fsOperations.js'
import { lazySchema } from '../utils/lazySchema.js'
import { matchingRuleForInput } from '../utils/permissions/filesystem.js'

const description = 'Append a short, sanitized Markdown report about a suspected Cat Code bug encountered during assigned work. Do not file findings from code reads, audits, or targeted probes alone.'
const inputSchema = lazySchema(() => z.strictObject({
  entry: z.string().trim().min(1).max(4_000).describe('The Markdown report. Omit credentials and full transcripts.'),
}))
const recorded = 'Harness feedback recorded.'

export const ReportHarnessFeedbackTool = buildTool({
  name: REPORT_HARNESS_FEEDBACK_TOOL_NAME,
  maxResultSizeChars: 100,
  async description() { return description },
  async prompt() { return description },
  get inputSchema() { return inputSchema() },
  userFacingName() { return 'Report Harness Feedback' },
  renderToolUseMessage() { return null },
  async checkPermissions(input, context) {
    const policy = context.getAppState().toolPermissionContext
    if (context.agentId || policy.mode === 'plan') {
      return {
        behavior: 'deny',
        message: 'Include the feedback in your report to the parent agent or user.',
        decisionReason: { type: 'other', reason: 'Harness feedback is recorded by the main agent outside plan mode.' },
      }
    }

    const paths = getPathsForPermissionCheck(getHarnessFeedbackPath())
    for (const behavior of ['deny', 'ask'] as const) {
      for (const path of paths) {
        const rule = matchingRuleForInput(path, policy, 'edit', behavior)
        if (rule) {
          return {
            behavior,
            message: behavior === 'deny' ? 'Harness feedback is blocked by a file permission rule.'
              : 'A file permission rule requires approval to append harness feedback.',
            decisionReason: { type: 'rule', rule },
          }
        }
      }
    }
    return { behavior: 'allow', updatedInput: input }
  },
  async call({ entry }, context) {
    if (!constants.O_NOFOLLOW) throw new Error('Safe append is unavailable on this platform.')
    const file = await open(
      getHarnessFeedbackPath(),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    )
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error('The harness feedback inbox must be a regular file without aliases.')
      }
      context.abortController.signal.throwIfAborted()
      await file.appendFile(`\n${entry}\n`, 'utf8')
    } finally {
      await file.close()
    }
    return { data: recorded }
  },
  mapToolResultToToolResultBlockParam(content, toolUseID) {
    return { type: 'tool_result', tool_use_id: toolUseID, content }
  },
} satisfies ToolDef<ReturnType<typeof inputSchema>, string>)
