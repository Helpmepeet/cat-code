import { isPersistentClockTool } from '../../utils/clockToolNames.js'
import { findToolByName, toolMatchesName, type Tool, type ToolUseContext, type Tools } from '../../Tool.js'
import { zodToJsonSchema } from '../../utils/zodToJsonSchema.js'
import { getDenyRuleForTool } from '../../utils/permissions/permissions.js'
import { createHash } from 'node:crypto'
import { DEFAULT_LIMITS, RuntimeRequestError, encode } from './runtime/protocol.js'
import { isCuaDriverToolCall } from '../../utils/cuaDriver/guard.js'
import { getBashPrompt } from '../BashTool/prompt.js'
import { BashTool } from '../BashTool/BashTool.js'
import { BASH_TOOL_NAME } from '../BashTool/toolName.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { FileEditTool } from '../FileEditTool/FileEditTool.js'
import { FilePatchTool } from '../FilePatchTool/FilePatchTool.js'
import { getFilePatchToolDescription } from '../FilePatchTool/prompt.js'
import { FileWriteTool } from '../FileWriteTool/FileWriteTool.js'
import { editGuidance, fileGuidance, shellGuidance, writeGuidance } from './codeModePrompt.js'
import { codeModeCapabilities } from './codeModeCapabilities.js'

export const MAX_CODE_MODE_TOOL_NAME_CHARS = 512

export type CodeModeNamedTool = { name: string; mcp: boolean }

function getScriptSyntax(tool: Tool, context: ToolUseContext): string | undefined {
  if (tool === BashTool) return [
    shellGuidance,
    'In Script, await sh`command`.text() returns complete inline text, including merged stdout and stderr. Inspect the result of await sh`command` for savedOutput:{path,bytes} and dataComplete:false when saved.',
    'For sh use strings, finite numbers or nonempty arrays of them. Use a standalone -- before arguments starting with - if supported. Do not attach text or a wildcard to an interpolation.',
    'To expand a shell variable write "$HOME" or escape the template opener as "\\${HOME}".',
  ].join('\n')
  if (tool === FileReadTool) return fileGuidance
  if (tool === FileWriteTool) return writeGuidance
  if (tool !== FileEditTool && tool !== FilePatchTool) return undefined
  const grants = codeModeCapabilities(context.options.tools, context.getAppState().toolPermissionContext)
  if (tool === FileEditTool) return editGuidance(grants.hasRead)
  if (tool === FilePatchTool) return [
    ...(grants.patchEdit ? [editGuidance(true)] : []),
    'In Script, build the patch envelope as ordinary quoted JavaScript lines joined with "\\n", then await tools.call({name:"apply_patch",input:{input:patch}}).',
    'Escape the quote delimiting the JavaScript string and double each literal backslash. Backticks and ${...} are literal in ordinary quoted strings.',
  ].join('\n')
  return undefined
}

type DescriptionEntry = {
  policy: ReturnType<ToolUseContext['getAppState']>['toolPermissionContext']
  tools: Tools
  agents: ToolUseContext['options']['agentDefinitions']['activeAgents']
  allowed: ToolUseContext['options']['agentDefinitions']['allowedAgentTypes']
  provider: ToolUseContext['options']['mainLoopProvider']
  value: Promise<string>
}
const descriptions = new WeakMap<Tool, WeakMap<object, DescriptionEntry>>()

function currentToolDescription(tool: Tool, context: ToolUseContext): Promise<string> {
  const options = context.options
  const policy = context.getAppState().toolPermissionContext
  const agents = options.agentDefinitions.activeAgents
  const allowed = options.agentDefinitions.allowedAgentTypes
  let entries = descriptions.get(tool)
  if (!entries) { entries = new WeakMap(); descriptions.set(tool, entries) }
  const cached = entries.get(options)
  if (cached && cached.policy === policy && cached.tools === options.tools &&
      cached.agents === agents && cached.allowed === allowed && cached.provider === options.mainLoopProvider) return cached.value
  const value = Promise.resolve().then(() => {
    if (tool === FilePatchTool) return getFilePatchToolDescription('script')
    if (tool.name === BASH_TOOL_NAME && !tool.isMcp && !tool.mcpInfo) return getBashPrompt(options.mainLoopProvider, 'script')
    return tool.prompt({
      getToolPermissionContext: async () => policy, tools: options.tools, agents,
      allowedAgentTypes: allowed, provider: options.mainLoopProvider,
    })
  }).catch(error => { entries!.delete(options); throw error })
  entries.set(options, { policy, tools: options.tools, agents, allowed, provider: options.mainLoopProvider, value })
  return value
}

