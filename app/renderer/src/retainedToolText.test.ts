import { expect, test } from 'bun:test'
import { PROTOCOL_VERSION, type ServerFrame } from '../../shared/protocol.js'
import { createRawMessageLogState, reduceRawMessageLog, selectRawMessageLog } from './rawMessageLog.js'
import { retainToolText } from './retainedToolText.js'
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
    const retained = retainToolText(frames)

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
    const retained = retainToolText([ready, frame])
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
    const retained = retainToolText([ready, frame])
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
    const retained = retainToolText(frames)
    expect(retained).toBe(frames)
    for (let index = 0; index < frames.length; index++) expect(retained[index]).toBe(frames[index])
    expect(callbacks).toHaveLength(0)
  })
})

function shellFrame(content: string, stdout = content) {
  const frame = readFrame(content)
  frame.event.message.message.content[0].content = content
  return {
    ...frame,
    event: {
      ...frame.event,
      message: {
        ...frame.event.message,
        tool_use_result: { stdout, stderr: '', interrupted: false },
      },
    },
  } satisfies ServerFrame
}

test('large matching shell output retains exact raw JSON and projection across idle compaction', () => {
  const content = '\uFEFF' + 'ภาษาไทย 🐈\toutput\r\n'.repeat(750) + 'end'
  for (const suffix of ['', '\n', '\r\n']) {
    withIdleCallbacks((callbacks, drain) => {
      const frame = shellFrame(content, content + suffix)
      const frames = [ready, frame]
      const expectedFrame = JSON.stringify(frame)
      const expectedMessage = JSON.stringify(frame.event.message)
      const expectedTranscript = projectServerFrames(createTranscriptState(), frames)
        .sessions.s.toolResultsByUseId.read
      const expectedProjection = JSON.stringify(expectedTranscript)
      const retained = retainToolText(frames)
      const stored = retained[1]
      expect(retained).not.toBe(frames)
      expect(stored).not.toBe(frame)
      expect(callbacks.length).toBeGreaterThan(0)

      if (stored.kind !== 'event' || stored.event.type !== 'message' ||
        stored.event.message.type !== 'user') throw new Error('Expected stored user message')
      const message = stored.event.message
      const blocks = message.message?.content
      const result = message.tool_use_result
      if (!Array.isArray(blocks) || !result || typeof result !== 'object') {
        throw new Error('Expected shell result')
      }
      const raw = reduceRawMessageLog(createRawMessageLogState(), batch(retained))
      const messages = selectRawMessageLog(raw, 's').messages
      const projection = projectServerFrames(createTranscriptState(), retained)
        .sessions.s.toolResultsByUseId.read
      for (const descriptor of [
        Object.getOwnPropertyDescriptor(blocks[0], 'content'),
        Object.getOwnPropertyDescriptor(result, 'stdout'),
        Object.getOwnPropertyDescriptor(projection, 'content'),
      ]) {
        expect(descriptor?.enumerable).toBe(true)
        expect(typeof descriptor?.get).toBe('function')
      }

      const checkFidelity = () => {
        expect(JSON.stringify(stored)).toBe(expectedFrame)
        expect(JSON.stringify(structuredClone(stored))).toBe(expectedFrame)
        expect(messages).toHaveLength(1)
        expect(JSON.stringify(messages[0])).toBe(expectedMessage)
        expect(projection.content).toBe(content)
        expect(JSON.stringify(projection)).toBe(expectedProjection)
        expect(JSON.stringify(structuredClone(projection))).toBe(expectedProjection)
        expect(JSON.stringify(frame)).toBe(expectedFrame)
      }

      checkFidelity()
      drain()
      checkFidelity()
      expect(Object.getOwnPropertyDescriptor(frame.event.message.message.content[0], 'content')?.get).toBeUndefined()
      expect(Object.getOwnPropertyDescriptor(frame.event.message.tool_use_result, 'stdout')?.get).toBeUndefined()
    })
  }
})

test('ineligible shell output keeps its identity without idle work', () => {
  withIdleCallbacks(callbacks => {
    const content = 'output'.repeat(1500)
    const multiple = shellFrame(content)
    multiple.event.message.message.content.push({
      type: 'tool_result', tool_use_id: 'other', content,
    })
    const frames = [
      ready,
      shellFrame('small'),
      shellFrame('x'.repeat(128 * 1024 + 1)),
      multiple,
      shellFrame(content, 'different'.repeat(1500)),
      shellFrame(content, 'prefix' + content),
      shellFrame(content, content + 'suffix'),
    ]
    const retained = retainToolText(frames)
    expect(retained).toBe(frames)
    for (let index = 0; index < frames.length; index++) {
      expect(retained[index]).toBe(frames[index])
    }
    expect(callbacks).toHaveLength(0)
  })
})

test('shell output with an unpaired surrogate remains exact after idle compaction', () => {
  withIdleCallbacks((callbacks, drain) => {
    const content = 'a'.repeat(8192) + '\uD800'
    const frame = shellFrame(content, content + '\n')
    const expected = JSON.stringify(frame)
    const retained = retainToolText([ready, frame])
    const projection = projectServerFrames(createTranscriptState(), retained)
      .sessions.s.toolResultsByUseId.read
    expect(callbacks.length).toBeGreaterThan(0)
    expect(retained[1]).not.toBe(frame)
    drain()
    expect(JSON.stringify(retained[1])).toBe(expected)
    expect(JSON.stringify(structuredClone(retained[1]))).toBe(expected)
    expect(projection.content).toBe(content)
    expect(projection.content.charCodeAt(projection.content.length - 1)).toBe(0xD800)
  })
})
