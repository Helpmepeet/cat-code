import { isAbsolute } from 'node:path'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { expandPath } from '../../utils/path.js'

// A Script may visit a subdirectory and edit a file that an earlier call
// named from the root. Keep the spelling from the receipt, deduplicate by
// location, and never resolve historical relative paths against a later cd.
export function codeModeChangeKey(path: string): string {
  if (typeof path !== 'string' || path.includes('\0') || isAbsolute(path)) return path
  return expandPath(path, getOriginalCwd())
}

/** Paths reported by successful built-in mutations, never inferred from guest input. */
export function codeModeChangedFilePaths(toolName: string, result: unknown): string[] {
  if (!result || typeof result !== 'object') return []
  if (('omitted' in result && result.omitted === true) &&
      ['Edit', 'Write', 'NotebookEdit', 'apply_patch'].includes(toolName) &&
      'changedFilePaths' in result && Array.isArray(result.changedFilePaths)) {
    return result.changedFilePaths.filter((path): path is string => typeof path === 'string')
  }
  if (toolName === 'Edit' && 'noChange' in result && result.noChange === true) return []
  switch (toolName) {
    case 'Edit':
    case 'Write':
      return 'filePath' in result && typeof result.filePath === 'string' ? [result.filePath] : []
    case 'NotebookEdit':
      return 'notebook_path' in result && typeof result.notebook_path === 'string' ? [result.notebook_path] : []
    case 'apply_patch':
      return 'files' in result && Array.isArray(result.files)
        ? result.files.flatMap(file => typeof file?.path === 'string' ? [file.path] : [])
        : []
    default:
      return []
  }
}
