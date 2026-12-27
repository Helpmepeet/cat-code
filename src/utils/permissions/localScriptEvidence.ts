import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import { LRUCache } from 'lru-cache'
import { onSessionSwitch } from '../../bootstrap/state.js'
import { stripWrappersFromArgv } from '../../tools/BashTool/pathValidation.js'
import type { FileMutationPublication } from '../../tools/FileEditTool/shared.js'
import { parseForSecurityFromAst } from '../bash/ast.js'
import { getParserModule } from '../bash/bashParser.js'
import { fileIdentitiesEqual, type FileIdentity } from '../file.js'
import type { FileStateCache } from '../fileStateCache.js'

const maxBytes = 4096
type Creation = { identity: FileIdentity; sha256: string }
type LocalScript = { path: string; sha256: string; source: string }

// A read, a restored transcript, and a worker's cloned cache cannot establish
// creation. Only successful file-tool publications in this run can do so.
let creations = new WeakMap<FileStateCache, LRUCache<string, Creation>>()
// /clear reuses the cache object. Compaction clears it within the same run.
onSessionSwitch(() => { creations = new WeakMap() })

export function recordLocalFilePublication(
  cache: FileStateCache,
  publication: FileMutationPublication,
  encode: (content: string) => Buffer,
): void {
  const { absoluteFilePath: path, expectedIdentity: previous, publishedIdentity: identity, afterContent } = publication
  let files = creations.get(cache)
  const prior = files?.peek(path)
  files?.delete(path)
  if (!identity || afterContent === null || identity.size > maxBytes) return
  // Rollback restores an existing file without an expected identity.
  if (publication.existedBefore && (!previous || !prior || !fileIdentitiesEqual(prior.identity, previous))) return
  const bytes = encode(afterContent)
  if (bytes.length !== identity.size) return
  if (!files) {
    files = new LRUCache({ max: cache.max })
    creations.set(cache, files)
  }
  files.set(path, { identity, sha256: createHash('sha256').update(bytes).digest('hex') })
}

function scriptOperand(argv: string[], published: (path: string) => boolean): string | undefined {
  const [executable, ...args] = stripWrappersFromArgv(argv)
  if (!executable) return
  const name = basename(executable)
  const shell = /^(?:bash|dash|sh|zsh|ksh)$/.test(name)
  const python = /^python(?:\d+(?:\.\d+)?)?$/.test(name)
  if (shell || python || ['node', 'bun', 'ruby', 'perl'].includes(name)) {
    let i = 0
    if (name === 'bun' && args[0] === 'run') i++
    while (i < args.length) {
      const arg = args[i++]!
      if (arg === '--') return args[i]
      if (!arg.startsWith('-')) return arg
      if (shell && /^-[euxv]+$/.test(arg)) continue
      if (python && /^-[BuIOES]+$/.test(arg)) continue
      return
    }
    return
  }
  // The macOS Electron launcher runs the JS entry file. Preserve a published
  // wrapper's own identity and never infer an entry from a flag or app directory.
  const entry = args[0]
  if (/(?:^|\/)Electron\.app\/Contents\/MacOS\/Electron$/.test(executable) &&
      entry && !entry.startsWith('-') && /\.[cm]?js$/.test(entry) && !published(executable)) {
    return entry
  }
  if (executable.includes('/')) return executable
}

function readScript(operandPath: string, { identity, sha256 }: Creation): LocalScript | undefined {
  // Never follow a replacement symlink or wait on a FIFO. Read one extra
  // byte to reject growth, and compare against the bytes the tool published.
  const fd = openSync(operandPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.dev !== identity.device || stat.ino !== identity.inode || stat.size > maxBytes) return
    const buffer = Buffer.alloc(maxBytes + 1)
    const length = readSync(fd, buffer, 0, buffer.length, 0)
    if (length !== stat.size || length > maxBytes) return
    const bytes = buffer.subarray(0, length)
    if (bytes.includes(0) || createHash('sha256').update(bytes).digest('hex') !== sha256) return
    const source = bytes.toString('utf8')
    if (Buffer.from(source).equals(bytes)) return { path: resolve(operandPath), sha256, source }
  } finally {
    closeSync(fd)
  }
}

export function localScriptsForReview(cache: FileStateCache, command: string, cwd: string): LocalScript[] {
  const files = creations.get(cache)
  if (!files?.size) return []
  const scripts = new Map<string, LocalScript>()
  try {
    const root = getParserModule()?.parse(command)
    if (!root) return []
    const parsed = parseForSecurityFromAst(command, root)
    if (parsed.kind !== 'simple') return []
    // An earlier shell operation can change the cwd or replace a later
    // operand. Only follow a chain of direct script invocations.
    for (const { argv, redirects } of parsed.commands) {
      const operand = scriptOperand(argv, path => files.has(resolve(cwd, path)))
      if (!operand) break
      const path = resolve(cwd, operand)
      const outputs = redirects.filter(r => r.op.includes('>'))
      if (outputs.some(r => resolve(cwd, r.target) === path)) break
      if (!scripts.has(path)) {
        const creation = files.peek(path)
        if (!creation) break
        // Let the OS resolve '..' after symlinks, just as the interpreter will.
        const script = readScript(isAbsolute(operand) ? operand : cwd + sep + operand, creation)
        if (!script) break
        scripts.set(path, script)
      }
      if (outputs.length) break
    }
  } catch {
    // Parsing or opening a file can fail. Keep the original Bash command alone.
    return []
  }
  return [...scripts.values()]
}