type ToolDescription = { description: string; descriptionError?: string }

async function scriptDescription(tool: Tool, context: ToolUseContext, named = false): Promise<ToolDescription> {
  let description = ''
  let descriptionError: string | undefined
  try {
    // The MCP adapter keeps the sanitized original in description(). Its
    // provider prompt is independently capped for declaration budgets.
    description = named && (tool.isMcp || tool.mcpInfo)
      ? await tool.description(undefined, {
        isNonInteractiveSession: context.options.isNonInteractiveSession,
        toolPermissionContext: context.getAppState().toolPermissionContext,
        tools: context.options.tools,
      })
      : await currentToolDescription(tool, context)
  } catch {
    descriptionError = 'Description is unavailable'
  }
  const syntax = getScriptSyntax(tool, context)
  if (syntax) description = named || !description ? [syntax, description].filter(Boolean).join('\n\n')
    : `${description}\n\n${syntax}`
  return { description, ...(descriptionError ? { descriptionError } : {}) }
}

/** Compatibility, not authority: callers must still enter runToolUse. */
const directOnly = new Map<string, string>([
  ['REPL', 'Recursive interpreter execution is not supported'],
  ['Poll', 'Poll waits between Scripts. Call it directly to leave the interpreter free.'],
  ['ToolSearch', 'Use await searchTools(query) or await describeTool(name). Also available: tools.discover({op:"search",query:"..."}) and tools.discover({op:"describe",name:"..."}) inside Code Mode'],
  ['AskUserQuestion', 'Human answers require a new model decision'],
  ['AskParentSession', 'Human or parent answers require a new model decision'],
  ['ask_parent_session', 'Human or parent answers require a new model decision'],
  ['EnterPlanMode', 'Changes the permission scope of the running script'],
  ['ExitPlanMode', 'Changes the permission scope of the running script'],
  ['EnterWorktree', 'Changes workspace and runtime ownership'],
  ['ExitWorktree', 'Changes workspace and runtime ownership'],
  ['Config', 'Changes engine authority or session configuration'],
  ['CreateGoal', 'Changes the running thread goal and budgets'],
  ['UpdateGoal', 'Changes the running thread goal and budgets'],
  ['TeamCreate', 'Changes worker ownership'],
  ['TeamDelete', 'Changes worker ownership'],
  ['JumpToProject', 'Changes workspace and runtime ownership'],
  ['BrowserNavigate', 'Browser control requires direct interaction'],
  ['BrowserRead', 'Browser control requires direct interaction'],
  ['BrowserScreenshot', 'Browser media requires direct delivery'],
  ['BrowserAct', 'Browser control requires direct interaction'],
  ['WebBrowser', 'Browser control requires direct interaction'],
  ['GenerateImage', 'Generated media requires direct delivery'],
])

export function codeModeExclusion(tool: Tool, context?: ToolUseContext): string | undefined {
  if (tool.name.length > MAX_CODE_MODE_TOOL_NAME_CHARS) return 'Tool identity exceeds the isolated bridge name limit'
  const server = tool.mcpInfo?.serverName.toLowerCase()
  if (server && ['codex-computer-use', 'claude-in-chrome', 'computer', 'cua'].includes(server)) {
    return 'Configured computer/browser integration requires direct interaction and media delivery'
  }
  if (isCuaDriverToolCall(tool.name, undefined, { tool, clients: context?.options.mcpClients ?? [] })) {
    return 'Configured computer/browser integration requires direct interaction and media delivery'
  }
  if (isPersistentClockTool(tool.name)) return 'The turn clock requires a direct call'
  const reason = !tool.isMcp && !tool.mcpInfo ? directOnly.get(tool.name) : undefined
  if (reason) return reason
  // These concrete integrations own focus, takeover, or workspace transitions.
  if (/^(?:mcp__claude_in_chrome__|mcp__computer__|mcp__cua__)/.test(tool.name)) {
    return 'Computer and browser control require direct interaction'
  }
  if (!tool.isMcp && !tool.mcpInfo && /^(?:workspace_jump|WorkspaceJump|JumpWorkspace)$/.test(tool.name)) {
    return 'Workspace transitions require a new runtime incarnation'
  }
  return undefined
}

