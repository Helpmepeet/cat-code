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

function repeatedFrame(sessionId: string, id: string, kind: 'read' | 'shell' | 'image', text: string): ServerFrame {
  const lines = text.split(/\r?\n/)
  const data = Buffer.from(text).toString('base64')
  const content = kind === 'image'
    ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/webp' as const, data } }]
    : kind === 'read' ? lines.map((line, index) => `${index + 1}\t${line}`).join('\n') : text
  const output = kind === 'image'
    ? { type: 'image', file: { base64: data, type: 'image/webp', filePath: `/synthetic/${id}.webp` } }
    : kind === 'read'
      ? { type: 'text', file: { filePath: `/synthetic/${id}.ts`, content: text, numLines: lines.length, startLine: 1, totalLines: lines.length } }
      : { stdout: text + '\n', stderr: '', interrupted: false, isImage: false }
  return {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    event: {
      type: 'message',
      message: {
        type: 'user',
        session_id: sessionId,
        uuid: `00000000-0000-4000-8000-${id.padStart(12, '0')}`,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `call-${id}`, content }],
        },
        tool_use_result: output,
      },
    },
  }
}

for (const kind of ['read', 'shell', 'image'] as const) {
  test(`retained ${kind} bodies can repeat without sharing metadata or changing charges`, () => {
    const buffer = new FrameReplayBuffer()
    const body = '\uFEFFπ 😀\r\n' + 'x'.repeat(8100)
    const a = repeatedFrame('a', '1', kind, body)
    const b = repeatedFrame('b', '2', kind, body)
    const changed = repeatedFrame('a', '3', kind, body.slice(0, 250) + 'y' + body.slice(251))
    const before = [a, b, changed].map(frame => JSON.stringify(frame))
    for (const [i, frame] of [a, b, changed].entries()) {
      expect(buffer.record(frame.sessionId, frame)).toBe(Buffer.byteLength(before[i]!))
    }
    expect([a, b, changed].map(frame => JSON.stringify(frame))).toEqual(before)
    expect(buffer.snapshotSession('a')).toEqual([a, changed])
    expect(buffer.snapshotSession('b')).toEqual([b])
    const stored = buffer.snapshotSession('b')[0]!
    expect(JSON.stringify(stored)).toBe(before[1])
    // A hit replaces the field owner. JS compares string primitives by value.
    const owner = (frame: ServerFrame) => {
      if (frame.kind !== 'event' || frame.event.type !== 'message' || frame.event.message.type !== 'user') throw Error('user frame')
      return kind === 'shell' ? frame.event.message.tool_use_result : frame.event.message.message
    }
    expect(owner(stored)).not.toBe(owner(b))
  })
}
