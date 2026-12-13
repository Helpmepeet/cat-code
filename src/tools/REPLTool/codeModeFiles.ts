import { isDeepStrictEqual } from 'node:util'
import type { FileIdentity } from '../../utils/file.js'
import { CODE_MODE_NATIVE_BATCH_BYTES, CODE_MODE_PATCH_BATCH_BYTES, codeModeBatchReadLimitMessage, getCodeModeTextReadSource, type FileReadOperation } from '../../utils/fileStateCache.js'
import { expandPath } from '../../utils/path.js'
import { FILE_EDIT_TOOL_NAME } from '../FileEditTool/constants.js'
import {
  applyExactCodeModeEdit,
  digestCodeModeEditText,
  getCodeModeEditReplacements,
  type CodeModeEditGuard,
} from '../FileEditTool/codeModeEditGuard.js'
import {
  isVerifiedCodeModePatchEditReceipt,
  planCodeModePatchEdit,
  type CodeModePatchEditGuard,
} from '../FilePatchTool/codeModePatchEditGuard.js'
import { FILE_PATCH_TOOL_NAME } from '../FilePatchTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../FileReadTool/prompt.js'
import { getCodeModeWriteBytes } from '../FileWriteTool/FileWriteTool.js'
import { FILE_WRITE_TOOL_NAME } from '../FileWriteTool/prompt.js'
import { boundRuntimeError, CHILD_INPUT_BYTES, HELPER_TEXT_BYTES, RuntimeRequestError, type JsonValue } from './runtime/protocol.js'

export { withCodeModePatchEditGuard } from '../FilePatchTool/codeModePatchEditGuard.js'
export { withCodeModeEditGuard } from '../FileEditTool/codeModeEditGuard.js'
export { withCodeModeFileRead } from '../../utils/fileStateCache.js'

export class CodeModeEditReceiptWithheldError extends RuntimeRequestError {}

// Bound total batch preflight work independently of guest text delivery.
const MAX_CODE_MODE_BATCH_SCAN_BYTES = 255 * CODE_MODE_PATCH_BATCH_BYTES

export type FileHelper =
  | { kind: 'file'; operation: FileReadOperation }
  | { kind: 'edit'; guard?: CodeModeEditGuard }
  | { kind: 'write' }
  | { kind: 'patchEdit'; guard: CodeModePatchEditGuard }

type EditInput = { file_path: string; old_string: string; new_string: string; replace_all?: boolean }
type SubmitFileTool = (name: string, input: unknown, helper: FileHelper) => Promise<JsonValue>

function helperPath(path: JsonValue | undefined, helper: string): string {
  if (typeof path !== 'string') throw new RuntimeRequestError(`${helper}() requires a string path.`)
  assertUnambiguousCodeModeFilePath(path)
  return path
}

export function fileReadOperation(payload: Record<string, JsonValue>): FileReadOperation {
  const { op = 'text', offset, limit } = payload
  if (op === 'text' || op === 'exists') return { op }
  if (op !== 'slice') throw new RuntimeRequestError('Unknown file() operation.')
  if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1)) {
    throw new RuntimeRequestError('file().slice() requires a positive integer offset.')
  }
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0)) {
    throw new RuntimeRequestError('file().slice() requires a nonnegative integer limit.')
  }
  return { op, ...(typeof offset === 'number' ? { offset } : {}), ...(typeof limit === 'number' ? { limit } : {}) }
}

export function fileTextInput(payload: Record<string, JsonValue>, operation = fileReadOperation(payload)) {
  return {
    file_path: helperPath(payload.path, 'file'),
    ...(operation.op === 'slice' ? { offset: operation.offset ?? 1 } : {}),
    ...(operation.limit === undefined ? {} : { limit: Math.max(1, operation.limit) }),
  }
}

export function writeInput(payload: Record<string, JsonValue>) {
  const file_path = helperPath(payload.path, 'write')
  if (typeof payload.content !== 'string' || !payload.content.isWellFormed()) {
    throw new RuntimeRequestError('write() requires well-formed Unicode text.')
  }
  return { file_path, content: payload.content }
}

