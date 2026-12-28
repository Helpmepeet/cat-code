import { expect, test } from 'bun:test'
import { FrameReplayBuffer, isReplayTruncationFrame } from '../main/replayBuffer.js'
import { PROTOCOL_VERSION, type ServerFrame } from './protocol.js'
import { shareToolResultStrings } from './shareToolResultStrings.js'

const text = 'ภาษาไทย 🐈 "quoted" \\path\t\n'.repeat(400)

function shellFrame(content: string, stdout: string) {
  return {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 's',
    event: {
      type: 'message',
      message: {
        type: 'user',
        session_id: 's',
        uuid: '00000000-0000-4000-8000-000000000001',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_shell', content }],
        },
        tool_use_result: { stdout, stderr: '', interrupted: false },
      },
    },
  } satisfies ServerFrame
}

for (const suffix of ['', '\r\n']) {
  test(`shares matching shell output with ${suffix.length} trailing characters`, () => {
    const frame = shellFrame(text, text + suffix)
    const original = structuredClone(frame)
    const result = shareToolResultStrings(frame)

    expect(result).not.toBe(frame)
    expect(JSON.stringify(result)).toBe(JSON.stringify(original))
    expect(structuredClone(result)).toEqual(original)
    expect(frame).toEqual(original)
    if (result.kind === 'event' && result.event.type === 'message' && result.event.message.type === 'user') {
      expect(result.event.message.tool_use_result).toBe(frame.event.message.tool_use_result)
    }
  })
}

test('keeps nonmatching frames unchanged', () => {
  const frames = [
    shellFrame(text, text.slice(0, -1) + 'x'),
    shellFrame(text, text + 'x'.repeat(65)),
    shellFrame('tiny', 'tiny'),
    shellFrame(text, text.slice(0, -1)),
  ]
  for (const frame of frames) expect(shareToolResultStrings(frame)).toBe(frame)
})

test('an already shared stdout stays lazy', () => {
  const frame = shellFrame(text, text)
  let reads = 0
  Object.defineProperty(frame.event.message.tool_use_result, 'stdout', {
    enumerable: true,
    get() {
      reads++
      return text
    },
  })
  expect(shareToolResultStrings(frame)).toBe(frame)
  expect(reads).toBe(0)
})

test('replay buffer preserves the original serialized UTF-8 byte budget', () => {
  const frame = shellFrame(text, text + '\r\n')
  const json = JSON.stringify(frame)
  const bytes = Buffer.byteLength(json, 'utf8')
  const exact = new FrameReplayBuffer(10, bytes)
  const tooSmall = new FrameReplayBuffer(10, bytes - 1)

  expect(exact.record('s', frame)).toBe(bytes)
  expect(exact.snapshotSession('s')).toEqual([frame])
  expect(JSON.stringify(exact.snapshotSession('s')[0])).toBe(json)

  expect(tooSmall.record('s', frame)).toBe(bytes)
  const truncated = tooSmall.snapshotSession('s')
  expect(truncated).toHaveLength(1)
  expect(isReplayTruncationFrame(truncated[0])).toBe(true)
})

test('shares shell output with a short leading and trailing gap', () => {
  const frame = shellFrame(text, '\n\n' + text + '\r\n')
  const original = structuredClone(frame)
  const result = shareToolResultStrings(frame)
  expect(result).not.toBe(frame)
  expect(result).toEqual(original)
  expect(frame).toEqual(original)

  const mismatch = shellFrame(text, '\n\n' + text.slice(1) + '\r\n')
  expect(shareToolResultStrings(mismatch)).toBe(mismatch)
})

test('shares matching image data in a single image result', () => {
  const data = '1234'.repeat(2048)
  const image = {
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: 'image/webp' as const, data },
  }
  const frame = {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 's',
    event: {
      type: 'message',
      message: {
        type: 'user',
        session_id: 's',
        uuid: '00000000-0000-4000-8000-000000000001',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_image', content: [image] }],
        },
        tool_use_result: { type: 'image', file: { filePath: 'a.webp', type: 'image/webp', base64: data } },
      },
    },
  } satisfies ServerFrame
  const original = structuredClone(frame)
  const result = shareToolResultStrings(frame)
  expect(result).not.toBe(frame)
  expect(JSON.stringify(result)).toBe(JSON.stringify(original))
  expect(structuredClone(result)).toEqual(original)
  expect(frame).toEqual(original)

  const mismatch = structuredClone(frame)
  mismatch.event.message.tool_use_result.file.base64 = data.slice(0, -1) + 'x'
  expect(shareToolResultStrings(mismatch)).toBe(mismatch)

  const multiple = structuredClone(frame)
  multiple.event.message.message.content[0]!.content.push(image)
  expect(shareToolResultStrings(multiple)).toBe(multiple)
})
