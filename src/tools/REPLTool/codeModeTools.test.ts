import { expect, spyOn, test } from 'bun:test'
import { BashTool } from '../BashTool/BashTool.js'
import { AskParentSessionTool } from '../AskParentSessionTool/AskParentSessionTool.js'
import { FileEditTool } from '../FileEditTool/FileEditTool.js'
import { FilePatchTool } from '../FilePatchTool/FilePatchTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { codeModeExclusion, describeCodeModeNamedTool, describeCodeModeTool, isScriptFirstMcpToolEligible, resolveCodeModeTool, searchCodeModeNamedTools, searchCodeModeTools } from './codeModeTools.js'
import { getEmptyToolPermissionContext, type Tool, type ToolUseContext } from '../../Tool.js'

test('ToolSearch recovery text names the actual guest discovery API', () => {
  const reason = codeModeExclusion({ ...BashTool, name: 'ToolSearch' } as Tool)
  expect(reason).toContain('searchTools(')
  expect(reason).toContain('describeTool(')
  expect(reason).toContain('tools.discover({op:"search",query:"..."})')
  expect(reason).toContain('tools.discover({op:"describe",name:"..."})')
})

test('Bash discovery distinguishes scoped directories, eligible reads and receipt versus full-text access', async () => {
  const context = { options: {
    tools: [BashTool], mcpClients: [],
    agentDefinitions: { activeAgents: [], allowedAgentTypes: [] },
  }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }) } as unknown as ToolUseContext
  const discovered = await describeCodeModeTool(context, BashTool.name)
  const description = 'description' in discovered ? discovered.description : undefined
  expect(description).toContain('cd <directory> && <command>')
  expect(description).toContain('In workers, `cd` lasts only for that command.')
  expect(description).toContain('main-session foreground commands can update the cwd for later tools.')
  for (const method of ['.timeout(', '.cwd(', '.env(', '.nothrow()', 'Promise.all', 'whole', 'exitCode', '$.ShellError']) {
    expect(description).toContain(method)
  }
  expect(description).not.toContain('Script runs Bash calls in submission order.')
  expect(description).toContain('await sh`command`.text() returns complete inline text, including merged stdout and stderr.')
  expect(description).toContain('savedOutput:{path,bytes}')
  expect(description).toContain('separate arguments outside quotes after a literal command, as in sh`cat ${path}`')
  expect(description).toContain('standalone --')
  expect(description).toContain('Do not attach text or a wildcard to an interpolation.')
  expect(description).not.toContain('parallel Bash calls')
  expect(description).not.toContain('Script rejects')
})

test('discovered file tools include the exact Script helper or patch syntax', async () => {
  const context = { options: {
    tools: [FileReadTool, FileEditTool, FilePatchTool], mcpClients: [],
    agentDefinitions: { activeAgents: [], allowedAgentTypes: [] },
  }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }) } as unknown as ToolUseContext
  const [read, edit, patch] = await Promise.all([FileReadTool, FileEditTool, FilePatchTool]
    .map(async tool => {
      const discovered = await describeCodeModeTool(context, tool.name)
      return 'description' in discovered ? discovered.description : undefined
    }))
  expect(await searchCodeModeNamedTools(context, '  ')).toEqual({ error: expect.any(String) })
  expect(await searchCodeModeNamedTools(context, 'Read', 1)).toEqual([
    expect.objectContaining({ name: 'Read', about: expect.stringContaining('await file(path).text()'), input: expect.stringContaining('file_path: string') }),
  ])
  expect(read).toContain('await file(path).text()')
  expect(edit).toContain('await edit(path, oldText, newText)')
  expect(patch).toContain('await tools.call({name:"apply_patch",input:{input:patch}})')
  expect(patch).toContain('double each literal backslash')
  expect(patch).not.toContain('await edit(')
  expect(patch).toContain('Add File')
  expect(patch).not.toContain('Prefer Write')
  expect(patch).toMatch(/Delete File.+direct Read/i)
  const named = await describeCodeModeNamedTool(context, 'apply_patch')
  expect(named).toMatchObject({ description: expect.stringMatching(/Read inside Script/i) })
})

test('Read discovery keeps its Script syntax when the primary prompt fails', async () => {
  const policy = getEmptyToolPermissionContext()
  const context = { options: {
    tools: [FileReadTool], mcpClients: [], agentDefinitions: { activeAgents: [], allowedAgentTypes: [] },
  }, getAppState: () => ({ toolPermissionContext: policy }) } as unknown as ToolUseContext
  const prompt = spyOn(FileReadTool, 'prompt').mockRejectedValue(new Error('Fixture private prompt diagnostic'))
  try {
    const legacy = await describeCodeModeTool(context, 'Read')
    const named = await describeCodeModeNamedTool(context, 'Read')
    expect(legacy).toMatchObject({ descriptionComplete: false, description: expect.stringContaining('await file(path).text()') })
    expect(named).toMatchObject({ descriptionComplete: false, description: expect.stringContaining('await file(path).text()'), inputSchema: expect.any(Object) })
    expect(JSON.stringify([legacy, named])).not.toContain('Fixture private prompt diagnostic')
  } finally {
    prompt.mockRestore()
  }
})

