import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessage, createUserMessage } from '../utils/messages.js'
import { withStreamingVCR, withVCR } from './vcr.js'

test('long recordings replay by full history without changing short fixture names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vcr-history-'))
  const previous = {
    CLAUDE_CODE_TEST_FIXTURES_ROOT: process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT,
    VCR_RECORD: process.env.VCR_RECORD,
    NODE_ENV: process.env.NODE_ENV,
  }
  try {
    process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT = root
    process.env.VCR_RECORD = '1'
    process.env.NODE_ENV = 'test'
    const messages = Array.from({ length: 36 }, (_, i) =>
      i % 2 === 0 ? createUserMessage({ content: `question ${i}` })
        : createAssistantMessage({ content: `reply ${i}` }),
    )
    const names = () => readdir(join(root, 'fixtures'))
    await withVCR(messages.slice(0, 35), async () => [])
    expect(await names()).toEqual([expect.stringMatching(/^(?:[a-f0-9]{6}-){34}[a-f0-9]{6}\.json$/)])

    let calls = 0
    const record = async function* () {
      calls++
      yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0,
        delta: { type: 'text_delta', text: `recording ${calls}` } } }
    }
    const first = await Array.fromAsync(withStreamingVCR(messages, record))
    const changed = [...messages.slice(0, -1), createAssistantMessage({ content: 'different ending' })]
    const second = await Array.fromAsync(withStreamingVCR(changed, record))
    expect(second).not.toEqual(first)
    const replay = await withVCR(messages, async () => { throw new Error('cache miss') })
    expect(replay).toEqual(first)
    expect(calls).toBe(2)
    const files = await names()
    expect(files).toHaveLength(3)
    expect(files.every(name => Buffer.byteLength(name) <= 255)).toBe(true)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})
