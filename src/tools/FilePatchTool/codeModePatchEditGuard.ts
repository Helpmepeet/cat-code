import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { getPatchFromContents } from '../../utils/diff.js'
import { fileIdentitiesEqual, type FileIdentity } from '../../utils/file.js'
import { detectLineEndingsForString, type LineEndingType } from '../../utils/fileRead.js'
import { expandPath } from '../../utils/path.js'
import { digestCodeModeEditText } from '../FileEditTool/codeModeEditGuard.js'
import { CHILD_INPUT_BYTES } from '../REPLTool/runtime/protocol.js'
import { applyPatchToBuffersPlanned } from './applier.js'
import { NO_NEWLINE_MARKER } from './constants.js'
import { normalizeFilePatchOperations } from './parser.js'
import type {
  ApplyPatchFileState,
  ApplyPatchSuccess,
  FilePatchHunk,
  FilePatchLine,
  FilePatchNewlineMarker,
  FilePatchOperation,
} from './types.js'

export type CodeModePatchEditGuard = {
  path: string
  receiptToken: symbol
  expectedDigest: string
  resultDigest: string
  operations: FilePatchOperation[]
  lineEndings: LineEndingType
  replacements: number
  snapshot: { identity: FileIdentity }
}

const patchEditGuards = new AsyncLocalStorage<{ toolUseId: string; guard: CodeModePatchEditGuard }>()

export function withCodeModePatchEditGuard<T>(toolUseId: string, guard: CodeModePatchEditGuard | undefined, run: () => T): T {
  return guard ? patchEditGuards.run({ toolUseId, guard }, run) : run()
}

export function getCodeModePatchEditGuard(toolUseId: string | undefined): CodeModePatchEditGuard | undefined {
  const current = patchEditGuards.getStore()
  return current && current.toolUseId === toolUseId ? current.guard : undefined
}

function exactPatchHunks(path: string, before: string, after: string): FilePatchHunk[] {
  if (before === after) {
    const first = before.split('\n', 1)[0]!
    return [{ lines: before ? [{ kind: 'context', text: first }] : [], isEndOfFile: !before }]
  }
  const oldLineCount = before ? before.split('\n').length - Number(before.endsWith('\n')) : 0
  return getPatchFromContents({ filePath: path, oldContent: before, newContent: after }).map(hunk => {
    const lines: FilePatchLine[] = []
    const markers: FilePatchNewlineMarker[] = []
    for (const line of hunk.lines) {
      if (line === NO_NEWLINE_MARKER) {
        const previous = lines.at(-1)
        if (!previous) throw new Error('Patch could not verify the final newline for edit().')
        markers.push({
          afterHunkLine: lines.length - 1,
          appliesTo: previous.kind === 'add' ? 'new' : previous.kind === 'delete' ? 'old' : 'both',
          sourceSpan: { startLine: 1, endLine: 1 },
        })
      } else {
        lines.push({ kind: line[0] === '+' ? 'add' : line[0] === '-' ? 'delete' : 'context', text: line.slice(1) })
      }
    }
    const oldEnd = hunk.oldLines ? hunk.oldStart + hunk.oldLines - 1 : hunk.oldStart
    return { lines, isEndOfFile: oldEnd === oldLineCount, newline: { kind: 'canonical', markers } }
  })
}

function encodePatchText(text: string, endings: LineEndingType): string {
  return endings === 'CRLF' ? text.replaceAll('\n', '\r\n') : text
}

export function planCodeModePatchEdit(
  path: string,
  before: string,
  after: string,
  replacements: number,
  snapshot: CodeModePatchEditGuard['snapshot'],
): { input: { ops: FilePatchOperation[] }; guard: CodeModePatchEditGuard } {
  const lineEndings = detectLineEndingsForString(before.slice(0, 4096))
  const normalizedBefore = before.replaceAll('\r\n', '\n')
  const normalizedAfter = after.replaceAll('\r\n', '\n')
  if (normalizedBefore.includes('\r') || normalizedAfter.includes('\r') ||
      encodePatchText(normalizedBefore, lineEndings) !== before || encodePatchText(normalizedAfter, lineEndings) !== after) {
    throw new Error('This edit cannot be represented exactly with apply_patch without changing line endings.')
  }
  if (after.includes('\0')) throw new Error('This edit cannot be represented as text with apply_patch.')
  path = expandPath(path)
  const hunks = exactPatchHunks(path, normalizedBefore, normalizedAfter)
  if (!hunks.length) throw new Error('The exact edit could not be represented as a bounded apply_patch update.')
  const ops: FilePatchOperation[] = [{ type: 'update', path, hunks }]
  const input = { ops }
  if (Buffer.byteLength(JSON.stringify(input)) > CHILD_INPUT_BYTES) {
    throw new Error('The exact edit would exceed the 2 MiB apply_patch child input limit.')
  }
  const operations = structuredClone(normalizeFilePatchOperations(ops))
  const source: ApplyPatchFileState = {
    path, exists: true, identity: snapshot.identity, buffer: {
      content: normalizedBefore, encoding: 'utf8', lineEndings,
      noNewlineAtEndOfFile: normalizedBefore.length > 0 && !normalizedBefore.endsWith('\n'),
    },
  }
  const guard: CodeModePatchEditGuard = {
    path, receiptToken: Symbol('exact patch edit'), expectedDigest: digestCodeModeEditText(before), resultDigest: digestCodeModeEditText(after),
    operations, lineEndings, replacements, snapshot,
  }
  const proposed = applyPatchToBuffersPlanned(operations, new Map([[path, source]]), { includeSourceText: false })
  verifyCodeModePatchEditResult(guard, proposed.files)
  return { input, guard }
}

export function verifyCodeModePatchEditInput(guard: CodeModePatchEditGuard, operations: FilePatchOperation[]): void {
  if (!isDeepStrictEqual(operations, guard.operations)) throw new Error('apply_patch input changed after exact edit preflight.')
}

export function verifyCodeModePatchEditSnapshot(
  guard: CodeModePatchEditGuard,
  rawContent: string | undefined,
  identity: FileIdentity | undefined,
  encoding: BufferEncoding,
  lineEndings: LineEndingType,
): void {
  if (identity === undefined || rawContent === undefined || encoding !== 'utf8' || lineEndings !== guard.lineEndings ||
      !fileIdentitiesEqual(guard.snapshot.identity, identity) || digestCodeModeEditText(rawContent) !== guard.expectedDigest) {
    throw new Error('The file changed after exact edit preflight or cannot be represented as exact UTF-8 text.')
  }
}

/** Check the would-be publication before file history or filesystem mutation. */
export function verifyCodeModePatchEditResult(guard: CodeModePatchEditGuard, files: ApplyPatchSuccess[]): void {
  const file = files.length === 1 ? files[0] : undefined
  if (!file || file.type !== 'update' || file.path !== guard.path || file.after === null ||
      file.after.includes('\r') || digestCodeModeEditText(encodePatchText(file.after, guard.lineEndings)) !== guard.resultDigest) {
    throw new Error('apply_patch could not produce the exact requested edit without changing other bytes.')
  }
}

const verifiedEditReceipts = new WeakMap<object, symbol>()

export function recordCodeModePatchEditReceipt(receipt: object, guard: CodeModePatchEditGuard): void {
  verifiedEditReceipts.set(receipt, guard.receiptToken)
}

export function isVerifiedCodeModePatchEditReceipt(receipt: object, guard: CodeModePatchEditGuard): boolean {
  return verifiedEditReceipts.get(receipt) === guard.receiptToken
}