/** Resolve every dispatch against the current executable pool, including aliases. */
export function resolveCodeModeTool(context: ToolUseContext, name: string): Tool {
  const tool = findToolByName(context.options.tools, name)
  if (!tool) throw new RuntimeRequestError(`Tool is not available in this execution: ${name}`)
  const reason = codeModeExclusion(tool, context)
  if (reason) throw new RuntimeRequestError(`${tool.name} is direct-only: ${reason}`)
  return tool
}

export function codeModeToolPrincipal(tool: Tool, context?: ToolUseContext): string {
  if (!tool.mcpInfo) return JSON.stringify([tool.isMcp ? 'mcp' : 'native', tool.name])
  const config = context?.options.mcpClients?.find(client => client.name === tool.mcpInfo!.serverName)?.config
  // Configuration may contain credentials. Only an engine-private digest participates
  // in binding comparison; neither configuration nor digest enters guest/model data.
  const canonical = config && JSON.stringify(config, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value)
  return JSON.stringify(['mcp', tool.mcpInfo.serverName, tool.mcpInfo.toolName,
    canonical ? createHash('sha256').update(canonical).digest('hex') : null])
}

/** Pin names to principals, not schemas or wrapper instances. Ordinary compatible
 * rediscovery still resolves and validates against the current executable pool. */
export function captureCodeModeToolPrincipals(tools: Tools, context?: ToolUseContext): ReadonlyMap<string, string> {
  const bindings = new Map<string, string>()
  for (const tool of tools) for (const name of [tool.name, ...(tool.aliases ?? [])]) {
    if (!bindings.has(name)) bindings.set(name, codeModeToolPrincipal(tool, context))
  }
  return bindings
}

const MAX_SCHEMA_BYTES = 128 * 1024
const MAX_DESCRIPTION_CHARS = 16_384

function codeModeInputSchema(tool: Tool) {
  let serialized: string
  try {
    serialized = JSON.stringify(tool.inputJSONSchema ?? zodToJsonSchema(tool.inputSchema))
    if (serialized === undefined) throw new Error('Missing serialized schema')
  } catch {
    return { schemaComplete: false as const, error: 'Input schema is unsupported by the isolated bridge; use this tool directly', directOnly: true }
  }
  if (Buffer.byteLength(serialized) > MAX_SCHEMA_BYTES) {
    return { schemaComplete: false as const, error: `Full schema exceeds ${MAX_SCHEMA_BYTES} bytes; use this tool directly` }
  }
  try {
    const inputSchema = JSON.parse(serialized)
    encode(inputSchema, MAX_SCHEMA_BYTES)
    return { schemaComplete: true as const, inputSchema }
  } catch {
    return { schemaComplete: false as const, error: 'Schema cannot be represented by the isolated JSON bridge; use this tool directly', directOnly: true }
  }
}

type ConfirmScriptFirstMcpTool = (
  identity: NonNullable<Tool['mcpInfo']>,
  connection: Extract<ToolUseContext['options']['mcpClients'][number], { type: 'connected' }>,
) => boolean

/** Declaration routing only. Positive evidence must cover the actual connector
 * and tool, across inputs and error paths: no media/direct UI or MCP elicitation. */
export function isScriptFirstMcpToolEligible(
  tool: Tool,
  context: ToolUseContext,
  confirm?: ConfirmScriptFirstMcpTool,
): boolean {
  const identity = tool.mcpInfo
  if (!identity || !confirm || tool.alwaysLoad || !tool.name ||
      codeModeExclusion(tool, context) ||
      findToolByName(context.options.tools, tool.name) !== tool) return false
  const connection = context.options.mcpClients?.find(client => client.name === identity.serverName)
  if (connection?.type !== 'connected') return false
  // Elicitation is a client capability, not a server-side negative signal.
  // MCP Apps support is a positive signal to retain direct delivery.
  const ui = 'io.modelcontextprotocol/ui'
  if (connection.capabilities.extensions?.[ui] || connection.capabilities.experimental?.[ui]) return false
  return confirm(identity, connection) === true && codeModeInputSchema(tool).schemaComplete
}

