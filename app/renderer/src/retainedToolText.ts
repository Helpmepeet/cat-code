import { isRecord } from '../../shared/narrow.js'
import type { ServerFrame } from '../../shared/protocol.js'
import { RetainedText } from './retainedText.js'
import { toolAckForResult } from './toolAck.js'

const MIN_CHARS = 4 * 1024
const MAX_CHARS = 128 * 1024
const MAX_PENDING = 4096
const pending = new Set<WeakRef<RetainedText>>()
const textByBlock = new WeakMap<object, RetainedText>()

// An idle callback can outlive both a closed tab and an evicted raw message.
// The queue must never own the history it is waiting to compact.
function compactIdle(deadline: IdleDeadline): void {
  const stop = performance.now() + 1
  for (const ref of pending) {
    if (deadline.timeRemaining() < 2 || performance.now() >= stop) break
    pending.delete(ref)
    ref.deref()?.compact()
  }
  if (pending.size > 0) requestIdleCallback(compactIdle)
}

function withContent<T extends object>(object: T, value: RetainedText): T {
  return Object.defineProperty(object, 'content', {
    enumerable: true,
    configurable: true,
    get: () => value.read(),
  })
}

function withStdout<T extends object>(source: T, value: RetainedText, newline: string): T {
  return Object.defineProperty({ ...source }, 'stdout', {
    enumerable: true,
    configurable: true,
    get: () => value.read() + newline,
  })
}

function retain<T extends object>(source: T, content: unknown): T {
  if (typeof content !== 'string' || content.length < MIN_CHARS || content.length > MAX_CHARS ||
    pending.size >= MAX_PENDING || textByBlock.has(source)) return source
  const value = new RetainedText(content)
  const copy = withContent({ ...source }, value)
  textByBlock.set(copy, value)
  if (pending.size === 0) requestIdleCallback(compactIdle)
  pending.add(new WeakRef(value))
  return copy
}

// The projection outlives the raw message. Share only the text cell, never
// the containing SDK object or its other payloads.
export function shareToolContent<T extends { content: string }>(block: object, projection: T): T {
  const value = textByBlock.get(block)
  if (!value) return projection
  // A collapsed card needs its acknowledgement even when the body stays cold.
  toolAckForResult(projection)
  return withContent(projection, value)
}

function retainToolFrame(frame: ServerFrame): ServerFrame {
  if (frame.kind !== 'event' || frame.event.type !== 'message') return frame
  const message = frame.event.message
  if (message?.type !== 'user') return frame
  const result = message.tool_use_result
  const body = message.message
  const original = body?.content
  if (!isRecord(result) || !Array.isArray(original)) return frame
  // Bash often supplies the same text twice, with a final newline only in
  // stdout. A single cell keeps both views exact even after raw-log eviction.
  if (typeof result.stdout === 'string' && original.length === 1) {
    const block = original[0]
    if (block?.type !== 'tool_result' || typeof block.content !== 'string') return frame
    const text = block.content
    if (text.length < MIN_CHARS || text.length > MAX_CHARS ||
      result.stdout.length > text.length + 2 || !result.stdout.startsWith(text)) return frame
    const newline = result.stdout.slice(text.length)
    if (newline !== '' && newline !== '\n' && newline !== '\r\n') return frame
    const retained = retain(block, text)
    const cell = textByBlock.get(retained)
    if (!cell || retained === block) return frame
    return {
      ...frame,
      event: {
        ...frame.event,
        message: {
          ...message,
          message: { ...body, content: [retained] },
          tool_use_result: withStdout(result, cell, newline),
        },
      },
    }
  }
  if (result.type !== 'text' || !isRecord(result.file)) return frame
  const file = retain(result.file, result.file.content)
  const content = original.map(block =>
    block?.type === 'tool_result' ? retain(block, block.content) : block)
  if (file === result.file && content.every((block, index) => block === original[index])) return frame
  return {
    ...frame,
    event: {
      ...frame.event,
      message: {
        ...message,
        message: { ...body, content },
        tool_use_result: file === result.file ? result : { ...result, file },
      },
    },
  }
}

export function retainToolText(frames: readonly ServerFrame[]): readonly ServerFrame[] {
  if (typeof requestIdleCallback !== 'function') return frames
  let next: ServerFrame[] | undefined
  for (let index = 0; index < frames.length; index++) {
    const frame = retainToolFrame(frames[index])
    if (frame === frames[index]) continue
    next ??= frames.slice()
    next[index] = frame
  }
  return next ?? frames
}
