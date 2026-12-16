import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createSavedWorkspaceObservationReader, runWorkspaceObservationWorker } from './workspaceObservationRunner.js'
import { parseSavedWorkspaceMetadata, parseWorkspaceObservationRequest, type SavedWorkspaceMetadata } from '../shared/workspaceObservation.js'

test('workspace observation boundary accepts only a conversation identity and bounded display metadata', () => {
  const engineSessionId = randomUUID()
  expect(parseWorkspaceObservationRequest({ engineSessionId })).toEqual({ engineSessionId })
  expect(parseWorkspaceObservationRequest({ engineSessionId, cwd: '/elsewhere' })).toBeNull()
  expect(parseWorkspaceObservationRequest({ engineSessionId: '--help' })).toBeNull()
  expect(parseSavedWorkspaceMetadata({ worktreePath: '/checkout', lastWorkingBranch: 'feature/日本語(v2)' })).toEqual({ worktreePath: '/checkout', lastWorkingBranch: 'feature/日本語(v2)' })
  const borrowed = { primary: '/project', checkout: '/checkout', commonDir: '/project/.git', gitDir: '/project/.git/worktrees/checkout', checkoutId: '1:2:3', commonId: '1:3:3', gitDirId: '1:4:3' }
  expect(parseSavedWorkspaceMetadata({ worktreePath: '/checkout', borrowed })).toEqual({ worktreePath: '/checkout', borrowed })
  for (const value of [
    { cwd: '/project' }, { worktreePath: 7 }, { worktreePath: '' }, { worktreePath: 'relative/project' },
    { worktreePath: '/x\0y' }, { lastWorkingBranch: {} }, { lastWorkingBranch: 'x'.repeat(4097) },
    { borrowed }, { worktreePath: '/other', borrowed }, { worktreePath: '/checkout', borrowed: { ...borrowed, extra: true } },
    { worktreePath: '/checkout', borrowed: { ...borrowed, checkoutId: 'invalid' } },
  ]) expect(parseSavedWorkspaceMetadata(value)).toBeNull()
})

test('saved workspace reads coalesce, cache unchanged transcripts, and serialize worker starts', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-observation-cache-')))
  const file = join(root, 'session.jsonl')
  writeFileSync(file, 'original')
  let reads = 0
  let finish: ((value: SavedWorkspaceMetadata) => void) | undefined
  let began = () => {}
  const nextStart = () => new Promise<void>(resolve => { began = resolve })
  const read = createSavedWorkspaceObservationReader(() => {
    reads++
    began()
    return new Promise(resolve => { finish = resolve })
  })
  try {
    const firstStart = nextStart()
    const one = read(root, 'session', file)
    const two = read(root, 'session', file)
    await firstStart
    expect(reads).toBe(1)
    finish!({ lastWorkingBranch: 'main' })
    expect(await one).toEqual(await two)
    expect(await read(root, 'session', file)).toEqual({ cwd: root, lastWorkingBranch: 'main' })
    expect(reads).toBe(1)
    const replacement = join(root, 'replacement.jsonl')
    writeFileSync(replacement, 'replaced')
    renameSync(replacement, file)
    const secondStart = nextStart()
    const updated = read(root, 'session', file)
    await secondStart
    expect(reads).toBe(2)
    await expect(read(root, 'different-session', file)).rejects.toThrow('Another conversation')
    finish!({ lastWorkingBranch: 'changed' })
    expect((await updated).lastWorkingBranch).toBe('changed')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('worker output is screened and malformed or duplicate records fail closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-observation-wire-'))
  const script = join(root, 'worker.ts')
  try {
    for (const [output, accepted] of [
      [JSON.stringify({ worktreePath: root, lastWorkingBranch: 'main' }), true],
      [JSON.stringify({ extra: true }), false],
      [JSON.stringify({ lastWorkingBranch: { accessToken: 'never-emit' } }), false],
      ['{}\n{}', false],
    ] as const) {
      writeFileSync(script, `await Bun.stdin.text(); process.stdout.write(${JSON.stringify(output + '\n')});`)
      const promise = runWorkspaceObservationWorker({ command: process.execPath, args: [script], cwd: root, engineSessionId: randomUUID() })
      if (accepted) expect(await promise).toEqual({ worktreePath: root, lastWorkingBranch: 'main' })
      else await expect(promise).rejects.toThrow('Could not read')
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
