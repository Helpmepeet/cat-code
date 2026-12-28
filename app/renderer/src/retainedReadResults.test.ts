import { expect, test } from 'bun:test'
import { PROTOCOL_VERSION, type ServerFrame } from '../../shared/protocol.js'
import { createRawMessageLogState, reduceRawMessageLog, selectRawMessageLog } from './rawMessageLog.js'
import { retainReadResults } from './retainedReadResults.js'
import { RetainedText } from './retainedText.js'
import { toolAckForResult } from './toolAck.js'
import { batch } from './serverFrameBatch.js'
import { createTranscriptState, projectServerFrames } from './transcriptProjector.js'

const ready: ServerFrame = {
  kind: 'ready',
  protocolVersion: PROTOCOL_VERSION,
  sessionId: 's',
  engineSessionId: 's',
  payload: {
    type: 'app.ready',
    protocolVersion: 1,
    inputEnabled: true,
    activeTurn: false,
    abort: { status: 'idle' },
    goalSnapshot: null,
    pendingPermissionRequests: [],
  },
}

function readFrame(raw: string) {
  const numbered = raw.split('\n').map((line, index) => `${index + 1}\t${line}`).join('\n')
  return {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 's',
    event: {
      type: 'message',
      message: {
        type: 'user',
        parent_tool_use_id: null,
        session_id: 's',
        uuid: '00000000-0000-4000-8000-000000000001',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'read', content: numbered }],
        },
        tool_use_result: { type: 'text', file: { content: raw } },
      },
    },
  } satisfies ServerFrame
}

function withIdleCallbacks(run: (callbacks: IdleRequestCallback[], drain: () => void) => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'requestIdleCallback')
  const callbacks: IdleRequestCallback[] = []
  Object.defineProperty(globalThis, 'requestIdleCallback', {
    configurable: true,
    writable: true,
    value: (callback: IdleRequestCallback) => callbacks.push(callback),
  })
  try {
    run(callbacks, () => {
      for (let index = 0; index < 100 && callbacks.length > 0; index++) {
        callbacks.shift()?.({ didTimeout: false, timeRemaining: () => 50 })
      }
      expect(callbacks).toHaveLength(0)
    })
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'requestIdleCallback', descriptor)
    else Reflect.deleteProperty(globalThis, 'requestIdleCallback')
  }
}

test('only switch representations for a smaller, exact round trip', () => {
  const source = '\uFEFF' + 'const emoji = "🐈"\r\n'.repeat(3_000)
  const text = new RetainedText(source)
  expect(text.compact()).toBe(true)
  expect(text.read()).toBe(source)
  expect(text.read()).toBe(source)
  expect(text.compact()).toBe(false)
  for (const original of ['tiny', source + '\uD800', '\uDC00' + source]) {
    const literal = new RetainedText(original)
    expect(literal.compact()).toBe(false)
    expect(literal.read()).toBe(original)
  }
})

test('large Read text retains raw JSON and the original transcript projection across idle compaction', () => {
  withIdleCallbacks((callbacks, drain) => {
    const frame = readFrame('\uFEFF' + 'ภาษาไทย 🐈\tread source\n'.repeat(700))
    const frames = [ready, frame]
    const expectedFrame = JSON.stringify(frame)
    const expectedMessage = JSON.stringify(frame.event.message)
    const numbered = frame.event.message.message.content[0].content
    const retained = retainReadResults(frames)

    expect(retained).not.toBe(frames)
    expect(retained[0]).toBe(ready)
    expect(retained[1]).not.toBe(frame)
    expect(JSON.stringify(retained[1])).toBe(expectedFrame)
    expect(callbacks.length).toBeGreaterThan(0)

    const raw = reduceRawMessageLog(createRawMessageLogState(), batch(retained))
    const messages = selectRawMessageLog(raw, 's').messages
    const transcript = projectServerFrames(createTranscriptState(), retained)
    const projection = transcript.sessions.s.toolResultsByUseId.read
    const expectedProjection = JSON.stringify(projection)
    const contentDescriptor = Object.getOwnPropertyDescriptor(projection, 'content')
    expect(contentDescriptor?.enumerable).toBe(true)
    expect(typeof contentDescriptor?.get).toBe('function')
    expect(messages).toHaveLength(1)
    expect(JSON.stringify(messages[0])).toBe(expectedMessage)
    expect(projection.content).toBe(numbered)
    expect(projection.content.split('\n')).toHaveLength(701)
    expect(projection.content.startsWith('1\t\uFEFFภาษาไทย 🐈\tread source')).toBe(true)

    drain()

    expect(JSON.stringify(retained[1])).toBe(expectedFrame)
    expect(JSON.stringify(messages[0])).toBe(expectedMessage)
    expect(transcript.sessions.s.toolResultsByUseId.read).toBe(projection)
    expect(JSON.stringify(structuredClone(retained[1]))).toBe(expectedFrame)
    expect(toolAckForResult(projection)).toBeNull()
    expect(JSON.stringify(projection)).toBe(expectedProjection)
    expect(projection.content).toBe(numbered)
    expect(JSON.stringify(frame)).toBe(expectedFrame)
    expect(Object.getOwnPropertyDescriptor(frame.event.message.message.content[0], 'content')?.get).toBeUndefined()
    expect(Object.getOwnPropertyDescriptor(frame.event.message.tool_use_result.file, 'content')?.get).toBeUndefined()
  })
})

test('the card can still show a structured acknowledgement without rendering the body', () => {
  withIdleCallbacks((_callbacks, drain) => {
    const frame = readFrame('x'.repeat(8192))
    const message = 'ok'.repeat(4096)
    frame.event.message.message.content[0].content = ' \r\n' + JSON.stringify({ success: true, message })
    const retained = retainReadResults([ready, frame])
    const transcript = projectServerFrames(createTranscriptState(), retained)
    const projection = transcript.sessions.s.toolResultsByUseId.read
    drain()
    expect(toolAckForResult(projection)).toEqual({ ok: true, message, exact: true })
  })
})

test('Read text with an unpaired surrogate remains exact after idle compaction', () => {
  withIdleCallbacks((callbacks, drain) => {
    const frame = readFrame('a'.repeat(8192) + '\uD800')
    const expected = JSON.stringify(frame)
    const retained = retainReadResults([ready, frame])
    const transcript = projectServerFrames(createTranscriptState(), retained)
    const projection = transcript.sessions.s.toolResultsByUseId.read
    expect(callbacks.length).toBeGreaterThan(0)
    expect(retained[1]).not.toBe(frame)
    drain()
    expect(JSON.stringify(retained[1])).toBe(expected)
    expect(projection.content).toBe(frame.event.message.message.content[0].content)
    expect(projection.content.charCodeAt(projection.content.length - 1)).toBe(0xD800)
  })
})

test('short reads, oversized reads and non-Read events keep their identities without idle work', () => {
  withIdleCallbacks(callbacks => {
    const nonRead = readFrame('x'.repeat(8192))
    const nonReadFrame: ServerFrame = {
      ...nonRead,
      event: {
        ...nonRead.event,
        message: { ...nonRead.event.message, tool_use_result: { stdout: 'x'.repeat(8192) } },
      },
    }
    const frames = [ready, readFrame('small'), readFrame('x'.repeat(128 * 1024 + 1)), nonReadFrame]
    const retained = retainReadResults(frames)
    expect(retained).toBe(frames)
    for (let index = 0; index < frames.length; index++) expect(retained[index]).toBe(frames[index])
    expect(callbacks).toHaveLength(0)
  })
})