test('computer compatibility uses current MCP identity even with unprefixed names and aliases', () => {
  for (const name of ['computer_use_status', 'js', 'js_complete', 'js_reset']) {
    const tool = { ...BashTool, name, aliases: ['friendly_alias'], mcpInfo: { serverName: 'codex-computer-use', toolName: name } } as Tool
    expect(codeModeExclusion(tool)).toContain('direct interaction')
    const context = { options: { tools: [tool] } } as unknown as ToolUseContext
    expect(() => resolveCodeModeTool(context, 'friendly_alias')).toThrow('direct-only')
    expect(() => resolveCodeModeTool(context, name)).toThrow('direct-only')
  }
})

test('the canonical computer-driver connector stays direct-only through Script discovery and invocation', async () => {
  const tool = { ...BashTool, name: 'inspect_window', aliases: ['view'], mcpInfo: { serverName: 'renamed-driver', toolName: 'window' } } as Tool
  const context = { options: {
    tools: [tool], mcpClients: [{ name: 'renamed-driver', type: 'pending', config: { command: '/fixture/cua-driver', args: [] } }],
    agentDefinitions: { activeAgents: [], allowedAgentTypes: [] },
  }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }) } as unknown as ToolUseContext
  expect((await searchCodeModeTools(context, 'inspect_window')).matches).toEqual([])
  expect(await describeCodeModeTool(context, 'view')).toMatchObject({ directOnly: true })
  expect(() => resolveCodeModeTool(context, 'view')).toThrow('direct-only')
})

test('unfamiliar write MCP identities are not excluded and revoked identities cannot fall back to a registry', () => {
  const tool = { ...BashTool, name: 'custom_write', aliases: ['friendly_alias'], mcpInfo: { serverName: 'fixture-database', toolName: 'write_record' } } as Tool
  expect(codeModeExclusion(tool)).toBeUndefined()
  const context = { options: { tools: [tool] } } as unknown as ToolUseContext
  expect(resolveCodeModeTool(context, 'friendly_alias')).toBe(tool)
  context.options.tools = []
  expect(() => resolveCodeModeTool(context, 'friendly_alias')).toThrow('not available')
  expect(codeModeExclusion(AskParentSessionTool)).toContain('new model decision')
})

function routingFixture(inputJSONSchema: Tool['inputJSONSchema'] = { type: 'object' }) {
  const tool = { ...BashTool, name: 'fixture_lookup', isMcp: true, inputJSONSchema,
    mcpInfo: { serverName: 'fixture', toolName: 'lookup' } } as Tool
  const connection = { name: 'fixture', type: 'connected', capabilities: {},
    config: { type: 'stdio', command: '/fixture/connector', args: [] } }
  const context = { options: {
    tools: [tool], mcpClients: [connection],
    agentDefinitions: { activeAgents: [], allowedAgentTypes: [] },
  }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }) } as unknown as ToolUseContext
  return { tool, connection, context }
}

test('Script-first MCP requires positive evidence for the exact connected tool', () => {
  const { tool, connection, context } = routingFixture()
  const confirm: NonNullable<Parameters<typeof isScriptFirstMcpToolEligible>[2]> =
    (identity, client) => identity.toolName === 'lookup' && Object.is(client, connection)
  expect(isScriptFirstMcpToolEligible(tool, context)).toBe(false)
  expect(isScriptFirstMcpToolEligible(tool, context, confirm)).toBe(true)
  expect(isScriptFirstMcpToolEligible({ ...tool }, context, confirm)).toBe(false)
  tool.mcpInfo = { serverName: 'fixture', toolName: 'download' }
  expect(isScriptFirstMcpToolEligible(tool, context, confirm)).toBe(false)
  connection.type = 'pending'
  expect(isScriptFirstMcpToolEligible(tool, context, () => true)).toBe(false)
})

test('Script-first MCP preserves known direct delivery even with positive evidence', () => {
  const { tool, connection, context } = routingFixture()
  connection.capabilities = { extensions: { 'io.modelcontextprotocol/ui': {} } }
  expect(isScriptFirstMcpToolEligible(tool, context, () => true)).toBe(false)
  connection.capabilities = {}
  const alwaysLoaded = { ...tool, alwaysLoad: true }
  context.options.tools = [alwaysLoaded]
  expect(isScriptFirstMcpToolEligible(alwaysLoaded, context, () => true)).toBe(false)
  context.options.tools = [tool]
  connection.config.command = '/fixture/cua-driver'
  expect(isScriptFirstMcpToolEligible(tool, context, () => true)).toBe(false)
})

test('Script-first MCP and guest describe agree on bytes and bridge encode limits', async () => {
  for (const [schema, error] of [
    [{ type: 'object' }, undefined],
    [{ type: 'object', description: 'é'.repeat(70_000) }, 'Full schema exceeds'],
    [{ type: 'object', properties: { constructor: { type: 'string' } } }, 'cannot be represented'],
    [{ type: 'object', toJSON: () => undefined }, 'unsupported'],
  ] as const) {
    const { tool, context } = routingFixture(schema)
    const description = await describeCodeModeTool(context, tool.name)
    expect(description.schemaComplete).toBe(!error)
    if (error) expect(description).toMatchObject({ error: expect.stringContaining(error) })
    expect(isScriptFirstMcpToolEligible(tool, context, () => true)).toBe(description.schemaComplete)
  }
})
