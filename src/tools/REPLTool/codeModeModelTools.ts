import type { Tool, Tools, ToolUseContext } from '../../Tool.js'
import { REPL_TOOL_NAME } from './constants.js'
import { isScriptFirstMcpToolEligible } from './codeModeTools.js'

const scriptFirstTools = new Set([
  'Bash', 'PowerShell', 'Read', 'Glob', 'Grep', 'Write', 'Edit',
  'apply_patch', 'NotebookEdit',
])

export function isScriptCodingTool(tool: Tool): boolean {
  return !tool.isMcp && !tool.mcpInfo && scriptFirstTools.has(tool.name)
}

function isNativeScriptTool(tool: Tool): boolean {
  return tool.name === REPL_TOOL_NAME && !tool.isMcp && !tool.mcpInfo
}

export function hasScriptTool(tools: Tools): boolean {
  return tools.some(isNativeScriptTool)
}

/** Project declarations, not permissions or the pool used inside Script. */
export function codeModeModelTools(context: ToolUseContext, enabled: boolean): Tools {
  const { tools } = context.options
  if (!enabled || !hasScriptTool(tools)) {
    return tools
  }
  return tools.filter(tool => {
    if (!tool.isMcp && !tool.mcpInfo) return !isScriptCodingTool(tool)
    return !isScriptFirstMcpToolEligible(tool, context, (identity, { config }) =>
      (config.scope === 'user' || config.scope === 'managed') &&
      'scriptFirstTools' in config && config.scriptFirstTools?.includes(identity.toolName) === true)
  }).map(tool => isNativeScriptTool(tool)
    // Script advertises shortcuts for its executable pool, including tools
    // removed from standalone declarations above.
    ? { ...tool, prompt: options => tool.prompt({ ...options, tools }) }
    : tool)
}

export function usesScriptForCodingTools(tools: Tools): boolean {
  const builtIns = tools.filter(tool => !tool.isMcp && !tool.mcpInfo)
  return builtIns.some(tool => tool.name === REPL_TOOL_NAME) &&
    !builtIns.some(tool => !tool.shouldDefer && scriptFirstTools.has(tool.name))
}
