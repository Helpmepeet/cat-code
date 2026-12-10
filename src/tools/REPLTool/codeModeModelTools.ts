import type { Tools, ToolUseContext } from '../../Tool.js'
import { REPL_TOOL_NAME } from './constants.js'
import { isScriptFirstMcpToolEligible } from './codeModeTools.js'

const scriptFirstTools = new Set([
  'Bash', 'PowerShell', 'Read', 'Glob', 'Grep', 'Write', 'Edit',
  'apply_patch', 'NotebookEdit',
])

export function hasScriptTool(tools: Tools): boolean {
  return tools.some(tool => tool.name === REPL_TOOL_NAME && !tool.isMcp && !tool.mcpInfo)
}

/** Project declarations, not permissions or the pool used inside Script. */
export function codeModeModelTools(context: ToolUseContext, enabled: boolean): Tools {
  const { tools } = context.options
  if (!enabled || !hasScriptTool(tools)) {
    return tools
  }
  return tools.filter(tool => {
    if (!tool.isMcp && !tool.mcpInfo) return !scriptFirstTools.has(tool.name)
    return !isScriptFirstMcpToolEligible(tool, context, (identity, { config }) =>
      (config.scope === 'user' || config.scope === 'managed') &&
      'scriptFirstTools' in config && config.scriptFirstTools?.includes(identity.toolName) === true)
  })
}

export function usesScriptForCodingTools(tools: Tools): boolean {
  const builtIns = tools.filter(tool => !tool.isMcp && !tool.mcpInfo)
  return builtIns.some(tool => tool.name === REPL_TOOL_NAME) &&
    !builtIns.some(tool => !tool.shouldDefer && scriptFirstTools.has(tool.name))
}
