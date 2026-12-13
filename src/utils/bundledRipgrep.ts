import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync,
  readSync, realpathSync, rmSync, writeFileSync, type BigIntStats,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const BUNDLED_RIPGREP_SHA256 = {
  'arm64-darwin': '8ec397688ca4e7564877143cbe771531e12995363c06c5dc266d51a983d4dc5a',
  'x64-linux': 'c2feed7a376d3754958fa6235a6ef88a74bcabc9b0cfccacbd48939b5f87860d',
} as const

let packagedPath: string | undefined
const verifiedPaths = new Map<boolean, { path: string; identity: string }>()

// Called by the compiled desktop entrypoint with its own resource path.
export function setPackagedRipgrepPath(path: string): void {
  packagedPath = path
  verifiedPaths.clear()
}

export function bundledRipgrepPath(): string {
  const executable = process.platform === 'win32' ? 'rg.exe' : 'rg'
  return packagedPath ?? fileURLToPath(new URL(
    `../vendor/ripgrep/${process.arch}-${process.platform}/${executable}`,
    import.meta.url,
  ))
}

function executableIdentity(stat: BigIntStats): string | undefined {
  if (stat.isFile() && (stat.mode & 0o111n)) {
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  }
}

function readPinnedRipgrep(source: string, sha256: string): { bytes: Buffer; identity: string } | undefined {
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd, { bigint: true })
    const identity = executableIdentity(stat)
    if (!identity || stat.size > 8n * 1024n * 1024n) return
    const bytes = Buffer.alloc(Number(stat.size))
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) return
    if (executableIdentity(fstatSync(fd, { bigint: true })) === identity) return { bytes, identity }
  } finally {
    closeSync(fd)
  }
}

/** Resolve the executable for the bounded, permission-checked shell proof. */
export function verifiedBundledRipgrepPath(copyOutsideWorkspace = false): string | undefined {
  try {
    const verified = verifiedPaths.get(copyOutsideWorkspace)
    if (verified) {
      return executableIdentity(lstatSync(verified.path, { bigint: true })) === verified.identity
        ? verified.path : undefined
    }
    const key = `${process.arch}-${process.platform}` as keyof typeof BUNDLED_RIPGREP_SHA256
    const pin = BUNDLED_RIPGREP_SHA256[key]
    if (!pin) return
    const source = bundledRipgrepPath()
    const pinned = readPinnedRipgrep(source, pin)
    if (!pinned) return

    // A source checkout can change after the proof. Execute only the verified
    // bytes from a private directory outside the checkout.
    const directory = copyOutsideWorkspace ? mkdtempSync(join(realpathSync(tmpdir()), 'catcode-rg-')) : undefined
    const path = directory ? join(directory, 'rg') : source
    if (directory) {
      process.once('exit', () => rmSync(directory, { force: true, recursive: true }))
      writeFileSync(path, pinned.bytes, { flag: 'wx', mode: 0o500 })
    }
    const identity = executableIdentity(lstatSync(path, { bigint: true }))
    if (!identity || (!directory && identity !== pinned.identity)) return
    verifiedPaths.set(copyOutsideWorkspace, { path, identity })
    return path
  } catch {
    // Missing or unverifiable companions fall back to ordinary permission checks.
  }
}
