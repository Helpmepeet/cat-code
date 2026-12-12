import { getCodeModeTextReadSource } from '../FileReadTool/FileReadTool.js'
import { CODE_MODE_GUEST_DATA_BYTES } from './constants.js'
import { RuntimeRequestError, type JsonValue } from './runtime/protocol.js'

export function fileTextInput(payload: Record<string, JsonValue>): { file_path: string } {
  if (typeof payload.path !== 'string') throw new RuntimeRequestError('file() requires a string path.')
  assertUnambiguousCodeModeFilePath(payload.path)
  return { file_path: payload.path }
}

export function editInput(payload: Record<string, JsonValue>): { file_path: string; old_string: string; new_string: string } {
  const { path, oldString, newString } = payload
  if (typeof path !== 'string' || typeof oldString !== 'string' || typeof newString !== 'string') {
    throw new RuntimeRequestError('edit() requires a string path, old text, and new text.')
  }
  assertUnambiguousCodeModeFilePath(path)
  return { file_path: path, old_string: oldString, new_string: newString }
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

export function readCodeModeFileText(requestedPath: string, output: unknown): string {
  if (!output || typeof output !== 'object' || !('type' in output)) {
    throw new RuntimeRequestError('Read did not deliver a text result.')
  }
  if (output.type === 'not_found') throw new RuntimeRequestError('Read could not find the requested file.')
  if (output.type === 'file_unchanged') throw new RuntimeRequestError('Read returned an unchanged-file receipt without text.')
  if (output.type !== 'text') throw new RuntimeRequestError('Read returned a non-text result.')
  if ('file' in output && output.file && typeof output.file === 'object' && 'functionResolution' in output.file) {
    throw new RuntimeRequestError('Read found a matching function in a different file.')
  }
  const source = getCodeModeTextReadSource(output)
  if (source?.path !== requestedPath) {
    throw new RuntimeRequestError('Read could not verify that the result came from the requested file.')
  }
  if (source.text === undefined) throw new RuntimeRequestError('Read returned only part of the requested file.')
  if (Buffer.byteLength(JSON.stringify(source.text)) > CODE_MODE_GUEST_DATA_BYTES) {
    throw new RuntimeRequestError('File text exceeds the 96 KiB Script delivery limit. Use Read with a smaller range.')
  }
  return source.text
}
