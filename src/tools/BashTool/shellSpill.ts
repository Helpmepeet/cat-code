import { constants, type BigIntStats } from 'node:fs'
import { link, lstat, open, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { sameFileVersion } from '../../utils/fsOperations.js'

export type ShellSpill = {
  path: string
  stat: BigIntStats
  complete: boolean
}

export async function verifyShellSpill(spill: ShellSpill): Promise<boolean> {
  const current = await lstat(spill.path, { bigint: true }).catch(() => undefined)
  return !!current && sameFileVersion(spill.stat, current)
}

/** Retain the exact file version read at Bash exit. Hard linking changes its
 * ctime. For a failed link, copy bytes from the already-bound descriptor. */
export async function retainShellSpill(
  path: string, expected: BigIntStats, destination: string, maxBytes: number, complete: boolean,
): Promise<ShellSpill | undefined> {
  const capped = expected.size > BigInt(maxBytes)
  const access = capped ? constants.O_RDWR : constants.O_RDONLY
  let created = false
  let retained = false
  try {
    await using source = await open(path, access | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (!sameFileVersion(expected, await source.stat({ bigint: true })) ||
        !sameFileVersion(expected, await lstat(path, { bigint: true }))) return
    if (capped) await source.truncate(maxBytes)
    const before = capped ? await source.stat({ bigint: true }) : expected
    if (capped && before.size !== BigInt(maxBytes)) return
    // On macOS realpath(/dev/fd/N) may return either hard link. A later
    // Read of the saved result must resolve under tool-results every time.
    const linked = process.platform !== 'darwin' &&
      await link(path, destination).then(() => true, () => false)
    let copiedVersion: BigIntStats | undefined
    if (linked) {
      created = true
    } else {
      await using target = await open(destination, 'wx', 0o600)
      created = true
      if (!await copySpill(source, target, Number(before.size))) return
      copiedVersion = await target.stat({ bigint: true })
    }
    const after = await source.stat({ bigint: true })
    const output = await lstat(destination, { bigint: true })
    if (!output.isFile() || output.size !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs ||
        (linked ? !sameFileVersion(after, output) :
          !copiedVersion || !sameFileVersion(copiedVersion, output) || !sameFileVersion(before, after))) return
    retained = true
    return { path: destination, stat: output, complete: complete && !capped }
  } catch {
    return
  } finally {
    if (created && !retained) await unlink(destination).catch(() => {})
  }
}

/** A failed command can be too long for its error message without being long
 * enough for the shell to keep its own output file. */
export async function saveShellSpill(text: string, destination: string, complete: boolean): Promise<ShellSpill | undefined> {
  try {
    await writeFile(destination, text, { flag: 'wx', mode: 0o600 })
    return { path: destination, stat: await lstat(destination, { bigint: true }), complete }
  } catch {
    // The error still carries its own excerpt.
    return
  }
}

async function usingVerifiedSpill<T>(
  spill: ShellSpill,
  read: (file: FileHandle) => Promise<T | undefined>,
): Promise<T | undefined> {
  try {
    await using file = await open(spill.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (!sameFileVersion(spill.stat, await file.stat({ bigint: true }))) return
    const result = await read(file)
    if (result === undefined || !sameFileVersion(spill.stat, await file.stat({ bigint: true })) || !await verifyShellSpill(spill)) return
    return result
  } catch {
    return
  }
}

async function readBytes(file: FileHandle, start: number, bytes: Buffer): Promise<boolean> {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, start + offset)
    if (!bytesRead) return false
    offset += bytesRead
  }
  return true
}

async function copySpill(source: FileHandle, target: FileHandle, length: number): Promise<boolean> {
  const page = Buffer.allocUnsafe(Math.min(256 * 1024, length))
  for (let position = 0; position < length; position += page.length) {
    const chunk = page.subarray(0, Math.min(page.length, length - position))
    if (!await readBytes(source, position, chunk)) return false
    for (let written = 0; written < chunk.length;) {
      const { bytesWritten } = await target.write(chunk, written, chunk.length - written, position + written)
      if (!bytesWritten) return false
      written += bytesWritten
    }
  }
  return true
}

// With a capped spill, its last bytes may be the beginning of a UTF-8
// character. Keep only the complete text boundary in that case.
function completeUtf8End(tail: Buffer): number {
  let start = tail.length - 1
  while (start >= 0 && (tail[start]! & 0xc0) === 0x80) start--
  if (start < 0) return tail.length
  const lead = tail[start]!
  const width = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
  return tail.length - start < width ? start : tail.length
}

/** Validate the text without allocating a host or guest string the size of the
 * spill. Decline raw protocol hints rather than exposing them piecemeal. */
export async function inspectShellSpill(spill: ShellSpill, signal: AbortSignal): Promise<number | undefined> {
  const bytes = Number(spill.stat.size)
  return usingVerifiedSpill(spill, async file => {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const marker = '<claude-code-hint'
    const page = Buffer.allocUnsafe(Math.min(256 * 1024, bytes))
    let suffix = ''
    for (let offset = 0; offset < bytes; offset += page.length) {
      signal.throwIfAborted()
      const length = Math.min(page.length, bytes - offset)
      const chunk = page.subarray(0, length)
      if (!await readBytes(file, offset, chunk)) return
      // An image data URL is media and must remain on the ordinary delivery path.
      if (offset === 0 && /^data:image\//i.test(chunk.subarray(0, 11).toString('ascii'))) return
      const text = suffix + decoder.decode(chunk, { stream: true })
      if (text.includes(marker)) return
      suffix = text.slice(1 - marker.length)
    }
    signal.throwIfAborted()
    if (spill.complete) {
      decoder.decode()
      return bytes
    }
    const tail = page.subarray(0, Math.min(4, bytes))
    if (!await readBytes(file, bytes - tail.length, tail)) return
    return bytes - tail.length + completeUtf8End(tail)
  })
}

export async function readShellSpillRange(
  spill: ShellSpill, savedBytes: number, start: number, maxBytes: number, signal?: AbortSignal,
): Promise<{ text: string; nextOffset: number } | undefined> {
  return usingVerifiedSpill(spill, async file => {
    signal?.throwIfAborted()
    const end = Math.min(savedBytes, start + maxBytes)
    // Probe the next byte when the range ends before EOF, so decoding never
    // cuts through a code point. A caller-supplied start must be aligned.
    const buffer = Buffer.allocUnsafe(end - start + Number(end < savedBytes))
    if (!await readBytes(file, start, buffer)) return
    if ((buffer[0]! & 0xc0) === 0x80) return
    let length = end - start
    if (end < savedBytes) {
      while (length > 0 && (buffer[length]! & 0xc0) === 0x80) length--
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length))
    signal?.throwIfAborted()
    return { text, nextOffset: start + length }
  })
}