export async function describeCodeModeTool(context: ToolUseContext, name: string) {
  if (!name || name.length > MAX_CODE_MODE_TOOL_NAME_CHARS) return { name: name.slice(0, MAX_CODE_MODE_TOOL_NAME_CHARS), schemaComplete: false, error: 'Tool name exceeds the bridge limit' }
  const tool = findToolByName(context.options.tools, name)
  const unavailable = () => ({ name, schemaComplete: false as const, error: 'Tool is not available in the current executable pool' })
  if (!tool || getDenyRuleForTool(context.getAppState().toolPermissionContext, tool)) return unavailable()
  const reason = codeModeExclusion(tool, context)
  if (reason) return { name, schemaComplete: false, error: reason, directOnly: true }
  const schema = codeModeInputSchema(tool)
  if (!schema.schemaComplete) return { name: tool.name, ...schema }
  const { description, descriptionError } = await scriptDescription(tool, context)
  if (findToolByName(context.options.tools, name) !== tool ||
      getDenyRuleForTool(context.getAppState().toolPermissionContext, tool)) return unavailable()
  return {
    name: tool.name,
    description: description.slice(0, MAX_DESCRIPTION_CHARS),
    descriptionComplete: !descriptionError && description.length <= MAX_DESCRIPTION_CHARS,
    ...(descriptionError ? { descriptionError } : {}),
    ...schema,
  }
}

async function rankCodeModeTools(context: ToolUseContext, query: string, max: number, candidates: Tools, named = false) {
  if (typeof query !== 'string' || query.length > 4096) throw new RuntimeRequestError('Search query must be at most 4096 characters')
  if (!Number.isInteger(max) || max < 1 || max > 20) throw new RuntimeRequestError('Search limit must be an integer from 1 to 20')
  const normalizedQuery = query.trim().toLowerCase()
  const words = [...new Set(normalizedQuery.split(/\s+/).filter(Boolean))]
  if (words.length > 32) throw new RuntimeRequestError('Use at most 32 tool-search terms')
  const policy = context.getAppState().toolPermissionContext
  const executable = new Set(context.options.tools)
  const eligible = candidates.filter(tool => executable.has(tool) &&
    !codeModeExclusion(tool, context) && !getDenyRuleForTool(policy, tool))
  const indexLimit = named ? DEFAULT_LIMITS.messageBytes : 4096
  const rows = await Promise.all(eligible.map(async tool => {
    let keys: string[] = []
    let previewError: string | undefined
    let description = tool.searchHint ?? tool.name
    let descriptionError: string | undefined
    if (named) {
      const details = await scriptDescription(tool, context, true)
      description = details.description || description
      descriptionError = details.descriptionError
    } else {
      try { description = await currentToolDescription(tool, context) }
      catch { descriptionError = 'Description is unavailable' }
    }
    try { keys = Object.keys((tool.inputJSONSchema ?? zodToJsonSchema(tool.inputSchema)).properties ?? {}) }
    catch { previewError = 'Input preview is unavailable' }
    const metadata = `${(tool.aliases ?? []).slice(0, 16).map(alias => alias.slice(0, 512)).join(' ')} ${(tool.searchHint ?? '').slice(0, 512)} ${keys.slice(0, 64).map(key => key.slice(0, 256)).join(' ')}`
    const about = description.slice(0, indexLimit)
    const source = named ? `${tool.name} ${metadata} ${about}` : `${tool.name} ${about} ${metadata}`
    const complete = !descriptionError && !previewError && source.length <= indexLimit && keys.length <= 64 &&
      (tool.aliases?.length ?? 0) <= 16 && (tool.searchHint?.length ?? 0) <= 512
    const text = source.slice(0, indexLimit).toLowerCase()
    const exactMatch = normalizedQuery !== '' && (
      tool.name.toLowerCase() === normalizedQuery ||
      tool.aliases?.some(alias => alias.toLowerCase() === normalizedQuery) === true
    )
    const score = words.reduce((score, word) => score + Number(text.includes(word)), 0)
    return { tool, keys, previewError, description, descriptionError, exactMatch, score, complete }
  }))
  const livePolicy = context.getAppState().toolPermissionContext
  const liveTools = new Set(context.options.tools)
  const visible = rows.filter(({ tool }) => liveTools.has(tool) && !getDenyRuleForTool(livePolicy, tool))
  const ranked = visible.filter(item => words.length === 0 || item.exactMatch || item.score > 0)
    .sort((a, b) => Number(b.exactMatch) - Number(a.exactMatch) || b.score - a.score || a.tool.name.localeCompare(b.tool.name))
  return { ranked, words, eligibleTools: visible.length, indexComplete: visible.every(row => row.complete), policy: livePolicy }
}

