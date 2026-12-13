import { LRUCache } from 'lru-cache'
import { AsyncLocalStorage } from 'node:async_hooks'
import { normalize } from 'path'
import type { FileIdentity } from './file.js'

const codeModeReadScope = new AsyncLocalStorage<{
  toolUseId: string
  notebookReads?: FileStateCache
}>()

/** Host-only invocation scope. Guest inputs must never select delivery provenance. */
export function withCodeModeRead<T>(
  toolUseId: string,
  callback: () => T,
  notebookReads?: FileStateCache,
): T {
  return codeModeReadScope.run({ toolUseId, notebookReads }, callback)
}

export function isCodeModeRead(toolUseId: string | undefined): boolean {
  return toolUseId !== undefined && codeModeReadScope.getStore()?.toolUseId === toolUseId
}

export function getCodeModeNotebookReads(
  toolUseId: string | undefined,
): FileStateCache | undefined {
  const scope = codeModeReadScope.getStore()
  return scope && scope.toolUseId === toolUseId ? scope.notebookReads : undefined
}

// Native batch preflight keeps a full snapshot on the host. Bound it
// separately from guest delivery because even newline-dense input allocates
// a line table during the permission-checked Read.
export const CODE_MODE_PATCH_BATCH_BYTES = 2 * 1024 * 1024
export const CODE_MODE_NATIVE_BATCH_BYTES = 4 * 1024 * 1024

export type FileReadOperation = {
  op: 'text' | 'exists' | 'slice' | 'batch'
  offset?: number
  limit?: number
  batchBackend?: 'edit' | 'patch'
}

export function codeModeBatchReadLimitMessage(operation: FileReadOperation): string {
  return operation.batchBackend === 'edit'
    ? 'Batch Edit requires a full snapshot of a file up to 4 MiB. Use a single edit() for an independently safe change.'
    : 'Patch-backed edit() requires a full snapshot of a file up to 2 MiB. Use the granted apply_patch tool for a scoped update.'
}

type CodeModeFileReadSource = {
  receipt: { file: Record<string, unknown> }
  path: string
  identity: FileIdentity
  text?: string
  numLines: number
}

const codeModeFileReads = new AsyncLocalStorage<{
  toolUseId: string
  operation: FileReadOperation
  source?: CodeModeFileReadSource
}>()

export function withCodeModeFileRead<T>(toolUseId: string, operation: FileReadOperation | undefined, run: () => T): T {
  return operation ? codeModeFileReads.run({ toolUseId, operation }, run) : run()
}

export function getCodeModeFileRead(toolUseId: string | undefined): FileReadOperation | undefined {
  const read = codeModeFileReads.getStore()
  return read && read.toolUseId === toolUseId ? read.operation : undefined
}

export function recordCodeModeFileReadSource(toolUseId: string | undefined, source: CodeModeFileReadSource): void {
  const read = codeModeFileReads.getStore()
  if (read && read.toolUseId === toolUseId) read.source = source
}

export function getCodeModeTextReadSource(receipt: unknown) {
  const source = codeModeFileReads.getStore()?.source
  return source?.receipt === receipt ? source : undefined
}

/** PostToolUse hooks see the authorized text rather than the compact transcript preview. */
export function codeModeReadHookOutput(receipt: unknown): unknown {
  const source = getCodeModeTextReadSource(receipt)
  if (source?.text === undefined) return receipt
  return {
    ...source.receipt,
    file: { ...source.receipt.file, content: source.text, numLines: source.numLines },
  }
}

export type FileState = {
  content: string
  timestamp: number
  offset: number | undefined
  limit: number | undefined
  // True only when this state came from a Read tool result returned to the
  // model. The range/truncation fields below still decide whether the model
  // saw enough to authorize a bare file deletion. Internal refreshes and
  // attachment bookkeeping must never set this.
  isWriteAuthorizedRead?: boolean
  // True when this entry was populated by auto-injection (e.g. CLAUDE.md) and
  // the injected content did not match disk (stripped HTML comments, stripped
  // frontmatter, truncated MEMORY.md). The model has only seen a partial view;
  // This cannot authorize a bare deletion. `content` here holds the
  // RAW disk bytes (for getChangedFiles diffing), not what the model saw.
  isPartialView?: boolean
  // True when Read stopped before the requested file view was complete, either
  // at the default line cap or at the rendered-token cap. Kept separate from
  // isPartialView, which also gates Read's dedup — a truncated read is still a
  // valid dedup target, it just isn't proof the model saw the whole file.
  isTruncatedView?: boolean
  // Captured alongside a Read. Bare deletion requires a model-visible,
  // complete read and rechecks this identity before removing the file.
  fileIdentity?: FileIdentity
}

