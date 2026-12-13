import { expect, spyOn, test } from 'bun:test'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileRange } from '../../utils/fsOperations.js'
import { inspectShellSpill, readShellSpillRange, retainShellSpill, verifyShellSpill } from './shellSpill.js'

test.skipIf(process.platform !== 'darwin')('a macOS saved result has an unambiguous path for a later Read', async () => {
  const directory = await files.realpath(await files.mkdtemp(join(tmpdir(), 'shell-spill-two-roots-')))
  try {
    const capture = join(directory, 'capture.log')
    const results = join(directory, 'tool-results')
    const saved = join(results, 'saved.txt')
    await files.mkdir(results)
    const content = 'line\n'.repeat(100_000)
    await files.writeFile(capture, content)
    const version = await files.lstat(capture, { bigint: true })
    const spill = await retainShellSpill(capture, version, saved, 1024 * 1024, true)
    expect(spill?.complete).toBe(true)
    expect(spill?.stat.ino).not.toBe(version.ino)
    await using handle = await files.open(saved, 'r')
    expect(await files.realpath('/dev/fd/' + handle.fd)).toBe(saved)
    expect(await handle.readFile('utf8') === content).toBe(true)
  } finally {
    await files.rm(directory, { recursive: true, force: true })
  }
})

test('shell spill retains exact data when linking is unavailable and preserves a conflicting destination', async () => {
  const directory = await files.mkdtemp(join(tmpdir(), 'shell-spill-native-'))
  const original = join(directory, 'original')
  const retained = join(directory, 'retained')
  const blocked = join(directory, 'blocked')
  try {
    await files.writeFile(original, 'the original 🙂 text')
    await files.writeFile(blocked, 'existing file')
    const version = await files.lstat(original, { bigint: true })
    const link = spyOn(files, 'link').mockRejectedValue(new Error('fixture cross-device link'))
    try {
      const result = await retainShellSpill(original, version, retained, 64, true)
      if (process.platform === 'darwin') expect(link).not.toHaveBeenCalled()
      else expect(link).toHaveBeenCalled()
      expect(result?.stat.ino).not.toBe(version.ino)
      expect(result?.complete).toBe(true)
      expect(await files.readFile(retained, 'utf8')).toBe('the original 🙂 text')
      expect(await retainShellSpill(original, version, blocked, 64, true)).toBeUndefined()
      expect(await files.readFile(blocked, 'utf8')).toBe('existing file')
    } finally {
      link.mockRestore()
    }
  } finally {
    await files.rm(directory, { recursive: true, force: true })
  }
})

test('shell spill does not persist replacements or same-size mutations of the original capture', async () => {
  const directory = await files.mkdtemp(join(tmpdir(), 'shell-spill-native-'))
  const original = join(directory, 'original')
  const retained = join(directory, 'retained')
  try {
    await files.writeFile(original, 'genuine')
    const version = await files.lstat(original, { bigint: true })
    await files.writeFile(original, 'changed')
    expect(await retainShellSpill(original, version, retained, 64, true)).toBeUndefined()

    await files.rename(original, join(directory, 'moved'))
    await files.writeFile(original, 'foreign')
    await expect(readFileRange(original, 0, 64, version)).rejects.toThrow('output file was replaced')
    expect(await retainShellSpill(original, version, retained, 64, true)).toBeUndefined()
    expect(await files.stat(retained).catch(() => undefined)).toBeUndefined()
  } finally {
    await files.rm(directory, { recursive: true, force: true })
  }
})

test('shell spill rechecks file identity on every range', async () => {
  const directory = await files.mkdtemp(join(tmpdir(), 'shell-spill-native-'))
  const original = join(directory, 'original')
  const retained = join(directory, 'retained')
  try {
    await files.writeFile(original, 'genuine')
    const version = await files.lstat(original, { bigint: true })
    const result = await retainShellSpill(original, version, retained, 64, true)
    if (!result) throw new Error('Fixture spill could not be retained')
    const signal = new AbortController().signal
    expect(await inspectShellSpill(result, signal)).toBe(7)
    expect(await readShellSpillRange(result, 7, 0, 4, signal)).toEqual({ text: 'genu', nextOffset: 4 })
    await files.unlink(retained)
    await files.symlink(original, retained)
    expect(await verifyShellSpill(result)).toBe(false)
    expect(await readShellSpillRange(result, 7, 0, 4, signal)).toBeUndefined()
  } finally {
    await files.rm(directory, { recursive: true, force: true })
  }
})