export async function searchCodeModeTools(context: ToolUseContext, query: string, max = 5, candidates = context.options.tools) {
  const { ranked, words, eligibleTools, indexComplete, policy } = await rankCodeModeTools(context, query, max, candidates)
  const matches = ranked.slice(0, max).map(({ tool, keys, previewError, description, descriptionError }) => {
    const descriptionComplete = !descriptionError && description.length <= 512
    return {
      name: tool.name,
      about: description.slice(0, 512), descriptionComplete,
      ...(descriptionError ? { descriptionError } : {}),
      ...(previewError ? { previewError } : {}),
      // A preview is deliberately not a schema. describeTool supplies the full schema.
      inputKeys: keys.slice(0, 32).map(key => key.slice(0, 256)),
      inputKeysComplete: keys.length <= 32 && keys.every(key => key.length <= 256),
      totalInputKeys: keys.length,
      schemaComplete: false as const,
    }
  })
  const result = {
    matches,
    returned: matches.length,
    matchingTools: ranked.length,
    eligibleTools,
    complete: indexComplete && ranked.length <= max,
    indexComplete,
    searchFields: 'name, description, aliases, searchHint, inputKeys',
    directOnly: context.options.tools.flatMap(tool => {
      if (getDenyRuleForTool(policy, tool)) return []
      const reason = codeModeExclusion(tool, context)
      const name = tool.name.slice(0, MAX_CODE_MODE_TOOL_NAME_CHARS)
      return reason && (words.length === 0 || words.some(word => name.toLowerCase().includes(word)))
        ? [{ name, nameComplete: name.length === tool.name.length, reason }] : []
    }).slice(0, max),
    discoveryScope: 'current-executable-pool' as const,
  }
  while (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024 && result.matches.length) {
    result.matches.pop()
    result.complete = false
  }
  result.returned = result.matches.length
  return result
}

function namedTools(context: ToolUseContext): Tools {
  const policy = context.getAppState().toolPermissionContext
  const claimed = new Set<string>()
  const eligible: Tool[] = []
  for (const tool of context.options.tools) {
    if (tool.name && !claimed.has(tool.name) && toolMatchesName(tool, tool.name) &&
        !codeModeExclusion(tool, context) && !getDenyRuleForTool(policy, tool)) eligible.push(tool)
    // A prior alias still wins resolution when it happens to shadow a
    // later canonical name, even if that earlier tool is direct-only.
    for (const name of [tool.name, ...(tool.aliases ?? [])]) {
      if (toolMatchesName(tool, name)) claimed.add(name)
    }
  }
  return eligible
}

export function codeModeMcpServerNames(context: ToolUseContext): Set<string> {
  return new Set(namedTools(context).flatMap(tool => tool.mcpInfo ? [tool.mcpInfo.serverName] : []))
}

export function listCodeModeNamedTools(context: ToolUseContext, bind?: (tool: Tool) => void | boolean): CodeModeNamedTool[] {
  return namedTools(context).flatMap(tool => {
    if (bind?.(tool) === false) return []
    return [{ name: tool.name, mcp: Boolean(tool.isMcp || tool.mcpInfo) }]
  })
}

