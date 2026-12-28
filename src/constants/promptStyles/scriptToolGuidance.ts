import { REPL_TOOL_NAME } from '../../tools/REPLTool/constants.js'
import { asSystemPrompt, type SystemPrompt } from '../../utils/systemPromptType.js'

const introduction = `${REPL_TOOL_NAME} runs JavaScript over your granted tools and returns selected output.`
const workflow = [
  `Use ${REPL_TOOL_NAME} as a persistent programming environment, not just a tool launcher. Carry work through to the next decision that requires your judgment. When the next steps follow from intermediate results, derive and execute them in JavaScript in the same cell rather than returning the results just to issue another call.`,
  'Retain useful intermediate results and functions across cells. Process, correlate and filter data in JavaScript, returning only the evidence you need to reason further. Check results before relying on them, including inside reusable helpers. Distinguish empty results from failed or incomplete operations.',
  'Keep independent reads separate so each outcome is visible. Use Promise.all to overlap them and await dependencies. Prefer the simplest effective approach: a single command or a pipeline whose stages feed each other can be enough.',
  `${REPL_TOOL_NAME} is working code, not deliverable code. Favor concise, direct expressions over polished formatting, documentation, or unnecessary abstractions, while keeping the logic and effects clear.`,
].join('\n - ')

export const DIRECT_SCRIPT_TOOL_GUIDANCE = `${introduction} Use it for multi-step workflows or filtering large results. The direct coding tools remain available. ${workflow}`

const scriptFirstGuidance = `Use ${REPL_TOOL_NAME} for granted file and shell operations.`
export const DIRECT_GPT_BATCHING = 'Issue independent tool calls together in one turn.'
export const DIRECT_CLAUDE_BATCHING = 'You can call multiple tools in a single response. If you intend to call multiple tools and there are no dependencies between them, make all independent tool calls in parallel. Maximize use of parallel tool calls where possible to increase efficiency. However, if some tool calls depend on previous calls to inform dependent values, do NOT call these tools in parallel and instead call them sequentially. For instance, if one operation must complete before another starts, run these operations sequentially instead. Never run file edits concurrently when their paths overlap; sequence them and re-read before the next edit.'

const directLine = `\n - ${DIRECT_SCRIPT_TOOL_GUIDANCE}\n`

function scriptSection(systemPrompt: SystemPrompt): number {
  return systemPrompt.findIndex(part =>
    /^# using your tools\n/i.test(part) && part.includes(directLine),
  )
}

// The base prompt is built before the session's Code Mode preference is loaded.
export function withoutScriptToolGuidance(systemPrompt: SystemPrompt): SystemPrompt {
  const section = scriptSection(systemPrompt)
  if (section === -1) return systemPrompt
  const updated = [...systemPrompt]
  updated[section] = updated[section]!.replace(directLine, '\n')
  return asSystemPrompt(updated)
}

export function withScriptFirstToolGuidance(systemPrompt: SystemPrompt, gpt: boolean): SystemPrompt {
  const section = scriptSection(systemPrompt)
  if (section === -1) return asSystemPrompt([
    ...systemPrompt,
    `# Using Your Tools\n - ${scriptFirstGuidance}\n - ${workflow}`,
  ])

  const updated = [...systemPrompt]
  updated[section] = updated[section]!.replace(directLine, `\n - ${scriptFirstGuidance}\n - ${workflow}\n`)
  if (gpt) {
    updated[section] = updated[section]!.replace(`\n - ${DIRECT_GPT_BATCHING}`, '')
  } else {
    updated[section] = updated[section]!
      .replace(/\n - Available file tools:(?:\n  - [^\n]+)+/, '')
      .replace('\n - Bash: shell commands.', '')
      .replace(DIRECT_CLAUDE_BATCHING, 'Await dependent results. Sequence edits to overlapping paths and reread before the next edit.')
  }
  return asSystemPrompt(updated)
}
