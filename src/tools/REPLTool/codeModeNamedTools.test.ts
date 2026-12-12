import { expect, spyOn, test } from 'bun:test'
import type { Tool, ToolUseContext } from '../../Tool.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { DEFAULT_LIMITS, encode } from './runtime/protocol.js'
import { describeCodeModeNamedTool, describeCodeModeTool, listCodeModeNamedTools, searchCodeModeNamedTools, searchCodeModeTools } from './codeModeTools.js'

test('named discovery lists available canonical tools, including deferred tools', async () => {
  const deferred = {
    ...FileReadTool, name: 'DeferredRead', aliases: ['LegacyRead', 'Shadowed'], shouldDefer: true,
    prompt: async () => 'Inspect an indexed document.',
    inputJSONSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        flags: { type: 'array', items: { enum: ['lines', 'bytes'] } },
      },
      required: ['file'],
    },
  }
  const state = getDefaultAppState()
  const context = {
    options: {
      tools: [deferred, FileReadTool, { ...FileReadTool, name: 'Shadowed' }, { ...FileReadTool, name: 'ToolSearch' }],
      agentDefinitions: { activeAgents: [], allowedAgentTypes: [] },
      mcpClients: [],
    },
    getAppState: () => ({
      ...state,
      toolPermissionContext: { ...state.toolPermissionContext, alwaysDenyRules: { session: ['Read'] } },
    }),
  } as unknown as ToolUseContext
  expect(listCodeModeNamedTools(context)).toEqual([{ name: 'DeferredRead', mcp: false }])
  expect(await searchCodeModeNamedTools(context, 'LegacyRead', 1)).toEqual([{
    name: 'DeferredRead', about: 'Inspect an indexed document.', input: '{ file: string; flags?: Array<"lines" | "bytes"> }',
  }])
  expect(await describeCodeModeNamedTool(context, 'DeferredRead')).toEqual({
    name: 'DeferredRead', description: 'Inspect an indexed document.', inputSchema: deferred.inputJSONSchema,
  })
  expect(await describeCodeModeNamedTool(context, 'Read')).toEqual({ error: 'Tool is not available in the current executable pool.' })
  expect(await describeCodeModeNamedTool(context, 'Shadowed')).toHaveProperty('error')
  expect(await searchCodeModeNamedTools(context, '', 0)).toHaveProperty('error')
})

function discoveryContext(tools: ToolUseContext['options']['tools']) {
  const state = getDefaultAppState()
  return {
    options: { tools, agentDefinitions: { activeAgents: [], allowedAgentTypes: [] }, mcpClients: [] },
    getAppState: () => state,
  } as unknown as ToolUseContext
}

function mockMcp(name: string, description: string, inputJSONSchema: Tool['inputJSONSchema'] = { type: 'object' }): Tool {
  return {
    ...FileReadTool, name, aliases: [], isMcp: true,
    mcpInfo: { serverName: 'fixture', toolName: name },
    inputJSONSchema, description: async () => description,
    prompt: async () => description.length > 2048 ? description.slice(0, 2048) + '… [truncated]' : description,
  }
}

test('named MCP discovery keeps original long text and schema defaults without enlarging the legacy preview', async () => {
  const about = 'Fixture instructions. '.repeat(650) + 'Lookup uses region "local" unless a value is provided.'
  const inputJSONSchema: Tool['inputJSONSchema'] = { type: 'object', properties: { region: { type: 'string', default: 'local' } }, required: [] }
  const tool = mockMcp('mcp__fixture__lookup', about, inputJSONSchema)
  const context = discoveryContext([tool])
  expect(await searchCodeModeNamedTools(context, 'region', 1)).toEqual([{ name: tool.name, about, input: '{ region?: string }' }])
  expect(await describeCodeModeNamedTool(context, tool.name)).toEqual({ name: tool.name, description: about, inputSchema: inputJSONSchema })
  expect((await searchCodeModeTools(context, tool.name)).matches).toEqual([
    expect.objectContaining({ about: about.slice(0, 512), descriptionComplete: false }),
  ])
  expect(await describeCodeModeTool(context, tool.name)).toMatchObject({
    description: about.slice(0, 2048) + '… [truncated]',
  })
})

