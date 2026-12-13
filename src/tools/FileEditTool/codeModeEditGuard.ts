import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { fileIdentitiesEqual, type FileIdentity } from '../../utils/file.js'
import { CODE_MODE_NATIVE_BATCH_BYTES } from '../../utils/fileStateCache.js'

const MAX_CODE_MODE_EDIT_GROWTH_BYTES = 2 * 1024 * 1024

export type CodeModeEditGuard = {
  expectedDigest: string
  replacements: number
  snapshot: { identity: FileIdentity }
  input: { old_string: string; new_string: string; replace_all?: boolean }
}

const editGuards = new AsyncLocalStorage<{ toolUseId: string; guard: CodeModeEditGuard | true }>()

export function withCodeModeEditGuard<T>(toolUseId: string, guard: CodeModeEditGuard | true | undefined, run: () => T): T {
  return guard ? editGuards.run({ toolUseId, guard }, run) : run()
}

export function getCodeModeEditGuard(toolUseId: string | undefined): CodeModeEditGuard | true | undefined {
  const current = editGuards.getStore()
  return current && current.toolUseId === toolUseId ? current.guard : undefined
}

export function digestCodeModeEditText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function verifyCodeModeEditSnapshot(guard: CodeModeEditGuard, text: string | undefined, identity: FileIdentity | undefined): asserts text is string {
  if (text === undefined || identity === undefined || !fileIdentitiesEqual(guard.snapshot.identity, identity) ||
      digestCodeModeEditText(text) !== guard.expectedDigest) {
    throw new Error('The file changed after batch edit preflight. Read the file and retry.')
  }
}

export function applyExactCodeModeEdit(
  text: string,
  oldString: string,
  newString: string,
  all: boolean,
  batch: boolean,
  encoding: BufferEncoding = 'utf8',
  batchBudget?: { maximumBytes: number; originalBytes: number },
): { text: string; replacements: number } {
  if (!oldString) {
    if (text) throw new Error('An edit of a nonempty file requires a nonempty anchor.')
    return { text: newString, replacements: newString ? 1 : 0 }
  }
  const offsets: number[] = []
  let matches = 0
  let position = text.indexOf(oldString)
  while (position !== -1) {
    if (!all && offsets.length < 5) offsets.push(position)
    matches++
    position = text.indexOf(oldString, position + oldString.length)
  }
  if (matches === 0) throw new Error(`Exact anchor not found in the file.${closestAnchor(text, oldString, batch)}`)
  if (!all && matches > 1) {
    // Point to the occurrences without copying file contents into the error.
    let line = 1
    let start = 0
    const locations = offsets.map(offset => {
      for (let i = start; i < offset; i++) if (text.charCodeAt(i) === 10) { line++; start = i + 1 }
      return `line ${line}, column ${offset - start + 1}`
    })
    const omitted = matches > offsets.length ? ` and ${matches - offsets.length} more` : ''
    throw new Error(`Found ${matches} matches of the exact anchor at ${locations.join(', ')}${omitted}. Add context to select one or use all: true to replace every occurrence.`)
  }
  if (oldString === newString) return { text, replacements: 0 }
  const growth = matches * (Buffer.byteLength(newString, encoding) - Buffer.byteLength(oldString, encoding))
  if (batch) {
    const batchByteLimit = batchBudget?.maximumBytes ?? CODE_MODE_NATIVE_BATCH_BYTES
    const resultBytes = Buffer.byteLength(text, encoding) + growth
    if (resultBytes > batchByteLimit) {
      throw new Error(`A batch edit would exceed the ${batchByteLimit / (1024 * 1024)} MiB file limit. Use smaller replacements.`)
    }
    if (batchBudget && resultBytes - batchBudget.originalBytes > MAX_CODE_MODE_EDIT_GROWTH_BYTES) {
      throw new Error('This batch would grow the file by more than 2 MiB. Use smaller replacements.')
    }
  }
  if (growth > MAX_CODE_MODE_EDIT_GROWTH_BYTES) {
    throw new Error('This edit would grow the file by more than 2 MiB. Use smaller replacements.')
  }
  return { text: all ? text.replaceAll(oldString, () => newString) : text.replace(oldString, () => newString), replacements: matches }
}

function closestAnchor(text: string, anchor: string, includeSource: boolean): string {
  const firstLine = anchor.slice(0, 128).split('\n')[0]!.trim()
  if (firstLine.length < 2) return ''
  const pairs = new Set<string>()
  for (let index = 1; index < firstLine.length; index++) pairs.add(firstLine.slice(index - 1, index + 1))
  const scanLimit = 2 * 1024 * 1024
  let best: { score: number; line: number; source: string } | undefined
  let start = 0
  let line = 1
  while (start < text.length && start < scanLimit && line <= 100_000) {
    const newline = text.indexOf('\n', start)
    const end = newline < 0 ? text.length : newline
    const source = text.slice(start, Math.min(end, start + 128)).trim()
    if (source.length > 1) {
      const shared = new Set<string>()
      for (let index = 1; index < source.length; index++) {
        const pair = source.slice(index - 1, index + 1)
        if (pairs.has(pair)) shared.add(pair)
      }
      const score = (2 * shared.size) / (pairs.size + source.length - 1)
      if (score >= 0.55 && (!best || score > best.score)) best = { score, line, source }
    }
    start = end + 1
    line++
  }
  if (!best) return ''
  return ` Closest match appears on line ${best.line}${includeSource ? `: ${JSON.stringify(best.source)}` : '.'}`
}

const replacementCounts = new WeakMap<object, number>()

export function recordCodeModeEditReplacements(receipt: object, count: number): void {
  replacementCounts.set(receipt, count)
}

export function getCodeModeEditReplacements(receipt: object): number | undefined {
  return replacementCounts.get(receipt)
}
