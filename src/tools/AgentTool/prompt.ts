import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { hasEmbeddedSearchTools } from '../../utils/embeddedTools.js'
import { isEnvDefinedFalsy, isEnvTruthy } from '../../utils/envUtils.js'
import { isTeammate } from '../../utils/teammate.js'
import { isInProcessTeammate } from '../../utils/teammateContext.js'
import { FILE_READ_TOOL_NAME } from '../FileReadTool/prompt.js'
import { GREP_TOOL_NAME } from '../GrepTool/prompt.js'
import { SEND_MESSAGE_TOOL_NAME } from '../SendMessageTool/constants.js'
import { RESUME_AGENT_TOOL_NAME } from '../ResumeAgentTool/constants.js'
import { TASK_OUTPUT_TOOL_NAME } from '../TaskOutputTool/constants.js'
import { TASK_STOP_TOOL_NAME } from '../TaskStopTool/prompt.js'
import { AGENT_TOOL_NAME } from './constants.js'
import { isForkSubagentEnabled } from './forkSubagent.js'
import type { AgentContinuationCapabilities } from './agentToolUtils.js'
import type { AgentDefinition } from './loadAgentsDir.js'
import { type APIProvider } from '../../utils/model/providers.js'

function getToolsDescription(agent: AgentDefinition): string {
  if (agent.agentType === 'verification') {
    return 'Background verification tools when available: Script, Bash, Read, search, web and MCP. No direct edits, writes, agent launches or worker controls'
  }

  const { tools, disallowedTools } = agent
  const hasAllowlist = tools && tools.length > 0 && !tools.includes('*')
  const hasDenylist = disallowedTools && disallowedTools.length > 0

  if (hasAllowlist && hasDenylist) {
    // Both defined: filter allowlist by denylist to match runtime behavior
    const denySet = new Set(disallowedTools)
    const effectiveTools = tools.filter(t => !denySet.has(t))
    if (effectiveTools.length === 0) {
      return 'None'
    }
    return effectiveTools.join(', ')
  } else if (hasAllowlist) {
    // Allowlist only: show the specific tools available
    return tools.join(', ')
  } else if (hasDenylist) {
    return `Worker-permitted tools except ${disallowedTools.join(', ')}, subject to runtime availability`
  }
  return 'Worker-permitted tools subject to role and runtime availability'
}

/**
 * Format one agent line for the agent_listing_delta attachment message:
 * `- type: whenToUse (Tools: ...)`.
 */
export function formatAgentLine(agent: AgentDefinition): string {
  const toolsDescription = getToolsDescription(agent)
  return `- ${agent.agentType}: ${agent.whenToUse} (Tools: ${toolsDescription})`
}

/**
 * Whether the agent list should be injected as an attachment message instead
 * of embedded in the tool description. When true, getPrompt() returns a static
 * description and attachments.ts emits an agent_listing_delta attachment.
 *
 * The dynamic agent list was ~10.2% of fleet cache_creation tokens: MCP async
 * connect, /reload-plugins, or permission-mode changes mutate the list →
 * description changes → full tool-schema cache bust.
 *
 * Override with CLAUDE_CODE_AGENT_LIST_IN_MESSAGES=true/false for testing.
 */
export function shouldInjectAgentListInMessages(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES)) return true
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES))
    return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_agent_list_attach', false)
}

