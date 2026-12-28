import { expect, test } from 'bun:test'
import { SettingsSchema } from './types.js'

test('settings still validate collection entries after parsing empty policy and hook lists', () => {
  const schema = SettingsSchema()
  const empty = {
    allowedMcpServers: [],
    deniedMcpServers: [],
    strictKnownMarketplaces: [],
    blockedMarketplaces: [],
    extraKnownMarketplaces: {},
    hooks: { PreToolUse: [] },
  }
  expect(schema.parse({})).toEqual({})
  expect(schema.parse(empty)).toEqual(empty)

  const github = { source: 'github', repo: 'example/repo' }
  const settings = {
    allowedMcpServers: [{ serverCommand: ['example', '--stdio'] }],
    deniedMcpServers: [{ serverName: 'blocked' }],
    strictKnownMarketplaces: [github],
    blockedMarketplaces: [{ source: 'url', url: 'https://example.org/list' }],
    extraKnownMarketplaces: { example: { source: github } },
    hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'true' }] }] },
  }
  expect(schema.parse(settings)).toEqual(settings)

  const invalid = schema.safeParse({
    allowedMcpServers: [{ serverName: 'ambiguous', serverCommand: ['example'] }],
    deniedMcpServers: [{}],
    strictKnownMarketplaces: [{ source: 'github', repo: 'missing-owner' }],
    blockedMarketplaces: [{ source: 'url', url: 'invalid' }],
    extraKnownMarketplaces: { example: { source: { source: 'unknown' } } },
    hooks: { PreToolUse: [{ hooks: [{ type: 'unknown' }] }] },
  })
  expect(invalid.success).toBe(false)
  if (!invalid.success) {
    expect(invalid.error.issues.map(issue => issue.path.join('.')).sort()).toEqual([
      'allowedMcpServers.0',
      'blockedMarketplaces.0.url',
      'deniedMcpServers.0',
      'extraKnownMarketplaces.example.source.source',
      'hooks.PreToolUse.0.hooks.0.type',
      'strictKnownMarketplaces.0.repo',
    ])
  }
})
