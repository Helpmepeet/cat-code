import { expect, test } from 'bun:test'
import { sessionDescriptor } from './sessionDescriptorFixture.js'
import { groupByWorkspace, selectMergedSessionRows } from './sessionsCatalogState.js'
import { newChatWorkspaces } from './newChatWorkspaces.js'

test('show one entry per workspace by recency, including unused projects and excluding managed chats', () => {
  const projects = [
    { id: 'custom', name: 'My project', cwd: '/project', createdAt: 1 },
    { id: 'empty', name: 'Not opened yet', cwd: '/empty', createdAt: 20 },
  ]
  const rows = selectMergedSessionRows([
    sessionDescriptor('chat', { binding: { kind: 'managed', storageId: 's', storageRootId: 'r' }, lastAttachedAt: 99 }),
    sessionDescriptor('one', { cwd: '/project', lastAttachedAt: 2 }),
    sessionDescriptor('two', { cwd: '/project', lastAttachedAt: 30 }),
    sessionDescriptor('legacy', { cwd: '/other', lastAttachedAt: 10 }),
  ], null)
  const result = newChatWorkspaces(groupByWorkspace(rows, null, projects), projects)
  expect(result.map(item => [item.name, item.target])).toEqual([
    ['My project', { kind: 'project', id: 'custom' }],
    ['Not opened yet', { kind: 'project', id: 'empty' }],
    ['other', { kind: 'session', id: 'legacy' }],
  ])
})