export function resolveCodeModeNamedTool(context: ToolUseContext, name: string): Tool | undefined {
  const tool = findToolByName(context.options.tools, name)
  if (!tool || tool.name !== name || codeModeExclusion(tool, context) ||
      getDenyRuleForTool(context.getAppState().toolPermissionContext, tool)) {
    return undefined
  }
  return tool
}

// Bound serialized UTF-8, which can use more bytes than the apparent text,
// and reserve names for the runtime's separate shortcut bindings.
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

function namedBindingBytes(tool: Tool): number {
  return jsonBytes({ name: tool.name, mcp: Boolean(tool.isMcp || tool.mcpInfo), binding: Number.MAX_SAFE_INTEGER }) + 1
}

const clippedDescription = '[Description clipped. Narrow search or inspect describeTool(name).]'

function fitDescription(description: string, budget: number, marker: string): string {
  if (description.length + 2 <= budget && jsonBytes(description) <= budget) return description
  if (jsonBytes(marker) > budget) return ''
  // Keep byte length monotone during the fit by checking complete
  // characters. A lone JSON-escaped surrogate is longer than its pair.
  const prefix = (length: number) => {
    const end = description.charCodeAt(length - 1)
    return description.slice(0, end >= 0xd800 && end <= 0xdbff ? length - 1 : length)
  }
  let low = 0
  let high = Math.min(description.length, budget)
  const suffix = '\n' + marker
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (jsonBytes(prefix(middle) + suffix) <= budget) low = middle
    else high = middle - 1
  }
  const retained = prefix(low)
  return retained ? retained + suffix : marker
}

export async function describeCodeModeNamedTool(context: ToolUseContext, name: string) {
  if (typeof name !== 'string') return { error: 'Specify a tool name.' }
  const tool = resolveCodeModeNamedTool(context, name)
  const unavailable = { error: 'Tool is not available in the current executable pool.' }
  if (!tool) return unavailable
  const schema = codeModeInputSchema(tool)
  if (!schema.schemaComplete) return { error: schema.error }
  const { description, descriptionError } = await scriptDescription(tool, context, true)
  if (resolveCodeModeNamedTool(context, name) !== tool) return unavailable
  if (descriptionError && !description) return { error: descriptionError }
  const base = { name: tool.name, description: '', inputSchema: schema.inputSchema }
  const budget = DEFAULT_LIMITS.messageBytes - namedBindingBytes(tool) -
    jsonBytes({ ...base, descriptionComplete: false }) + 2
  const bounded = fitDescription(description, budget, '[Description clipped by the Script bridge.]')
  return { ...base, description: bounded, ...(descriptionError || bounded !== description ? { descriptionComplete: false as const } : {}) }
}

const incompleteType = ' /* partial type preview; see describeTool(name).inputSchema */'

