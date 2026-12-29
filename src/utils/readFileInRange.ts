// ---------------------------------------------------------------------------
// readFileInRange — line-oriented file reader with two code paths
// ---------------------------------------------------------------------------
//
// Returns lines [offset, offset + maxLines) from a file.
//
// Fast path (regular files < 10 MB):
//   Reads the whole file with readFile(), then selects a contiguous range
//   in memory without building a table of individual lines.
//
// Streaming path (large files, pipes, devices, etc.):
//   Uses createReadStream with manual indexOf('\n') scanning.  Content is
//   only accumulated for lines inside the requested range — lines outside
//   the range are counted (for totalLines) but discarded, so reading line
//   1 of a 100 GB file won't balloon RSS.
//
//   All event handlers (streamOnOpen/Data/End) are module-level named
//   functions with zero closures.  State lives in a StreamState object;
//   handlers access it via `this`, bound at registration time.
//
//   Lifecycle: `open`, `end`, and `error` use .once() (auto-remove).
//   `data` fires until the stream ends or is destroyed — either way the
//   stream and state become unreachable together and are GC'd.
//
//   On error (including maxBytes exceeded), stream.destroy(err) emits
//   'error' → reject (passed directly to .once('error')).
//
// Both paths normally strip UTF-8 BOM and \r (CRLF → LF).
// requireUtf8Text rejects decoding errors and NUL bytes before returning text.
//
// The fast path reuses the initial metadata. Streams use fstat on open.
//
// maxBytes behavior depends on options.truncateOnByteLimit:
//   false (default): legacy semantics — throws FileTooLargeError if the FILE
//     size (fast path) or total streamed bytes (streaming) exceed maxBytes.
//   true: caps SELECTED OUTPUT at maxBytes.  Stops at the last complete line
//     that fits; sets truncatedByBytes in the result.  Never throws.
// ---------------------------------------------------------------------------

import { createReadStream, fstat } from 'fs'
import { stat as fsStat, readFile } from 'fs/promises'
import { formatFileSize } from './format.js'

const FAST_PATH_MAX_SIZE = 10 * 1024 * 1024 // 10 MB

export type ReadFileRangeResult = {
  content: string
  lineCount: number
  totalLines: number
  totalBytes: number
  readBytes: number
  mtimeMs: number
  /** true when output was clipped to maxBytes under truncate mode */
  truncatedByBytes?: boolean
}