/**
 * A bare deletion carries no old-content anchors, so only a complete, unbounded
 * model-visible Read from the first line can authorize it. Edit and Write do not
 * depend on this provenance.
 */
export function isCompleteUnboundedRead(
  fileState: FileState | undefined,
): boolean {
  return (
    fileState !== undefined &&
    fileState.isWriteAuthorizedRead === true &&
    fileState.offset === 1 &&
    fileState.limit === undefined &&
    !fileState.isPartialView &&
    !fileState.isTruncatedView
  )
}

// Default max entries for read file state caches
export const READ_FILE_STATE_CACHE_SIZE = 100

// Default size limit for file state caches (25MB)
// This prevents unbounded memory growth from large file contents
const DEFAULT_MAX_CACHE_SIZE_BYTES = 25 * 1024 * 1024

/**
 * A file state cache that normalizes all path keys before access.
 * This ensures consistent cache hits regardless of whether callers pass
 * relative vs absolute paths with redundant segments (e.g. /foo/../bar)
 * or mixed path separators on Windows (/ vs \).
 */
export class FileStateCache {
  private cache: LRUCache<string, FileState>

  constructor(maxEntries: number, maxSizeBytes: number) {
    this.cache = new LRUCache<string, FileState>({
      max: maxEntries,
      maxSize: maxSizeBytes,
      sizeCalculation: value => Math.max(1, Buffer.byteLength(value.content)),
    })
  }

  get(key: string): FileState | undefined {
    return this.cache.get(normalize(key))
  }

  set(key: string, value: FileState): this {
    this.cache.set(normalize(key), value)
    return this
  }

  has(key: string): boolean {
    return this.cache.has(normalize(key))
  }

  delete(key: string): boolean {
    return this.cache.delete(normalize(key))
  }

  clear(): void {
    this.cache.clear()
  }

  get size(): number {
    return this.cache.size
  }

  get max(): number {
    return this.cache.max
  }

  get maxSize(): number {
    return this.cache.maxSize
  }

  get calculatedSize(): number {
    return this.cache.calculatedSize
  }

  keys(): Generator<string> {
    return this.cache.keys()
  }

  entries(): Generator<[string, FileState]> {
    return this.cache.entries()
  }

  dump(): ReturnType<LRUCache<string, FileState>['dump']> {
    return this.cache.dump()
  }

  load(entries: ReturnType<LRUCache<string, FileState>['dump']>): void {
    this.cache.load(entries)
  }
}

/**
 * Factory function to create a size-limited FileStateCache.
 * Uses LRUCache's built-in size-based eviction to prevent memory bloat.
 * Note: Images are not cached (see FileReadTool) so size limit is mainly
 * for large text files, notebooks, and other editable content.
 */
export function createFileStateCacheWithSizeLimit(
  maxEntries: number,
  maxSizeBytes: number = DEFAULT_MAX_CACHE_SIZE_BYTES,
): FileStateCache {
  return new FileStateCache(maxEntries, maxSizeBytes)
}

// Helper function to convert cache to object (used by compact.ts)
export function cacheToObject(
  cache: FileStateCache,
): Record<string, FileState> {
  return Object.fromEntries(cache.entries())
}

// Helper function to get all keys from cache (used by several components)
export function cacheKeys(cache: FileStateCache): string[] {
  return Array.from(cache.keys())
}

// Helper function to clone a FileStateCache
// Preserves size limit configuration from the source cache
export function cloneFileStateCache(cache: FileStateCache): FileStateCache {
  const cloned = createFileStateCacheWithSizeLimit(cache.max, cache.maxSize)
  cloned.load(cache.dump())
  return cloned
}

// Merge two file state caches, with more recent entries (by timestamp) overriding older ones
export function mergeFileStateCaches(
  first: FileStateCache,
  second: FileStateCache,
): FileStateCache {
  const merged = cloneFileStateCache(first)
  for (const [filePath, fileState] of second.entries()) {
    const existing = merged.get(filePath)
    // Only override if the new entry is more recent
    if (!existing || fileState.timestamp > existing.timestamp) {
      merged.set(filePath, fileState)
    }
  }
  return merged
}