function parseCodeModeEdit(payload: Record<string, JsonValue>) {
  const path = helperPath(payload.path, 'edit')
  const options = payload.options
  if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
    throw new RuntimeRequestError('edit() options must be an object.')
  }
  const { all, soft } = (options ?? payload) as Record<string, JsonValue>
  if ((all !== undefined && typeof all !== 'boolean') || (soft !== undefined && typeof soft !== 'boolean')) {
    throw new RuntimeRequestError('edit() all and soft options must be booleans.')
  }
  const batch = payload.edits !== undefined
  const pairs = batch ? payload.edits : [[payload.oldString, payload.newString]]
  if (!Array.isArray(pairs) || pairs.length > 255) throw new RuntimeRequestError('edit() requires a batch of up to 255 replacement pairs.')
  const edits = pairs.map(pair => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
      throw new RuntimeRequestError('edit() requires string old and replacement text.')
    }
    if (!pair[0].isWellFormed() || !pair[1].isWellFormed()) {
      throw new RuntimeRequestError('edit() requires well-formed Unicode text.')
    }
    const input: EditInput = { file_path: path, old_string: pair[0], new_string: pair[1] }
    if (all) input.replace_all = true
    return input
  })
  return { path, batch, edits, soft }
}

export function editInput(payload: Record<string, JsonValue>): EditInput {
  const edit = parseCodeModeEdit(payload)
  if (edit.batch) throw new RuntimeRequestError('Expected one edit.')
  return edit.edits[0]!
}

export function checkCodeModeFileFinalInput(
  helper: FileHelper | undefined,
  original: unknown,
  finalInput: Record<string, unknown>,
): void {
  if (!helper || !original || typeof original !== 'object') return
  const input = original as Record<string, unknown>
  if (helper.kind === 'file' && (
    (finalInput.offset ?? 1) !== (input.offset ?? 1) || finalInput.limit !== input.limit || finalInput.pages !== undefined
  )) throw new RuntimeRequestError('Read input changed to a different range before execution.')
  if (helper.kind === 'patchEdit' && !isDeepStrictEqual(finalInput, input)) {
    throw new RuntimeRequestError('apply_patch input changed after exact edit preflight.')
  }
  if (helper.kind === 'edit' && helper.guard && (
    typeof finalInput.file_path !== 'string' || expandPath(finalInput.file_path) !== expandPath(String(input.file_path)) ||
    finalInput.old_string !== input.old_string || finalInput.new_string !== input.new_string ||
    (finalInput.replace_all ?? false) !== (input.replace_all ?? false)
  )) throw new RuntimeRequestError('Edit input changed after batch preflight.')
}

export function assertUnambiguousCodeModeFilePath(path: string, directory = false): void {
  if (!path || path.includes('\0')) {
    throw new RuntimeRequestError('Provide a nonempty file path without NUL bytes.')
  }
  if (path.trim() !== path) {
    throw new RuntimeRequestError('Script cannot address paths with leading or trailing whitespace. Use a ./ prefix or an absolute path for names that start with whitespace.')
  }
  if (!path.isWellFormed()) throw new RuntimeRequestError('Provide a well-formed Unicode file path.')
  if (path.normalize('NFC') !== path) {
    throw new RuntimeRequestError('Script cannot address paths changed by Unicode normalization.')
  }
  const components = path.split(process.platform === 'win32' ? /[\\/]/ : '/')
  const last = components.at(-1)
  if (!directory && (!last || last === '.' || last === '..')) {
    throw new RuntimeRequestError('Provide a path that ends with a filename.')
  }
  // Collapsing a parent segment after a directory lookup can change which
  // file is named when the preceding component is a symlink.
  let directorySeen = false
  for (const component of directory ? components : components.slice(0, -1)) {
    if (component === '..') {
      if (directorySeen) throw new RuntimeRequestError('Resolve parent directory segments within the path before using this Script tool.')
    } else if (component && component !== '.') {
      directorySeen = true
    }
  }
}

