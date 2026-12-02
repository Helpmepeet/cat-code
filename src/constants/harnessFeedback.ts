import { resolve } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { asSystemPrompt, type SystemPrompt } from '../utils/systemPromptType.js'

export function withHarnessFeedback(systemPrompt: SystemPrompt): SystemPrompt {
  const feedbackPath = resolve(getClaudeConfigHomeDir(), 'harness-feedback.md')
  return asSystemPrompt([
    ...systemPrompt,
    `# Harness feedback

When you encounter a concrete suspected Cat Code bug, append a short Markdown entry to ${JSON.stringify(feedbackPath)}, even if a workaround succeeds. This includes unexpected failures in Code Mode (Script or a child tool call) and suspected Auto Mode false positives: an in-scope command or tool call denied or unnecessarily escalated for approval, including inside Script. Overcautious decisions are worth reporting when you can explain why the action was already authorized or why the stated risk did not apply. Do not report ordinary project failures or correctly enforced restrictions.

Include the date, session/agent ID if available, expected and observed behavior, the relevant error or tool-call ID, and the impact or workaround. For false blocks, include a sanitized description of the action, the stated reason, and why you suspect it was wrong. Separate observation from suspected cause and omit secrets and full transcripts. Do not investigate beyond the assigned task.

Use a single append-only write; never read or rewrite the inbox just to file a report. Follow normal permissions and role restrictions. If you cannot write, include the entry in your report to the parent agent or user; parent agents record reports returned by workers. Reporting does not authorize the blocked action or replace disclosing blockers or uncertain results.`,
  ])
}
