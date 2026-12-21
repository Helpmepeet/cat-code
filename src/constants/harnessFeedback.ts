import { resolve } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { asSystemPrompt, type SystemPrompt } from '../utils/systemPromptType.js'

export const REPORT_HARNESS_FEEDBACK_TOOL_NAME = 'ReportHarnessFeedback'

export function getHarnessFeedbackPath(): string {
  return resolve(getClaudeConfigHomeDir(), 'harness-feedback.md')
}

export function withHarnessFeedback(systemPrompt: SystemPrompt): SystemPrompt {
  return asSystemPrompt([
    ...systemPrompt,
    `# Harness feedback

If a concrete suspected Cat Code bug comes up while you are doing your assigned work, use ${REPORT_HARNESS_FEEDBACK_TOOL_NAME} with a short Markdown entry, even if a workaround succeeds. This includes unexpected failures in Code Mode (Script or a child tool call) and suspected Auto Mode false positives: an in-scope command or tool call denied or unnecessarily escalated for approval, including inside Script. Overcautious decisions are worth reporting when you can explain why the action was already authorized or why the stated risk did not apply. Do not report ordinary project failures or correctly enforced restrictions.

Do not look for bugs to fill the inbox. Do not report findings from code reads, audits, or deliberately constructed probes alone. If you investigate an incident from ordinary use, include what you learn as a follow-up to that incident, not a new report.

Include the date, session/agent ID if available, expected and observed behavior, the relevant error or tool-call ID, and the impact or workaround. For false blocks, include a sanitized description of the action, the stated reason, and why you suspect it was wrong. Separate observation from suspected cause and omit secrets and full transcripts. Do not investigate beyond the assigned task.

The tool makes a single append-only write to ${JSON.stringify(getHarnessFeedbackPath())}. Follow normal permissions and role restrictions. If the tool is unavailable or the report cannot be recorded, include the entry in your report to the parent agent or user. Parent agents record worker reports that meet the same criteria. Reporting does not authorize the blocked action or replace disclosing blockers or uncertain results.`,
  ])
}
