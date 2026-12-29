import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTooLargeError, readFileInRange } from './readFileInRange.js'

const roots: string[] = []

async function makeTempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'catcode-read-range-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

test('regular file metadata preserves UTF-8 range results and byte truncation', async () => {
  const root = await makeTempDir()
  const path = join(root, 'data.txt')
  await writeFile(path, 'first\nไทย\néclair\nlast\n')
  const handle = await open(path, 'r')
  try {
    const { size, mtimeMs } = await handle.stat()
    const options = { truncateOnByteLimit: true, requireUtf8Text: true }
    const normal = await readFileInRange(path, 1, 2, 16, undefined, options)
    const withMetadata = await readFileInRange(path, 1, 2, 16, undefined, {
      ...options,
      regularFile: { size, mtimeMs },
    })
    expect(withMetadata).toEqual(normal)
    expect(withMetadata).toMatchObject({ content: 'ไทย', truncatedByBytes: true })
  } finally {
    await handle.close()
  }
})

test('regular file metadata enforces the byte limit before accessing the path', async () => {
  const root = await makeTempDir()
  const path = join(root, 'missing.txt')
  await expect(readFileInRange(path, 0, undefined, 5, undefined, {
    regularFile: { size: 123, mtimeMs: 0 },
  })).rejects.toBeInstanceOf(FileTooLargeError)
})

test('an already aborted signal rejects before accessing the path', async () => {
  const root = await makeTempDir()
  await expect(readFileInRange(join(root, 'missing.txt'), 0, undefined, undefined, AbortSignal.abort()))
    .rejects.toMatchObject({ name: 'AbortError' })
})

test('directory reads without regular file metadata retain EISDIR behavior', async () => {
  const root = await makeTempDir()
  await expect(readFileInRange(root)).rejects.toThrow('EISDIR')
})