function inputTypePreview(value: unknown) {
  let remaining = 128
  let complete = true
  function partial(fallback = 'unknown') {
    complete = false
    return fallback
  }
  function render(schema: unknown, depth = 0): string {
    if (schema === true) return 'unknown'
    if (schema === false) return 'never'
    if (--remaining < 0 || depth > 6 || !schema || typeof schema !== 'object' || Array.isArray(schema)) return partial()
    const node = schema as Record<string, unknown>
    const nested = (member: unknown) => render(member, depth + 1)
    const literal = (member: unknown) =>
      member === null || ['string', 'number', 'boolean'].includes(typeof member) ? JSON.stringify(member) : partial()
    if ('$ref' in node || '$dynamicRef' in node) return partial()
    if ('const' in node) return literal(node.const)
    if (Array.isArray(node.enum)) {
      if (node.enum.length > 32) return partial(typeof node.type === 'string' && ['string', 'number', 'boolean'].includes(node.type) ? node.type : 'unknown')
      return node.enum.length ? node.enum.map(literal).join(' | ') : 'never'
    }
    const alternatives = node.anyOf ?? node.oneOf ?? node.allOf
    if (Array.isArray(alternatives) && alternatives.length) {
      if (alternatives.length > 16) return partial()
      if (node.properties || [node.anyOf, node.oneOf, node.allOf].filter(Array.isArray).length > 1) complete = false
      return alternatives.map(alternative => `(${nested(alternative)})`).join(node.allOf === alternatives ? ' & ' : ' | ')
    }
    if (Array.isArray(node.type)) {
      if (node.type.length > 8) return partial()
      return node.type.map(type => nested({ ...node, type })).join(' | ')
    }
    if (node.type === 'array' || Array.isArray(node.prefixItems)) {
      if (Array.isArray(node.prefixItems) || Array.isArray(node.items)) return partial('unknown[]')
      return `Array<${node.items === undefined ? 'unknown' : nested(node.items)}>`
    }
    if (node.type === 'integer') return 'number'
    if (node.type === 'null' || node.type === 'boolean' || node.type === 'number' || node.type === 'string') return node.type
    if (!node.properties || typeof node.properties !== 'object' || Array.isArray(node.properties)) {
      return node.type === 'object' ? `Record<string, ${node.additionalProperties === undefined ? 'unknown' : nested(node.additionalProperties)}>` : partial()
    }
    const required = new Set(Array.isArray(node.required) ? node.required : [])
    const entries = Object.entries(node.properties)
    if (entries.length > 64 || 'patternProperties' in node || 'dependentSchemas' in node ||
        [...required].some(name => typeof name !== 'string' || !Object.hasOwn(node.properties as object, name)) ||
        (node.additionalProperties !== undefined && node.additionalProperties !== false)) complete = false
    const previewEntries = entries.length <= 64 ? entries : [
      ...entries.filter(([name]) => required.has(name)),
      ...entries.filter(([name]) => !required.has(name)),
    ].slice(0, 64)
    const properties = previewEntries.map(([name, field]) => {
      const key = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
      return `${key}${required.has(name) ? '' : '?'}: ${nested(field)}`
    })
    return properties.length ? `{ ${properties.join('; ')} }` : '{}'
  }
  let preview = render(value)
  if (jsonBytes(preview) > 4096 - incompleteType.length) preview = partial('unknown')
  return { input: complete ? preview : preview + incompleteType, complete }
}

function previewForTool(tool: Tool) {
  const schema = codeModeInputSchema(tool)
  return schema.schemaComplete ? inputTypePreview(schema.inputSchema) : { input: 'unknown' + incompleteType, complete: false }
}

export function scriptToolInputType(tool: Tool): string {
  return previewForTool(tool).input
}

export async function searchCodeModeNamedTools(context: ToolUseContext, query: string, max = 5) {
  if (typeof query !== 'string' || !query.trim()) return { error: 'Specify a nonempty search query.' }
  try {
    const { ranked } = await rankCodeModeTools(context, query, max, namedTools(context), true)
    const selected = ranked.filter(({ tool }) => resolveCodeModeNamedTool(context, tool.name) === tool).slice(0, max)
    const initial = selected.map(({ tool }) => {
      const preview = previewForTool(tool)
      return { name: tool.name, about: clippedDescription, input: preview.input, descriptionComplete: false as const,
        ...(!preview.complete ? { inputComplete: false as const } : {}) }
    })
    const matches: (Omit<(typeof initial)[number], 'descriptionComplete'> & { descriptionComplete?: false })[] = initial
    let budget = DEFAULT_LIMITS.messageBytes - jsonBytes(matches) -
      selected.reduce((bytes, { tool }) => bytes + namedBindingBytes(tool), 2)
    const clipped = []
    for (const [index, row] of selected.entries()) {
      const match = matches[index]!
      const priorBytes = jsonBytes(match.about)
      const bytes = row.description.length + 2 > budget + priorBytes
        ? budget + 1
        : jsonBytes(row.description) - priorBytes
      if (bytes > budget) {
        clipped.push({ index, description: row.description })
        continue
      }
      match.about = row.description
      budget -= bytes
      if (!row.descriptionError) delete match.descriptionComplete
    }
    for (const { index, description } of clipped) {
      const match = matches[index]!
      const bounded = fitDescription(description, budget + jsonBytes(match.about), clippedDescription)
      budget -= jsonBytes(bounded) - jsonBytes(match.about)
      match.about = bounded
    }
    return matches
  } catch (error) {
    return { error: error instanceof RuntimeRequestError ? error.message : 'Tool search is unavailable.' }
  }
}
