import { isRecord } from './narrow.js'
import type { ServerFrame } from './protocol.js'

const MIN_CHARS = 4096

// Transport serializes the SDK result and the model-facing block separately.
// Restore sharing locally after each copy. Keep both values on the wire and
// charge the full serialized size, including any whitespace differences.
export function shareToolResultStrings(
  frame: ServerFrame,
  reuse?: <T extends object>(record: T, field: keyof T) => T,
): ServerFrame {
  if (frame.kind !== 'event' || frame.event.type !== 'message') return frame
  const message = frame.event.message
  if (message?.type !== 'user' || !isRecord(message.tool_use_result)) return frame
  const output = message.tool_use_result
  const body = message.message
  const content = body?.content
  if (!Array.isArray(content) || content.length !== 1) return frame
  const result = content[0]
  if (result?.type !== 'tool_result') return frame

  // A Read has two representations. Line numbers, CRLF and other formatting
  // belong to their respective fields, so look up each exact string separately.
  if (reuse && output.type === 'text' && isRecord(output.file) && typeof result.content === 'string') {
    const file = reuse(output.file, 'content')
    const block = reuse(result, 'content')
    if (file === output.file && block === result) return frame
    return {
      ...frame,
      event: {
        ...frame.event,
        message: {
          ...message,
          message: { ...body, content: [block] },
          tool_use_result: { ...output, file },
        },
      },
    }
  }

  if (output.type === 'image' && isRecord(output.file)) {
    const parts = result.content
    if (!Array.isArray(parts) || parts.length !== 1 || parts[0]?.type !== 'image') return frame
    const source = parts[0].source
    if (source?.type !== 'base64' || typeof source.data !== 'string' ||
      source.data.length < MIN_CHARS || output.file.base64 !== source.data) return frame
    const image = reuse ? reuse(source, 'data') : source
    return {
      ...frame,
      event: {
        ...frame.event,
        message: {
          ...message,
          message: image === source ? body : {
            ...body,
            content: [{ ...result, content: [{ ...parts[0], source: image }] }],
          },
          tool_use_result: { ...output, file: { ...output.file, base64: image.data } },
        },
      },
    }
  }

  // A renderer may already share a lazily decoded body with its raw log.
  // Reading and replacing that getter would pin a decoded copy in the log.
  const stdout: unknown = Object.getOwnPropertyDescriptor(output, 'stdout')?.value
  if (typeof stdout !== 'string' || typeof result.content !== 'string') return frame
  const text = result.content
  // Bash can trim leading blank lines and the trailing newline. A small gap
  // bounds the search and avoids pinning a large stdout behind a tiny slice.
  if (text.length < MIN_CHARS || stdout.length < text.length || stdout.length > text.length + 64) return frame
  const start = stdout.indexOf(text)
  if (start < 0) return frame

  const shell = reuse ? reuse(output, 'stdout') : output
  const shared = shell === output ? stdout : shell.stdout
  if (typeof shared !== 'string') return frame

  return {
    ...frame,
    event: {
      ...frame.event,
      message: {
        ...message,
        tool_use_result: shell,
        message: {
          ...body,
          content: [{ ...result, content: shared.slice(start, start + text.length) }],
        },
      },
    },
  }
}
