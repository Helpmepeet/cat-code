import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionDescriptorFixture } from '../shared/sessionDescriptor.fixture.js'
import { createWorkspaceFileAvailabilityChecker, workspaceFileAvailability } from './workspaceFileAvailability.js'
import { openWorkspaceFile } from './openWorkspaceFile.js'

test('availability returns only a boolean for canonical regular files inside and outside the workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'catcode-file-availability-'))
  try {
    const workspace = join(root, 'workspace')
    const images = join(root, 'generated-images')
    mkdirSync(workspace)
    mkdirSync(images)
    mkdirSync(join(workspace, 'folder'))
    writeFileSync(join(workspace, 'source.ts'), 'source')
    writeFileSync(join(images, 'image.png'), 'image')
    writeFileSync(join(images, 'notes.txt'), 'outside workspace')
    symlinkSync(join(workspace, 'source.ts'), join(workspace, 'file-link'))
    symlinkSync(join(workspace, 'folder'), join(workspace, 'folder-link'))
    symlinkSync(join(images, 'notes.txt'), join(workspace, 'escape-link'))
    symlinkSync(join(workspace, 'missing'), join(workspace, 'broken-link'))
    const sessions = [sessionDescriptorFixture({ appSessionId: 'availability-session', cwd: workspace })]
    for (const [path, available] of [
      ['source.ts', true], ['source.ts:42:3', true], ['file-link', true],
      ['.', false], ['folder', false], ['folder-link', false],
      ['missing', false], ['broken-link', false], ['escape-link', true],
      [join(images, 'image.png'), true], [join(images, 'notes.txt'), true],
    ] as const) {
      expect(await workspaceFileAvailability(
        { appSessionId: 'availability-session', path }, sessions,
      )).toBe(available)
    }
    expect(await workspaceFileAvailability(
      { appSessionId: 'availability-session', path: 'source.ts' }, [],
    )).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('availability rejects malformed or expanded read payloads even when the file exists', async () => {
  const root = mkdtempSync(join(tmpdir(), 'catcode-file-availability-input-'))
  try {
    writeFileSync(join(root, 'file.txt'), 'file')
    const valid = { appSessionId: 'availability-session', path: 'file.txt' }
    const sessions = [sessionDescriptorFixture({ appSessionId: valid.appSessionId, cwd: root })]
    expect(await workspaceFileAvailability(valid, sessions)).toBe(true)
    for (const input of [
      null, [], 'file.txt', {}, { ...valid, appSessionId: 1 },
      { ...valid, appSessionId: 'unknown' }, { ...valid, path: 1 },
      { ...valid, path: '' }, { ...valid, path: 'file.txt\0' },
      { ...valid, path: 'x'.repeat(4_097) },
      { ...valid, target: 'finder' }, { ...valid, readContents: true },
    ]) {
      expect(await workspaceFileAvailability(input, sessions)).toBe(false)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('bounded availability distinguishes capacity from missing files and accepts a retry after readers settle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'catcode-file-availability-capacity-'))
  try {
    writeFileSync(join(root, 'present.ts'), 'source')
    const appSessionId = 'availability-capacity-session'
    const session = sessionDescriptorFixture({ appSessionId, cwd: root })
    const lookups: string[] = []
    const check = createWorkspaceFileAvailabilityChecker(id => {
      lookups.push(id)
      return id === appSessionId ? session : undefined
    })
    const input = { appSessionId, path: 'present.ts' }
    const pending = Array.from({ length: 8 }, () => check(input))
    expect(await check(input)).toBe('busy')
    expect(lookups).toEqual(Array(8).fill(appSessionId))
    expect(await Promise.all(pending)).toEqual(Array(8).fill('available'))
    expect(lookups).toEqual(Array(16).fill(appSessionId))
    expect(await check(input)).toBe('available')
    expect(await check({ appSessionId, path: 'absent.ts' })).toBe('missing')
    expect(await check({ ...input, target: 'finder' })).toBe('missing')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('file checks distinguish a closed session from one that moved during resolution', async () => {
  const root = mkdtempSync(join(tmpdir(), 'catcode-file-availability-move-'))
  try {
    const source = join(root, 'present.ts')
    writeFileSync(source, 'source')
    const appSessionId = 'availability-moving-session'
    const before = sessionDescriptorFixture({ appSessionId, cwd: root })
    let current: typeof before | undefined = before
    const lookup = (id: string) => id === appSessionId ? current : undefined
    const check = createWorkspaceFileAvailabilityChecker(lookup)
    const input = { appSessionId, path: source }

    const newCwd = join(root, 'new')
    mkdirSync(newCwd)
    writeFileSync(join(newCwd, 'new.ts'), 'source')
    const moved = { ...before, cwd: newCwd }
    for (const [replacement, outcome] of [
      [undefined, 'missing'],
      [{ ...before, moving: true }, 'busy'],
      [moved, 'busy'],
    ] as const) {
      current = before
      const pending = check(input)
      current = replacement
      expect(await pending).toBe(outcome)
    }
    current = { ...before, moving: true }
    expect(await check(input)).toBe('busy')

    const newInput = { appSessionId, path: 'new.ts' }
    current = before
    const missingInOldWorkspace = check(newInput)
    current = moved
    expect(await missingInOldWorkspace).toBe('busy')
    expect(await check(newInput)).toBe('available')

    current = before
    expect(await check(input)).toBe('available')
    unlinkSync(source)
    let opened = false
    const open = async () => { opened = true; return true }
    expect(await openWorkspaceFile(input, lookup, open)).toBe(false)
    expect(opened).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
