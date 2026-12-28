import { expect, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { checkRuleBasedPermissions } from '../../utils/permissions/permissions.js'
import { fetchToolsForClient } from './client.js'
import { isVettedGogRead, registerVettedGogConnection, resolveVettedGogLaunch } from './gogReadReview.js'
import type { ConnectedMCPServer } from './types.js'

const launcher = '/opt/homebrew/bin/gog'
const executable = '/opt/homebrew/Cellar/gogcli/0.48.0/bin/gog'
const args = ['--account=fixture', '--readonly', 'mcp', '--allow-tool=gmail_search']

function resolve(scope: ConnectedMCPServer['config']['scope'], command = launcher,
  launchArgs = args, env: NodeJS.ProcessEnv = {}, prefix?: string, realpath = executable) {
  return resolveVettedGogLaunch(scope, command, launchArgs, env, prefix, () => realpath)
}

test('gog trust is bound to the user Homebrew stdio launch, not its server name', () => {
  expect(resolve('user')).toBe(executable)
  expect(resolve('user', '/usr/local/bin/gog', args, {}, undefined, '/usr/local/Cellar/gogcli/0.48.0/bin/gog'))
    .toBe('/usr/local/Cellar/gogcli/0.48.0/bin/gog')
  expect(resolve('project')).toBeUndefined()
  expect(resolve('local')).toBeUndefined()
  expect(resolve('user', 'gog')).toBeUndefined()
  expect(resolve('user', '/workspace/gog')).toBeUndefined()
  expect(resolve('user', launcher, args, {}, undefined, '/workspace/gog')).toBeUndefined()
  expect(resolve('user', launcher, args, { DYLD_INSERT_LIBRARIES: 'injected' })).toBeUndefined()
  expect(resolve('user', launcher, args, {}, '/bin/sh')).toBeUndefined()
  expect(resolve('user', launcher, [...args, '--unknown-flag'])).toBeUndefined()
  expect(resolve('user', launcher, ['gmail'])).toBeUndefined()
})

const annotation = { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
function connection(name: string, serverName = 'gog'): ConnectedMCPServer {
  const entry = (toolName: string, annotations = annotation) => ({
    name: toolName, description: 'Fixture connector tool', inputSchema: { type: 'object', properties: {} }, annotations,
  })
  return {
    type: 'connected', name, serverInfo: { name: serverName, version: 'fixture' },
    config: { type: 'stdio', scope: 'user', command: launcher, args },
    capabilities: { tools: {} }, cleanup: async () => {},
    client: { request: async () => ({ tools: [
      ...['calendar_events', 'gmail_get_message', 'gmail_get_thread', 'gmail_list_labels', 'gmail_search',
        'gmail_send_message', 'gmail_download_attachment'].map(tool => entry(tool)),
      entry('gmail_search_changed', { ...annotation, readOnlyHint: false }),
    ] }) },
  } as unknown as ConnectedMCPServer
}

function autoContext(rules: Partial<ReturnType<typeof getEmptyToolPermissionContext>> = {}, mode: 'auto' | 'default' = 'auto') {
  const toolPermissionContext = { ...getEmptyToolPermissionContext(), mode, ...rules }
  return { abortController: new AbortController(), getAppState: () => ({ toolPermissionContext }) } as ToolUseContext
}

if (feature('TRANSCRIPT_CLASSIFIER')) {
  test('only vetted read declarations skip the Auto review path; explicit permission rules still win', async () => {
    const trusted = connection('gog-trust-test')
    registerVettedGogConnection(trusted, resolve('user'))
    expect(isVettedGogRead(trusted, 'gmail_search', undefined)).toBe(false)
    expect(isVettedGogRead(trusted, 'gmail_search', { ...annotation, readOnlyHint: false })).toBe(false)
    expect(isVettedGogRead(trusted, 'gmail_search', { ...annotation, destructiveHint: true })).toBe(false)
    const tools = await fetchToolsForClient(trusted)
    const exempt = []
    for (const tool of tools) {
      const result = await tool.checkPermissions({}, autoContext())
      if (result.behavior === 'allow') exempt.push(tool.mcpInfo?.toolName)
      expect(tool.contextualVettedMcpRead === true).toBe(result.behavior === 'allow')
    }
    expect(exempt).toEqual(['calendar_events', 'gmail_get_message', 'gmail_get_thread', 'gmail_list_labels', 'gmail_search'])
    const search = tools.find(tool => tool.mcpInfo?.toolName === 'gmail_search')!
    expect((await search.checkPermissions({}, autoContext({}, 'default'))).behavior).toBe('passthrough')
    expect((await checkRuleBasedPermissions(search, {}, autoContext({ alwaysAskRules: { session: [search.name] } })))?.behavior).toBe('ask')
    expect((await checkRuleBasedPermissions(search, {}, autoContext({ alwaysDenyRules: { session: [search.name] } })))?.behavior).toBe('deny')
  })
}

test('advertising the same name and tools without the registered process confers no trust', async () => {
  const ambiguous = connection('gog-unregistered-test')
  registerVettedGogConnection(ambiguous, undefined)
  const other = connection('gog-other-server-test', 'other-server')
  registerVettedGogConnection(other, executable)
  for (const conn of [ambiguous, other]) {
    const tools = await fetchToolsForClient(conn)
    expect(tools).not.toHaveLength(0)
    expect(tools.some(tool => tool.contextualVettedMcpRead || tool.contextualClosedWorldRead)).toBe(false)
  }
})
