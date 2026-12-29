import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileInRange } from './readFileInRange.js'

const roots: string[] = []
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'catcode-range-selection-'))
  roots.push(root)
  return join(root, 'data.txt')
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

test('byte-limited UTF-8 ranges count and return complete lines', async () => {
  const path = await fixture()
  const texts = ['', '\uFEFF', '\uFEFFé', '\n', '\n\n', 'é\r\nไทย\n😀\r', 'x\r', 'x\r\r\n']
  const ranges = [
    { offset: 0, maxLines: undefined, maxBytes: undefined },
    { offset: 0, maxLines: 0, maxBytes: 0 },
    { offset: 10, maxLines: 2, maxBytes: 0 },
    { offset: 0, maxLines: 3, maxBytes: 0 },
    { offset: 0, maxLines: 3, maxBytes: 3 },
    { offset: 0, maxLines: 3, maxBytes: 12 },
    { offset: 1, maxLines: 2, maxBytes: 9 },
  ]
  for (const original of texts) {
    await writeFile(path, original)
    for (const preserveText of [false, true]) {
      const text = preserveText ? original : original.replace(/^\uFEFF/, '')
      const lines = text.split('\n').map(line => preserveText ? line : line.replace(/\r$/, ''))
      for (const { offset, maxLines, maxBytes } of ranges) {
        const selected = lines.slice(offset, maxLines === undefined ? undefined : offset + maxLines)
        const kept: string[] = []
        for (const line of selected) {
          const bytes = Buffer.byteLength([...kept, line].join('\n'))
          if (maxBytes !== undefined && bytes > maxBytes) break
          kept.push(line)
        }
        const content = kept.join('\n')
        const result = await readFileInRange(path, offset, maxLines, maxBytes, undefined, {
          truncateOnByteLimit: true,
          requireUtf8Text: true,
          preserveText,
        })
        expect(result).toMatchObject({
          content,
          totalLines: lines.length,
          totalBytes: Buffer.byteLength(text),
          readBytes: Buffer.byteLength(content),
          lineCount: kept.length,
        })
        if (kept.length < selected.length) {
          expect(result.truncatedByBytes).toBe(true)
        } else {
          expect('truncatedByBytes' in result).toBe(false)
        }
      }
    }
  }
})

test('streamed range normalizes CRLF across a chunk boundary', async () => {
  const path = await fixture()
  const handle = await open(path, 'w')
  const longLine = 'a'.repeat(524287 - Buffer.byteLength('prefix\n'))
  try {
    await handle.writeFile(`prefix\n${longLine}\r\nnext\n`)
    await handle.truncate(11 * 1024 * 1024)
  } finally {
    await handle.close()
  }
  for (const preserveText of [false, true]) {
    const result = await readFileInRange(path, 0, 3, undefined, undefined, { preserveText })
    const expected = `prefix\n${longLine}${preserveText ? '\r' : ''}\nnext`
    expect(result.content === expected).toBe(true)
    expect(result.lineCount).toBe(3)
    expect(result.totalLines).toBe(4)
  }
})

test('long streamed lines keep their bytes, boundaries and final unterminated line', async () => {
  const path = await fixture()
  const head = 'a'.repeat(6 * 1024 * 1024 - 1)
  const tail = 'é'.repeat(3 * 1024 * 1024)
  const text = head + '\r\nok\n' + tail
  await writeFile(path, text)
  const options = { requireUtf8Text: true, truncateOnByteLimit: true }
  const first = await readFileInRange(path, 0, 2, undefined, undefined, options)
  expect(first.content === head + '\nok').toBe(true)
  expect(first.totalLines).toBe(3)
  expect(first.readBytes).toBe(head.length + 3)
  expect(first.totalBytes).toBe(Buffer.byteLength(text))

  // The CR is the final byte of a chunk. Only a preserved CR costs a byte.
  const exact = await readFileInRange(path, 0, 1, head.length, undefined, options)
  expect(exact.content === head).toBe(true)
  expect(exact.truncatedByBytes).toBeUndefined()
  const preserved = await readFileInRange(path, 0, 1, head.length, undefined, {
    ...options, preserveText: true,
  })
  expect(preserved.content).toBe('')
  expect(preserved.truncatedByBytes).toBe(true)

  const bytes = Buffer.byteLength('ok\n' + tail)
  const last = await readFileInRange(path, 1, 2, bytes, undefined, options)
  expect(last.content === 'ok\n' + tail).toBe(true)
  expect(last.readBytes).toBe(bytes)
  expect(last.lineCount).toBe(2)
  expect(last.truncatedByBytes).toBeUndefined()

  const short = await readFileInRange(path, 1, 2, bytes - 1, undefined, options)
  expect(short).toMatchObject({
    content: 'ok',
    totalLines: 3,
    lineCount: 1,
    truncatedByBytes: true,
  })
})