test('named search budgets JSON bytes with multibyte and escaped descriptions, preserving shorter complete matches', async () => {
  const giant = mockMcp('a_lookup', ('🙂"\\\n').repeat(80_000))
  const about = 'Read this before calling lookup. '.repeat(1200) + 'Tail defaults.'
  const fitting = mockMcp('b_lookup', about)
  const context = discoveryContext([giant, fitting])
  const result = await searchCodeModeNamedTools(context, 'lookup')
  if (!Array.isArray(result)) throw new Error(result.error)
  expect(result).toHaveLength(2)
  expect(result[0]?.name).toBe(giant.name)
  expect(result[0]?.descriptionComplete).toBe(false)
  expect(result[0]?.about).toContain('Description clipped.')
  expect(result[0]?.about.isWellFormed()).toBe(true)
  expect(result[1]).toMatchObject({ name: fitting.name, about })
  expect(result[1]).not.toHaveProperty('descriptionComplete')
  expect(Buffer.byteLength(encode(result, DEFAULT_LIMITS.messageBytes))).toBeLessThan(DEFAULT_LIMITS.messageBytes)
})

test('named describe reserves space for full schema, and search marks omitted properties and references', async () => {
  const properties = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`field${index}`, { type: 'string' }]))
  const schema: Tool['inputJSONSchema'] = { type: 'object', properties: { relationship: { $ref: '#/$defs/value' }, ...properties }, $defs: { value: { type: 'integer' } } }
  const tool = mockMcp('big_tool', '🙂'.repeat(80_000), schema)
  const context = discoveryContext([tool])
  const result = await searchCodeModeNamedTools(context, tool.name)
  if (!Array.isArray(result)) throw new Error(result.error)
  expect(result[0]?.inputComplete).toBe(false)
  expect(result[0]?.input).toContain('partial type preview')
  expect(result[0]?.input).toContain('field0?: string')
  expect(result[0]?.input).not.toContain('field69')
  const described = await describeCodeModeNamedTool(context, tool.name)
  expect(described).toMatchObject({ inputSchema: schema, descriptionComplete: false })
  expect(Buffer.byteLength(encode(described, DEFAULT_LIMITS.messageBytes))).toBeLessThan(DEFAULT_LIMITS.messageBytes)
})

test('named and legacy discovery exclude denied tools, even if denied during an async description', async () => {
  const blockedDescription = spyOn(FileReadTool, 'prompt')
  const context = discoveryContext([FileReadTool])
  const policy = context.getAppState().toolPermissionContext
  try {
    policy.alwaysDenyRules = { session: ['Read'] }
    expect(await searchCodeModeNamedTools(context, 'Read')).toEqual([])
    expect((await searchCodeModeTools(context, 'Read')).matches).toEqual([])
    expect(await describeCodeModeNamedTool(context, 'Read')).toHaveProperty('error')
    expect(await describeCodeModeTool(context, 'Read')).toMatchObject({ schemaComplete: false })
    expect(blockedDescription).not.toHaveBeenCalled()
    policy.alwaysDenyRules = {}
    const descriptions = Promise.withResolvers<string>()
    blockedDescription.mockReturnValueOnce(descriptions.promise)
    const named = describeCodeModeNamedTool(context, 'Read')
    const legacy = searchCodeModeTools(context, 'Read')
    await Promise.resolve()
    policy.alwaysDenyRules = { session: ['Read'] }
    descriptions.resolve('Tool description no longer granted to this role.')
    expect(await named).toHaveProperty('error')
    expect((await legacy).matches).toEqual([])
  } finally {
    blockedDescription.mockRestore()
  }
})
