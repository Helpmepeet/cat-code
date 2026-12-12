import { findToolByName, type Tool, type ToolPermissionContext, type Tools } from '../../Tool.js'
import { getDenyRuleForTool } from '../../utils/permissions/permissions.js'
import { BashTool } from '../BashTool/BashTool.js'
import { FileEditTool } from '../FileEditTool/FileEditTool.js'
import { FilePatchTool } from '../FilePatchTool/FilePatchTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { FileWriteTool } from '../FileWriteTool/FileWriteTool.js'
import { TASK_OUTPUT_TOOL_NAME } from '../TaskOutputTool/constants.js'
import { POLL_TOOL_NAME } from '../PollTool/constants.js'
import { AGENT_TOOL_NAME } from '../AgentTool/constants.js'

/** Use the same actual tools and deny rules for the description and the VM.
 * These are declarations only. Every invocation still needs live admission. */
export function codeModeCapabilities(tools: Tools, policy?: ToolPermissionContext) {
  const granted = (tool: Tool | undefined) => Boolean(policy && tool && !tool.isMcp && !tool.mcpInfo &&
    findToolByName(tools, tool.name) === tool && !getDenyRuleForTool(policy, tool))
  const hasRead = granted(FileReadTool)
  const hasPatch = granted(FilePatchTool)
  const nativeEdit = granted(FileEditTool)
  // A patch-only provider can project exact replacements through its existing
  // grants. Never route around a missing permission for a present Edit tool.
  const patchEdit = hasPatch && hasRead && !findToolByName(tools, FileEditTool.name) &&
    !!policy && !getDenyRuleForTool(policy, FileEditTool)
  return {
    hasBash: granted(BashTool), hasRead, hasWrite: granted(FileWriteTool),
    hasEdit: nativeEdit || patchEdit, hasPatch, patchEdit,
    hasTaskOutput: granted(findToolByName(tools, TASK_OUTPUT_TOOL_NAME)),
    hasPoll: granted(findToolByName(tools, POLL_TOOL_NAME)),
    hasAgent: granted(findToolByName(tools, AGENT_TOOL_NAME)),
  }
}

export type CodeModeCapabilities = ReturnType<typeof codeModeCapabilities>