export function readCodeModeFileText(requestedPath: string, output: unknown, operation: FileReadOperation = { op: 'text' }): JsonValue {
  if (!output || typeof output !== 'object' || !('type' in output)) {
    throw new RuntimeRequestError('Read did not deliver a text result.')
  }
  if (output.type === 'not_found' || output.type === 'file_exists') {
    if (operation.op === 'exists' && 'requestedPath' in output && output.requestedPath === requestedPath) {
      return output.type === 'file_exists'
    }
    if (output.type === 'not_found') throw new RuntimeRequestError('Read could not find the requested file.')
  }
  if (output.type === 'file_unchanged') throw new RuntimeRequestError('Read returned an unchanged-file receipt without text.')
  if (output.type !== 'text') throw new RuntimeRequestError('Read returned a non-text result.')
  if ('file' in output && output.file && typeof output.file === 'object' && 'functionResolution' in output.file) {
    throw new RuntimeRequestError('Read found a matching function in a different file.')
  }
  const source = getCodeModeTextReadSource(output)
  if (source?.path !== requestedPath) {
    throw new RuntimeRequestError('Read could not verify that the result came from the requested file.')
  }
  if (source.text === undefined) {
    if (operation.op === 'batch') {
      throw new RuntimeRequestError(codeModeBatchReadLimitMessage(operation))
    }
    throw new RuntimeRequestError('Read returned only part of the requested file. Use file().slice() with a smaller range.')
  }
  if (operation.op === 'batch') {
    if (!source.identity) throw new RuntimeRequestError('Read could not verify the file identity for a batch edit.')
    return { text: source.text, identity: source.identity, path: source.path }
  }
  if (Buffer.byteLength(JSON.stringify(source.text)) > HELPER_TEXT_BYTES) {
    throw new RuntimeRequestError('File text exceeds the 8 MiB Script delivery limit. Use file().slice() with a smaller range.')
  }
  return source.text
}

export function codeModeEditOutcome(receipt: unknown, projected: JsonValue): JsonValue {
  const replacements = receipt && typeof receipt === 'object' ? getCodeModeEditReplacements(receipt) : undefined
  if (replacements === undefined) throw new RuntimeRequestError('Edit did not deliver a verified replacement count.')
  return { ...(projected as Record<string, JsonValue>), ok: true, replacements }
}

export function codeModePatchEditOutcome(receipt: unknown, projected: JsonValue, guard: CodeModePatchEditGuard): JsonValue {
  if (!receipt || typeof receipt !== 'object' || !isVerifiedCodeModePatchEditReceipt(receipt, guard)) {
    throw new RuntimeRequestError('apply_patch did not deliver a verified exact-edit receipt.')
  }
  return { ...(projected as Record<string, JsonValue>), ok: true, replacements: guard.replacements }
}

export function codeModeWriteOutcome(receipt: unknown): number {
  const bytes = receipt && typeof receipt === 'object' ? getCodeModeWriteBytes(receipt) : undefined
  if (bytes === undefined) throw new RuntimeRequestError('Write did not deliver a verified byte count.')
  return bytes
}

