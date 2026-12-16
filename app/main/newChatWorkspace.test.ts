import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { parseMoveSessionCommand } from '../shared/sessionRelocationWorker.js'
import { resolveNewChatWorkspace } from './newChatWorkspace.js'

const appSessionId = randomUUID()
const id = randomUUID()
const binding = { kind: 'project' } as const
const sources = {
  project: (key: string) => key === id ? { cwd: '/registered' } : undefined,
  session: (key: string) => key === id ? { cwd: '/existing', binding } : undefined,
  history: (key: string) => key === id ? { cwd: '/earlier', binding, cwdExists: true } : undefined,
  validate: (cwd: string) => ({ ok: true as const, realpath: cwd }),
}

test('the picker names a catalog and ID, never a renderer-provided path', () => {
  for (const [kind, expected] of [['project', '/registered'], ['session', '/existing'], ['history', '/earlier']]) {
    const parsed = parseMoveSessionCommand({ appSessionId, workspace: { kind, id } })
    if (!parsed || !('workspace' in parsed)) throw new Error('Missing workspace')
    expect(resolveNewChatWorkspace(parsed.workspace, sources)).toBe(expected)
    expect(resolveNewChatWorkspace({ ...parsed.workspace, id: randomUUID() }, sources)).toBeUndefined()
  }
  expect(resolveNewChatWorkspace({ kind: 'history', id }, {
    ...sources, history: () => ({ cwd: '/legacy', cwdExists: true }),
  })).toBe('/legacy')
  const workspace = { kind: 'project', id }
  for (const bad of [
    { workspace, cwdToken: null }, { workspace, cwd: '/injected' },
    { workspace: { ...workspace, path: '/injected' } }, { workspace: { kind: 'folder', id } },
    { workspace: { kind: 'project', id: '/injected' } }, { workspace: null },
  ]) expect(parseMoveSessionCommand({ appSessionId, ...bad })).toBeNull()
})

test('a managed chat, hidden history, missing folder or redirected path cannot be selected', () => {
  const chat = { cwd: '/chat', binding: { kind: 'managed' as const, storageRootId: randomUUID(), storageId: randomUUID() } }
  expect(resolveNewChatWorkspace({ kind: 'session', id }, { ...sources, session: () => chat })).toBeUndefined()
  for (const row of [
    { ...chat, cwdExists: true }, { cwd: '/gone', binding, cwdExists: false },
    { cwd: '/hidden', binding, cwdExists: true, isInteractive: false },
  ]) expect(resolveNewChatWorkspace({ kind: 'history', id }, { ...sources, history: () => row })).toBeUndefined()
  for (const result of [{ ok: false }, { ok: true, realpath: '/other' }] as const) {
    expect(resolveNewChatWorkspace({ kind: 'project', id }, { ...sources, validate: () => result })).toBeUndefined()
  }
})