export class FileTooLargeError extends Error {
  constructor(
    public sizeInBytes: number,
    public maxSizeBytes: number,
  ) {
    super(
      `File content (${formatFileSize(sizeInBytes)}) exceeds maximum allowed size (${formatFileSize(maxSizeBytes)}). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.`,
    )
    this.name = 'FileTooLargeError'
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

async function statRegularFile(filePath: string) {
  const stats = await fsStat(filePath)

  if (stats.isDirectory()) {
    throw new Error(
      `EISDIR: illegal operation on a directory, read '${filePath}'`,
    )
  }

  return stats.isFile() ? stats : undefined
}

export async function readFileInRange(
  filePath: string,
  offset = 0,
  maxLines?: number,
  maxBytes?: number,
  signal?: AbortSignal,
  options?: {
    truncateOnByteLimit?: boolean
    requireUtf8Text?: boolean
    preserveText?: boolean
    /** Fresh handle metadata for a regular file already opened by this caller. */
    regularFile?: { size: number; mtimeMs: number }
  },
): Promise<ReadFileRangeResult> {
  signal?.throwIfAborted()
  const truncateOnByteLimit = options?.truncateOnByteLimit ?? false
  const utf8Decoder = options?.requireUtf8Text
    ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    : undefined

  // Use fresh metadata to decide the code path and guard against OOM.
  // For regular files under 10 MB: readFile + in-memory split (fast).
  // Everything else (large files, FIFOs, devices): streaming.
  const stats = options?.regularFile ?? (await statRegularFile(filePath))

  if (stats && stats.size < FAST_PATH_MAX_SIZE) {
    if (
      !truncateOnByteLimit &&
      maxBytes !== undefined &&
      stats.size > maxBytes
    ) {
      throw new FileTooLargeError(stats.size, maxBytes)
    }

    const text = utf8Decoder
      ? decodeUtf8Text(utf8Decoder, await readFile(filePath, { signal }))
      : await readFile(filePath, { encoding: 'utf8', signal })
    return readFileInRangeFast(
      text,
      stats.mtimeMs,
      offset,
      maxLines,
      truncateOnByteLimit ? maxBytes : undefined,
      options?.preserveText,
    )
  }

  return readFileInRangeStreaming(
    filePath,
    offset,
    maxLines,
    maxBytes,
    truncateOnByteLimit,
    signal,
    utf8Decoder,
    options?.preserveText,
  )
}

function decodeUtf8Text(decoder: TextDecoder, bytes?: Uint8Array, stream = false): string {
  let text: string
  try {
    text = decoder.decode(bytes, { stream })
  } catch {
    throw new Error('Read returned a non-text result because the file contains invalid UTF-8.')
  }
  if (text.includes('\0')) throw new Error('Read returned a non-text result because the file contains a NUL byte.')
  return text
}

// ---------------------------------------------------------------------------
// Fast path — readFile + in-memory scan
// ---------------------------------------------------------------------------

function readFileInRangeFast(
  raw: string,
  mtimeMs: number,
  offset: number,
  maxLines: number | undefined,
  truncateAtBytes: number | undefined,
  preserveText = false,
): ReadFileRangeResult {
  const text = !preserveText && raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const totalBytes = Buffer.byteLength(text)
  const selection = createSelection(
    offset,
    maxLines,
    preserveText,
    truncateAtBytes !== undefined && totalBytes > truncateAtBytes ? truncateAtBytes : undefined,
  )
  selectLines(selection, text, true)
  return selectedRange(selection, totalBytes, mtimeMs)
}

// A range is contiguous. Keep at most one slice per input chunk, even for
// files with millions of short lines. Count lines after the limit as usual.
function createSelection(
  offset: number,
  maxLines: number | undefined,
  preserveText: boolean,
  byteLimit: number | undefined,
) {
  return {
    offset,
    endLine: maxLines === undefined ? Infinity : offset + maxLines,
    preserveText,
    byteLimit,
    parts: [] as string[],
    lineCount: 0,
    totalLines: 0,
    selectedBytes: 0,
    truncatedByBytes: false,
  }
}
type Selection = ReturnType<typeof createSelection>

/** Select complete lines. Return the start of the unfinished trailing fragment. */
function selectLines(state: Selection, text: string, final: boolean): number {
  let start = 0
  let first = -1
  let last = 0
  while (true) {
    const newline = text.indexOf('\n', start)
    if (newline < 0 && !final) break
    const index = state.totalLines++
    if (index >= state.offset && index < state.endLine) {
      let end = newline < 0 ? text.length : newline
      if (!state.preserveText && end > start && text.charCodeAt(end - 1) === 13) end--
      if (state.byteLimit !== undefined) {
        const sep = state.lineCount ? 1 : 0
        const next = state.selectedBytes + sep + Buffer.byteLength(text.slice(start, end))
        if (next > state.byteLimit) {
          state.truncatedByBytes = true
          state.endLine = index
        } else {
          state.selectedBytes = next
        }
      }
      if (!state.truncatedByBytes) {
        if (first < 0) first = start
        last = end
        state.lineCount++
      }
    }
    if (newline < 0) break
    start = newline + 1
  }
  if (first >= 0) {
    // The final selected CR was handled above. Normalize interior CRLF pairs together.
    state.parts.push(copyRange(text, first, last, state.preserveText))
  }
  return start
}

function copyRange(text: string, start: number, end: number, preserveText: boolean): string {
  const part = text.slice(start, end)
  if (!preserveText && part.includes('\r\n')) {
    // A global replacement can allocate one match per line. Compact a private
    // UTF-8 buffer instead. CR and LF cannot occur inside a multibyte character.
    const bytes = Buffer.from(part)
    let write = 0
    for (let read = 0; read < bytes.length; read++) {
      if (bytes[read] === 13 && bytes[read + 1] === 10) continue
      bytes[write++] = bytes[read]!
    }
    return bytes.toString('utf8', 0, write)
  }
  // A small preview on Bun can otherwise pin its entire input in the read cache.
  return part.length * 2 < text.length ? structuredClone(part) : part
}

function selectedRange(state: Selection, totalBytes: number, mtimeMs: number): ReadFileRangeResult {
  const content = state.parts.join('\n')
  return {
    content,
    lineCount: state.lineCount,
    totalLines: state.totalLines,
    totalBytes,
    readBytes: Buffer.byteLength(content),
    mtimeMs,
    ...(state.truncatedByBytes ? { truncatedByBytes: true } : {}),
  }
}

// ---------------------------------------------------------------------------
// Streaming path — createReadStream + event handlers
// ---------------------------------------------------------------------------

type StreamState = {
  stream: ReturnType<typeof createReadStream>
  utf8Decoder?: TextDecoder
  selection: Selection
  fileByteLimit: number | undefined
  resolve: (value: ReadFileRangeResult) => void
  reject: (reason: unknown) => void
  totalBytesRead: number
  partial: string[]
  partialBytes: number
  isFirstChunk: boolean
  resolveMtime: (ms: number) => void
  mtimeReady: Promise<number>
}

function streamOnOpen(this: StreamState, fd: number): void {
  fstat(fd, (err, stats) => {
    this.resolveMtime(err ? 0 : stats.mtimeMs)
  })
}

function takePartial(state: StreamState): string {
  const data = state.partial.join('')
  state.partial.length = 0
  state.partialBytes = 0
  return data
}

function streamOnData(this: StreamState, chunk: string | Buffer): void {
  if (typeof chunk !== 'string') {
    try {
      chunk = decodeUtf8Text(this.utf8Decoder!, chunk, true)
    } catch (error) {
      this.stream.destroy(error as Error)
      return
    }
    // The first decoded chunk can be empty when a multibyte character is split.
    if (chunk === '') return
  }
  if (this.isFirstChunk) {
    this.isFirstChunk = false
    if (!this.selection.preserveText && chunk.charCodeAt(0) === 0xfeff) {
      chunk = chunk.slice(1)
    }
  }

  this.totalBytesRead += Buffer.byteLength(chunk)
  if (
    this.fileByteLimit !== undefined &&
    this.totalBytesRead > this.fileByteLimit
  ) {
    this.stream.destroy(
      new FileTooLargeError(this.totalBytesRead, this.fileByteLimit),
    )
    return
  }

  const selection = this.selection
  let start = 0
  // Keep line fragments separate to avoid quadratic rescans of long lines.
  if (this.partial.length === 0 || chunk.includes('\n')) {
    if (this.partial.length > 0) {
      this.partial.push(chunk)
      chunk = takePartial(this)
    }
    start = selectLines(selection, chunk, false)
  }
  if (
    start >= chunk.length ||
    selection.totalLines < selection.offset ||
    selection.totalLines >= selection.endLine
  ) return

  // Bound an unfinished selected line even if it spans many chunks.
  const fragment = chunk.slice(start)
  if (selection.byteLimit !== undefined) {
    this.partialBytes += Buffer.byteLength(fragment)
    const sep = selection.lineCount ? 1 : 0
    // A trailing CR can still be normalized away at the next LF or EOF.
    // Keep it in partialBytes in case more text follows on the same line.
    const pendingCR = !selection.preserveText && fragment.endsWith('\r') ? 1 : 0
    if (selection.selectedBytes + sep + this.partialBytes - pendingCR > selection.byteLimit) {
      selection.truncatedByBytes = true
      selection.endLine = selection.totalLines
      this.partial.length = 0
      this.partialBytes = 0
      return
    }
  }
  this.partial.push(fragment)
}

function streamOnEnd(this: StreamState): void {
  if (this.utf8Decoder) {
    try {
      decodeUtf8Text(this.utf8Decoder) // Detect a partial final character at EOF.
    } catch (error) {
      this.reject(error)
      return
    }
  }
  const selection = this.selection
  selectLines(selection, takePartial(this), true)
  this.mtimeReady.then(mtimeMs => {
    this.resolve(selectedRange(selection, this.totalBytesRead, mtimeMs))
  })
}

function readFileInRangeStreaming(
  filePath: string,
  offset: number,
  maxLines: number | undefined,
  maxBytes: number | undefined,
  truncateOnByteLimit: boolean,
  signal?: AbortSignal,
  utf8Decoder?: TextDecoder,
  preserveText = false,
): Promise<ReadFileRangeResult> {
  return new Promise((resolve, reject) => {
    const state: StreamState = {
      stream: createReadStream(filePath, {
        encoding: utf8Decoder ? undefined : 'utf8',
        highWaterMark: 512 * 1024,
        ...(signal ? { signal } : undefined),
      }),
      utf8Decoder,
      selection: createSelection(
        offset,
        maxLines,
        preserveText,
        truncateOnByteLimit ? maxBytes : undefined,
      ),
      fileByteLimit: truncateOnByteLimit ? undefined : maxBytes,
      resolve,
      reject,
      totalBytesRead: 0,
      partial: [],
      partialBytes: 0,
      isFirstChunk: true,
      resolveMtime: () => {},
      mtimeReady: null as unknown as Promise<number>,
    }
    state.mtimeReady = new Promise<number>(r => {
      state.resolveMtime = r
    })

    state.stream.once('open', streamOnOpen.bind(state))
    state.stream.on('data', streamOnData.bind(state))
    state.stream.once('end', streamOnEnd.bind(state))
    state.stream.once('error', reject)
  })
}