export async function runCodeModeFileHelper(
  kind: 'file' | 'edit' | 'write',
  payload: Record<string, JsonValue>,
  submit: SubmitFileTool,
  hasRead: boolean,
  editBackend: 'edit' | 'patch' = 'edit',
): Promise<JsonValue> {
  if (kind === 'file') {
    const operation = fileReadOperation(payload)
    return submit(FILE_READ_TOOL_NAME, fileTextInput(payload, operation), { kind, operation })
  }
  if (kind === 'write') return submit(FILE_WRITE_TOOL_NAME, writeInput(payload), { kind })
  const { path, edits, batch, soft } = parseCodeModeEdit(payload)
  let replacements = 0
  let result: JsonValue = { ok: true, replacements }
  try {
    if (!batch && editBackend === 'edit') return await submit(FILE_EDIT_TOOL_NAME, edits[0]!, { kind })
    if (edits.length === 0) return result
    if (!hasRead) throw new RuntimeRequestError('This edit() requires a granted Read tool.')
    const read = await submit(FILE_READ_TOOL_NAME, { file_path: path }, {
      kind: 'file', operation: { op: 'batch', batchBackend: editBackend },
    })
    if (!read || typeof read !== 'object' || Array.isArray(read) || typeof read.text !== 'string' ||
        typeof read.path !== 'string' || !read.identity) {
      throw new RuntimeRequestError('Read did not deliver a verified batch edit snapshot.')
    }

    let text = read.text
    const originalBytes = Buffer.byteLength(text)
    const verifiedPath = read.path
    let inspectedBytes = 0
    const batchByteLimit = editBackend === 'edit' ? CODE_MODE_NATIVE_BATCH_BYTES : CODE_MODE_PATCH_BATCH_BYTES
    const snapshot = { identity: read.identity as FileIdentity }
    const prepare = (input: typeof edits[number], index: number) => {
      try {
        if (editBackend === 'edit' && Buffer.byteLength(JSON.stringify(input)) > CHILD_INPUT_BYTES) {
          throw new RuntimeRequestError('The serialized Edit input exceeds the 2 MiB child input limit.')
        }
        const before = text
        inspectedBytes += Buffer.byteLength(before)
        if (inspectedBytes > MAX_CODE_MODE_BATCH_SCAN_BYTES) {
          throw new RuntimeRequestError('Batch Edit preflight exceeded its scan limit. Use fewer replacement pairs.')
        }
        const edit = applyExactCodeModeEdit(
          before, input.old_string, input.new_string, input.replace_all ?? false, true, 'utf8',
          { maximumBytes: batchByteLimit, originalBytes },
        )
        text = edit.text
        if (editBackend === 'patch') {
          const patch = planCodeModePatchEdit(verifiedPath, before, text, edit.replacements, snapshot)
          return { name: FILE_PATCH_TOOL_NAME, input: patch.input, helper: { kind: 'patchEdit', guard: patch.guard } as const }
        }
        const guard = { expectedDigest: digestCodeModeEditText(before), replacements: edit.replacements, snapshot, input }
        return { name: FILE_EDIT_TOOL_NAME, input, helper: { kind, guard } as const }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new RuntimeRequestError(batch ? `Batch edit ${index + 1}: ${message}` : message)
      }
    }
    // Preflight every anchor before the first write. Generated patches can each
    // contain nearly the full file. Replay large batches from the same verified
    // snapshot instead of holding hundreds of expanded operations in memory.
    const plan = []
    let retainedPatchBytes = 0
    let replayFrom: string | undefined
    for (const [index, input] of edits.entries()) {
      const before = text
      const step = prepare(input, index)
      if (replayFrom !== undefined) continue
      if (step.helper.kind === 'patchEdit') retainedPatchBytes += Buffer.byteLength(JSON.stringify(step.input))
      if (retainedPatchBytes > CHILD_INPUT_BYTES) replayFrom = before
      else plan.push(step)
    }
    if (replayFrom !== undefined) {
      text = replayFrom
      inspectedBytes = 0
    }
    for (const [index, entry] of edits.entries()) {
      const { name, input, helper } = plan[index] ?? prepare(entry, index)
      result = await submit(name, input, helper)
      replacements += helper.guard.replacements
    }
    return { ...(result as Record<string, JsonValue>), replacements }
  } catch (error) {
    if (error instanceof CodeModeEditReceiptWithheldError) {
      const message = `${error.message} Confirmed replacements: ${replacements}. The edit whose output was withheld may already have changed the file. Check the file before retrying.`
      if (soft) return { ok: false, replacements, error: message }
      throw new RuntimeRequestError(message)
    }
    const message = boundRuntimeError(error instanceof Error ? error.message : String(error))
    if (soft) return { ok: false, replacements, error: message }
    if (batch && replacements > 0) throw new RuntimeRequestError(`${message} Batch edit already completed ${replacements} replacements.`)
    throw error
  }
}
