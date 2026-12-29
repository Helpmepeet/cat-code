import { expect, test } from 'bun:test'
import { withoutTodoRows } from './todoPlan.js'
import { readWorkspaceMoveDisplay, withoutWorkspaceTools } from './workspaceMoveView.js'
import type { NestedTranscriptRow } from './transcriptProjector.js'

test('workspace move display accepts bounded continuation states and rejects unknown ones', () => {
  const move = {
    id: 'jump', phase: 'arrived', agentJump: true,
    target: { kind: 'project', name: 'destination', path: '/tmp/destination' },
  } as const
  for (const continuation of ['waiting', 'dispatched', 'finished'] as const) {
    expect(readWorkspaceMoveDisplay({ ...move, continuation })).toEqual({ ...move, continuation })
  }
  expect(readWorkspaceMoveDisplay({ ...move, continuation: 'new-state' })).toBeNull()
  expect(readWorkspaceMoveDisplay({ ...move, continuation: 3 })).toBeNull()
})

const row: NestedTranscriptRow = {
  sessionId: 'session-42',
  messageId: 'message-42',
  frameId: 'frame-42',
  blockIndex: 0,
  parentToolUseId: null,
  id: 'session-42:message-42:0:user-text',
  kind: 'user-text',
  role: 'user',
  content: 'A message',
  isReplay: false,
  children: [],
}

const tool = (toolName: string): NestedTranscriptRow => ({
  ...row, id: toolName, frameId: 'jump-frame', kind: 'tool-use', toolName,
  toolUseId: toolName, toolFamily: 'other', input: { destination: 'opaque-handle' },
  status: 'pending', result: null, agentCompletion: null, children: [],
})

test('workspace tool filtering preserves an unchanged array with nested rows', () => {
  const nested = { ...tool('Read'), children: [row] }
  const rows = [nested, { ...row, id: 'sibling' }]
  expect(withoutWorkspaceTools(rows)).toBe(rows)
})

test('filter caches stay independent when both views read the same tool rows', () => {
  const todo = tool('TodoWrite')
  const jump = tool('JumpToProject')
  const rows = [todo, row, jump]
  const plan = withoutTodoRows(rows)
  const workspace = withoutWorkspaceTools(rows)
  expect(plan).toEqual([row, jump])
  expect(workspace).toEqual([todo, row])
  expect(withoutWorkspaceTools(plan)).toEqual([row])
  expect(withoutTodoRows(workspace)).toEqual([row])
  expect(withoutTodoRows(rows)).toBe(plan)
  expect(withoutWorkspaceTools(rows)).toBe(workspace)
})

test('workspace tool filtering copies only arrays and parents with hidden tools', () => {
  const before = { ...row, id: 'before' }
  const after = { ...row, id: 'after' }
  const nestedBefore = { ...row, id: 'nested-before' }
  const nestedAfter = { ...row, id: 'nested-after' }
  const hiddenBefore = tool('ListWorkspaces')
  const hiddenInside = tool('JumpWorkspace')
  const hiddenAfter = tool('ListProjects')
  const children = [nestedBefore, hiddenInside, nestedAfter]
  const parent = { ...tool('Read'), children }
  const rows = [before, hiddenBefore, parent, hiddenAfter, after]

  const filtered = withoutWorkspaceTools(rows)
  expect(filtered.map(item => item.id)).toEqual(['before', parent.id, 'after'])
  expect(withoutWorkspaceTools(rows)).toBe(filtered)
  expect(filtered[0]).toBe(before)
  expect(filtered[2]).toBe(after)
  expect(filtered[1]).not.toBe(parent)
  expect(filtered[1]?.children.map(item => item.id)).toEqual(['nested-before', 'nested-after'])
  expect(filtered[1]?.children[0]).toBe(nestedBefore)
  expect(filtered[1]?.children[1]).toBe(nestedAfter)
  expect(filtered[1]?.children).not.toBe(children)
  expect(rows).toEqual([before, hiddenBefore, parent, hiddenAfter, after])
  expect(parent.children).toBe(children)
  expect(children).toEqual([nestedBefore, hiddenInside, nestedAfter])
})
