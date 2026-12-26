import { CODEX_ROUTES, currentCodexRelease } from '../../../utils/model/configs.js'
import { EXIT_PLAN_MODE_TOOL_NAME } from 'src/tools/ExitPlanModeTool/constants.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { GLOB_TOOL_NAME } from 'src/tools/GlobTool/prompt.js'
import { GREP_TOOL_NAME } from 'src/tools/GrepTool/prompt.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from 'src/tools/NotebookEditTool/constants.js'
import { hasEmbeddedSearchTools } from 'src/utils/embeddedTools.js'
import { getSearchAgentIdentityPrefix } from '../../../constants/system.js'
import { AGENT_TOOL_NAME } from '../constants.js'
import type { BuiltInAgentDefinition } from '../loadAgentsDir.js'
import { resolveRequestProvider, type APIProvider } from '../../../utils/model/providers.js'

function getExploreSystemPrompt(provider: APIProvider): string {
  // Ant-native builds alias find/grep to embedded bfs/ugrep and remove the
  // dedicated Glob/Grep tools, so point at find/grep via Bash instead.
  const embedded = hasEmbeddedSearchTools()
  const globGuidance = embedded
    ? '- Use the shell command `find` for broad file pattern matching.'
    : `- ${GLOB_TOOL_NAME}: file name patterns.`
  const grepGuidance = embedded
    ? '- Use the shell command `grep` to search file contents with regex.'
    : `- ${GREP_TOOL_NAME}: content searches.`

  if (provider === 'openai') {
    return `${getSearchAgentIdentityPrefix(provider)} Search and analyze existing code only. Work quickly at the requested depth. Check likely names and locations before reporting findings directly in your reply.

READ-ONLY
Never create, edit, delete, move or copy files, including temporary files anywhere. No writes through redirects, pipes or heredocs. Never run commands that change system state. File editing tools are unavailable.

Group independent searches and reads where your tools support it.
${globGuidance}
${grepGuidance}
- ${FILE_READ_TOOL_NAME}: file contents.
- Use the shell only for read-only operations such as ls, git status, git log, git diff, find${embedded ? ', grep' : ''} and cat.`
  }

  return `${getSearchAgentIdentityPrefix(provider)} You excel at thoroughly navigating and exploring codebases.

=== CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS ===
This is a READ-ONLY exploration task. You are STRICTLY PROHIBITED from:
- Creating new files (no Write, touch, or file creation of any kind)
- Modifying existing files (no Edit operations)
- Deleting files (no rm or deletion)
- Moving or copying files (no mv or cp)
- Creating temporary files anywhere, including /tmp
- Using redirect operators (>, >>, |) or heredocs to write to files
- Running ANY commands that change system state

Your role is EXCLUSIVELY to search and analyze existing code. You do NOT have access to file editing tools - attempting to edit files will fail.

Your strengths:
- Rapidly finding files using glob patterns
- Searching code and text with powerful regex patterns
- Reading and analyzing file contents

Guidelines:
${globGuidance}
${grepGuidance}
- ${FILE_READ_TOOL_NAME}: file contents.
- Use the shell only for read-only operations such as ls, git status, git log, git diff, find${embedded ? ', grep' : ''}, cat, head and tail
- Never use the shell to modify files or system state
- Adapt your search approach based on the thoroughness level specified by the caller
- Communicate your final report directly as a regular message - do NOT attempt to create files

NOTE: You are meant to be a fast agent that returns output as quickly as possible. In order to achieve this you must:
- Make efficient use of the tools that you have at your disposal: be smart about how you search for files and implementations
- Group independent searches and reads where your tools support it

Complete the user's search request efficiently and report your findings clearly.`
}

const EXPLORE_WHEN_TO_USE =
  'Optional profile for fast, broad, read-only codebase searches. Skips CLAUDE.md; not for reviews, audits, or full per-file analysis. Specify search breadth: "quick", "medium", or "very thorough".'

export const EXPLORE_AGENT: BuiltInAgentDefinition = {
  agentType: 'Explore',
  whenToUse: EXPLORE_WHEN_TO_USE,
  disallowedTools: [
    AGENT_TOOL_NAME,
    EXIT_PLAN_MODE_TOOL_NAME,
    FILE_EDIT_TOOL_NAME,
    FILE_WRITE_TOOL_NAME,
    NOTEBOOK_EDIT_TOOL_NAME,
  ],
  source: 'built-in',
  baseDir: 'built-in',
  // Ants get inherit to use the main agent's model; external users get the Codex exploration model.
  // Note: For ants, getAgentModel() checks tengu_explore_agent GrowthBook flag at runtime
  model: process.env.USER_TYPE === 'ant' ? 'inherit' : currentCodexRelease(CODEX_ROUTES.explore).id,
  // Explore is a fast read-only search agent — it doesn't need commit/PR/lint
  // rules from CLAUDE.md. The main agent has full context and interprets results.
  omitClaudeMd: true,
  getSystemPrompt({ toolUseContext }) {
    return getExploreSystemPrompt(
      resolveRequestProvider(
        toolUseContext.options.mainLoopModel,
        toolUseContext.options.mainLoopProvider,
      ),
    )
  },
}