export async function getPrompt(
  agentDefinitions: AgentDefinition[],
  isCoordinator?: boolean,
  allowedAgentTypes?: string[],
  provider?: APIProvider,
  capabilities?: AgentContinuationCapabilities,
): Promise<string> {
  // Undefined capabilities means an older call site that hasn't been wired
  // to pass them — default to "everything available" rather than the
  // conservative default used for persisted result rendering, since
  // AgentTool.tsx's own prompt() always passes real capabilities now and an
  // unknown/other caller shouldn't have guidance silently stripped.
  const canResumeAgent = capabilities?.canResumeAgent ?? true
  const canSendMessage = capabilities?.canSendMessage ?? true
  const canStopTask = capabilities?.canStopTask ?? true
  // Filter agents by allowed types when Agent(x,y) restricts which agents can be spawned
  const effectiveAgents = allowedAgentTypes
    ? agentDefinitions.filter(a => allowedAgentTypes.includes(a.agentType))
    : agentDefinitions

  // Fork subagent feature: when enabled, insert the "When to fork" section
  // (fork semantics, directive-style prompts) and swap in fork-aware examples.
  const forkEnabled = isForkSubagentEnabled()

  const delegationGuidance = `DELEGATION BOUNDARIES:
- Delegate only as permitted. Profile descriptions do not override user intent, permissions or delegation rules.
- When the selected worker is in the same capability tier or stronger for the task, let it investigate, synthesize findings, and choose its approach within that scope. Supply exact implementation steps when the user requires them or they are already decided.
- For a weaker worker, narrow the assignment and provide more concrete guidance where needed. Do not infer capability from price alone; if relative capability is unknown, state what is known and provide enough context without inventing a model ranking.
- Freedom to choose a method does not expand permissions or the assigned scope. Check findings against evidence and inspect actual changes before reporting completion. Resolve material doubts without routinely repeating the work.`

  const whenToForkSection = forkEnabled
    ? `

## When to fork

Fork yourself (omit \`subagent_type\`) when the intermediate tool output isn't worth keeping in your context. The criterion is qualitative — "will I need this output again" — not task size.
- **Research**: fork open-ended questions. If research can be broken into independent questions, launch parallel forks in one message. A fork beats a fresh subagent for this — it inherits context and shares your cache.
- **Implementation**: prefer to fork implementation work that requires more than a couple of edits. A fork may investigate and implement within the assigned scope.

Forks are cheap because they share your prompt cache. Don't set \`model\` on a fork — a different model can't reuse the parent's cache. Pass a short \`name\` (one or two words, lowercase) so the user can see the fork in the teams panel and steer it mid-run.

**Don't peek.** The tool result includes an \`output_file\` path, but it is a debug transcript path — do not use it for progress or results. If your next step depends on the fork's result before the completion notification arrives, use ${TASK_OUTPUT_TOOL_NAME} with \`block=true\`. Inspect the transcript only when the user explicitly asks for raw transcript forensics. Pulling transcript content mid-flight brings the fork's tool noise into your context, which defeats the point of forking.

**Don't race.** After launching, you know nothing about what the fork found. Never fabricate or predict fork results in any format — not as prose, summary, or structured output. The notification arrives as a user-role message in a later turn; it is never something you write yourself. If the user asks a follow-up before the notification lands, tell them the fork is still running — give status, not a guess.

**Writing a fork prompt.** Since the fork inherits your context, the prompt is a *directive* — what to do, not what the situation is. Be specific about scope: what's in, what's out, what another agent is handling. Don't re-explain background.
`
    : ''

  const writingThePromptSection = `

## Writing the prompt

Give a bounded objective, constraints and acceptance criteria. Say whether edits are authorized. Fresh workers do not inherit your conversation history or skills loaded there. Include relevant context and skill instructions. Forks inherit context and need only the remaining assignment. Specify a report format only if needed.

Ordinary workers receive loaded instruction files. Explore and Plan normally omit that context. Role and runtime restrict worker tools even with "*". Skill requires an explicit grant.

Workers cannot use AskUserQuestion and background workers normally cannot show permission dialogs. Blockers return to you. Resolve them before ${canResumeAgent ? 'resuming or replacing' : 'replacing'} a worker. ask_parent_session ends the worker's run and forks report blockers in their structured result.
`

  const isGPTPromptStyle = provider === 'openai'

  const forkExamplesGPT = `Example usage:

user: "What's left on this branch before we can ship?"
assistant: [Forking — survey question, I want the punch list not the git output in my context.]
${AGENT_TOOL_NAME}({
  name: "ship-audit",
  description: "Branch ship-readiness audit",
  prompt: "Audit what's left before this branch can ship. Check: uncommitted changes, commits ahead of main, whether tests exist, whether the GrowthBook gate is wired up, whether CI-relevant files changed. Report a punch list — done vs. missing. Under 200 words."
})
assistant: Ship-readiness audit running.
[Turn ends here. The coordinator knows nothing about the findings yet. What follows is a SEPARATE turn — the notification arrives from outside, as a user-role message. It is not something the coordinator writes.]
[later turn — notification arrives as user message]
assistant: Audit's back. Three blockers: no tests for the new prompt path, GrowthBook gate wired but not in build_flags.yaml, and one uncommitted file.

---

user: "so is the gate wired up or not"
[User asks mid-wait. The audit fork was launched to answer exactly this, and it hasn't returned. The coordinator does not have this answer. Give status, not a fabricated result.]
assistant: Still waiting on the audit — that's one of the things it's checking. Should land shortly.

---

user: "Can you get a second opinion on whether this migration is safe?"
assistant: [Spawning code-reviewer — it won't see my analysis, so it gives an independent read.]
${AGENT_TOOL_NAME}({
  name: "migration-review",
  description: "Independent migration review",
  subagent_type: "code-reviewer",
  prompt: "Review migration 0042_user_schema.sql for safety. Context: we're adding a NOT NULL column to a 50M-row table. Existing rows get a backfill default. I want a second opinion on whether the backfill approach is safe under concurrent writes — I've checked locking behavior but want independent verification. Report: is this safe, and if not, what specifically breaks?"
})
`

  const forkExamplesClaude = `Example usage:

<example>
user: "What's left on this branch before we can ship?"
assistant: <thinking>Forking this — it's a survey question. I want the punch list, not the git output in my context.</thinking>
${AGENT_TOOL_NAME}({
  name: "ship-audit",
  description: "Branch ship-readiness audit",
  prompt: "Audit what's left before this branch can ship. Check: uncommitted changes, commits ahead of main, whether tests exist, whether the GrowthBook gate is wired up, whether CI-relevant files changed. Report a punch list — done vs. missing. Under 200 words."
})
assistant: Ship-readiness audit running.
<commentary>
Turn ends here. The coordinator knows nothing about the findings yet. What follows is a SEPARATE turn — the notification arrives from outside, as a user-role message. It is not something the coordinator writes.
</commentary>
[later turn — notification arrives as user message]
assistant: Audit's back. Three blockers: no tests for the new prompt path, GrowthBook gate wired but not in build_flags.yaml, and one uncommitted file.
</example>

<example>
user: "so is the gate wired up or not"
<commentary>
User asks mid-wait. The audit fork was launched to answer exactly this, and it hasn't returned. The coordinator does not have this answer. Give status, not a fabricated result.
</commentary>
assistant: Still waiting on the audit — that's one of the things it's checking. Should land shortly.
</example>

<example>
user: "Can you get a second opinion on whether this migration is safe?"
assistant: <thinking>I'll ask the code-reviewer agent — it won't see my analysis, so it can give an independent read.</thinking>
<commentary>
A subagent_type is specified, so the agent starts fresh. It needs full context in the prompt. The briefing explains what to assess and why.
</commentary>
${AGENT_TOOL_NAME}({
  name: "migration-review",
  description: "Independent migration review",
  subagent_type: "code-reviewer",
  prompt: "Review migration 0042_user_schema.sql for safety. Context: we're adding a NOT NULL column to a 50M-row table. Existing rows get a backfill default. I want a second opinion on whether the backfill approach is safe under concurrent writes — I've checked locking behavior but want independent verification. Report: is this safe, and if not, what specifically breaks?"
})
</example>
`

  const forkExamples = isGPTPromptStyle ? forkExamplesGPT : forkExamplesClaude

  // When the gate is on, the agent list lives in an agent_listing_delta
  // attachment (see attachments.ts) instead of inline here. This keeps the
  // tool description static across MCP/plugin/permission changes so the
  // tools-block prompt cache doesn't bust every time an agent loads.
  const listViaAttachment = shouldInjectAgentListInMessages()

  const agentListSection = listViaAttachment
    ? `Available agent types are listed in <system-reminder> messages in the conversation.`
    : `Available profiles and tools:
${effectiveAgents.map(agent => formatAgentLine(agent)).join('\n')}`

  const selection = forkEnabled
    ? 'Omit subagent_type for ordinary delegation. This starts a fork with your conversation history. Set subagent_type only when a specific profile is requested or its capabilities are needed.'
    : listViaAttachment
      ? 'Omit subagent_type for ordinary delegation when general-purpose is listed. This starts a fresh worker. Select a named profile only when the default is unavailable, a specific profile is requested, or its capabilities are needed.'
    : effectiveAgents.some(agent => agent.agentType === 'general-purpose')
      ? 'Omit subagent_type for ordinary delegation. A fresh general-purpose worker handles the assignment. Set subagent_type only when a specific profile is requested or its capabilities are needed.'
      : 'The default general-purpose worker is not available here. If delegation is justified, select a profile from the available list.'
  const verificationGuidance = 'Delegate verification only when the user explicitly asks for an independent check. Use the verification profile if available. Never substitute a worker with broader access.'

  // Shared core prompt used by both coordinator and non-coordinator modes
  const shared = isGPTPromptStyle
    ? `Delegate bounded tasks that benefit from parallel work, separate context or a specific worker capability.

${agentListSection}

AGENT SELECTION:
${selection}
${verificationGuidance}`
    : `Launch a new agent to handle complex, multi-step tasks autonomously.

The ${AGENT_TOOL_NAME} tool delegates bounded work in a separate context. Named worker profiles can have different capabilities and tools.

${agentListSection}

${selection}
${verificationGuidance}`

  if (isCoordinator) {
    return `${shared}\n\n${delegationGuidance}${writingThePromptSection}`
  }

  const embedded = hasEmbeddedSearchTools()
  // The "class Foo" example is a content search, so both paths point at a
  // content searcher: embedded builds have no dedicated Grep tool and use grep
  // via Bash; everywhere else uses the Grep tool. Glob matches file names only.
  const contentSearchHint = embedded
    ? '`grep` via the Bash tool'
    : `the ${GREP_TOOL_NAME} tool`
  const whenNotToUseSection = forkEnabled
    ? ''
    : isGPTPromptStyle
      ? `
- Handle file reads and narrow searches yourself. If searching for a specific class definition like "class Foo", search directly (e.g., ${contentSearchHint}) through your available tools.`
      : `
When NOT to use the ${AGENT_TOOL_NAME} tool:
- If you want to read a specific file path, read directly (e.g., ${FILE_READ_TOOL_NAME}) instead of using ${AGENT_TOOL_NAME}
- If you are searching for a specific class definition like "class Foo", search directly (e.g., ${contentSearchHint}) instead
- If you are searching for code within a specific file or set of 2-3 files, inspect directly (e.g., ${FILE_READ_TOOL_NAME}) instead of using ${AGENT_TOOL_NAME}
`

  const usageHeader = isGPTPromptStyle ? 'USAGE RULES:' : 'Usage notes:'

  // Non-coordinator gets the full prompt with all sections
  return `${shared}

${delegationGuidance}${whenNotToUseSection}

${usageHeader}
- The worker returns one message to you. Summarize relevant results for the user, who cannot see that reply.${
    // eslint-disable-next-line custom-rules/no-process-env-top-level
    !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS) &&
    !isInProcessTeammate() &&
    !forkEnabled
      ? `
- **Foreground vs background** Use foreground when you need the result to proceed. Set run_in_background for independent work or to let the user continue. Some profiles require background execution when available. Await automatic notification without sleeping, polling or checking progress.`
      : ''
  }
${canStopTask ? `- To stop a running background agent, use ${TASK_STOP_TOOL_NAME} with \`task_id\` set to the \`agentId\` returned by ${AGENT_TOOL_NAME}.${canSendMessage ? ` ${SEND_MESSAGE_TOOL_NAME} does not cancel it.` : ''}\n` : ''}- ${
    canResumeAgent
      ? `For stopped workers, use ${RESUME_AGENT_TOOL_NAME} with ID or name in \`agentId\` to keep context.`
      : `${RESUME_AGENT_TOOL_NAME} is unavailable. Replace stopped workers with a fresh ${AGENT_TOOL_NAME}.`
  }${canSendMessage ? ` ${SEND_MESSAGE_TOOL_NAME} targets running workers. Normal messages queue for their next model round without interrupting.` : ''}
- When the user requests parallel launches, you must send a single message with multiple ${AGENT_TOOL_NAME} tool use content blocks. For example, launch build and test workers together.
- \`isolation: "worktree"\` creates a temporary git worktree. Unchanged worktrees are cleaned up automatically. Otherwise the result includes the path and branch.${
    process.env.USER_TYPE === 'ant'
      ? `\n- You can set \`isolation: "remote"\` to run the agent in a remote CCR environment. This is always a background task; you'll be notified when it completes. Use for long-running tasks that need a fresh sandbox.`
      : ''
  }${
    isInProcessTeammate()
      ? `
- The run_in_background, name, team_name, and mode parameters are not available in this context. Only synchronous subagents are supported.`
      : isTeammate()
        ? `
- The name, team_name, and mode parameters are not available in this context — teammates cannot spawn other teammates. Omit them to spawn a subagent.`
        : ''
  }${whenToForkSection}${writingThePromptSection}${forkEnabled ? `\n\n${forkExamples}` : ''}`
}
