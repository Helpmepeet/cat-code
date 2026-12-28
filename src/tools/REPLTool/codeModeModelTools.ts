import type { Tool, Tools, ToolUseContext } from '../../Tool.js'
import { REPL_TOOL_NAME, SCRIPT_FIRST_FILE_MUTATIONS } from './constants.js'
import type { Attachment } from '../../utils/attachments.js'
import type { Message } from '../../types/message.js'
import { codeModeMcpServerNames, isScriptFirstMcpToolEligible } from './codeModeTools.js'

const scriptFirstTools = new Set([
  'Bash', 'PowerShell', 'Read', 'Glob', 'Grep', ...SCRIPT_FIRST_FILE_MUTATIONS,
])

export function isScriptCodingTool(tool: Tool): boolean {
  return !tool.isMcp && !tool.mcpInfo && scriptFirstTools.has(tool.name)
}

export function isNativeScriptTool(tool: Tool): boolean {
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

function serverNames(names: string[]): string {
  const shown: string[] = []
  let remaining = 1024
  for (const name of names.sort()) {
    const label = JSON.stringify(name).replaceAll('<', '\\u003c')
    if (label.length > remaining) continue
    shown.push(label)
    remaining -= label.length + 2
  }
  if (shown.length < names.length) shown.push(`${names.length - shown.length} more`)
  return shown.join(', ')
}

// Use the same filtered tools as Script. A server may be connected in the
// parent while the current worker has no tools from it. Keep transient state
// out of the system prompt and repeat it only after a change or compaction.
export function codeModeServerUpdate(context: ToolUseContext, messages: readonly Message[]): Attachment | undefined {
  const { mcpClients, tools } = context.options
  let previous: string | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]!
    if (item.type !== 'attachment') continue
    const attachment = item.attachment as Attachment
    if (attachment.type === 'mcp_instructions_delta' && attachment.codeModeServerStatus) {
      previous = attachment.codeModeServerStatus
      break
    }
  }
  const clients = mcpClients ?? []
  if (!previous && !clients.length) return
  const callable = codeModeMcpServerNames(context)
  const active = clients.filter(c => c.type === 'connected' && callable.has(c.name)).map(c => c.name)
  const canDiscover = !context.agentId || tools.some(tool => tool.name === 'ToolSearch' && !tool.isMcp)
  const pending = canDiscover ? clients.filter(c => c.type === 'pending').map(c => c.name) : []
  if (!previous && !active.length && !pending.length) return
  const status = [
    active.length
      ? `Script can search MCP tools from ${serverNames(active)} with searchTools(query).`
      : 'Script has no MCP tools available right now.',
    ...(pending.length ? [`Searches may miss tools from servers still connecting, including ${serverNames(pending)}.`] : []),
  ].join(' ')
  if (status === previous) return
  return { type: 'mcp_instructions_delta', codeModeServerStatus: status, addedNames: [], addedBlocks: [], removedNames: [] }
}

export function usesScriptForCodingTools(tools: Tools): boolean {
  const builtIns = tools.filter(tool => !tool.isMcp && !tool.mcpInfo)
  return builtIns.some(tool => tool.name === REPL_TOOL_NAME) &&
    !builtIns.some(tool => !tool.shouldDefer && scriptFirstTools.has(tool.name))
}
