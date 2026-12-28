import { join } from 'path'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { type FsOperations, getFsImplementation } from './fsOperations.js'
import { getSettings_DEPRECATED } from './settings/settings.js'

const DEFAULT_CLEANUP_PERIOD_DAYS = 30
/** Hard cap in addition to age retention: debug failure loops must not fill disk. */
export const MAX_DEBUG_LOG_TOTAL_BYTES = 100 * 1024 * 1024

export function getCutoffDate(): Date {
  const settings = getSettings_DEPRECATED() || {}
  const cleanupPeriodDays =
    settings.cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS
  const cleanupPeriodMs = cleanupPeriodDays * 24 * 60 * 60 * 1000
  return new Date(Date.now() - cleanupPeriodMs)
}

export type CleanupResult = {
  messages: number
  errors: number
}

export async function unlinkIfOld(
  filePath: string,
  cutoffDate: Date,
  fsImpl: FsOperations,
): Promise<boolean> {
  const stats = await fsImpl.stat(filePath)
  if (stats.mtime < cutoffDate) {
    await fsImpl.unlink(filePath)
    return true
  }
  return false
}

/**
 * Cleans up old debug log files from ~/.claude/debug/
 * Preserves the 'latest' symlink which points to the current session's log.
 * Debug logs can grow very large (especially with the infinite logging loop bug)
 * and accumulate indefinitely without this cleanup.
 */
export async function cleanupOldDebugLogs(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  const fsImpl = getFsImplementation()
  const debugDir = join(getClaudeConfigHomeDir(), 'debug')

  let dirents
  try {
    dirents = await fsImpl.readdir(debugDir)
  } catch {
    return result
  }

  for (const dirent of dirents) {
    // Preserve the 'latest' symlink
    if (
      !dirent.isFile() ||
      !dirent.name.endsWith('.txt') ||
      dirent.name === 'latest'
    ) {
      continue
    }
    try {
      if (await unlinkIfOld(join(debugDir, dirent.name), cutoffDate, fsImpl)) {
        result.messages++
      }
    } catch {
      result.errors++
    }
  }

  // Age retention alone cannot contain a high-volume failure loop. Keep the
  // newest debug files under a fixed total-byte budget; `latest` remains a
  // symlink and is never a deletion candidate.
  const remaining: Array<{ path: string; size: number; mtimeMs: number }> = []
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith('.txt')) continue
    const path = join(debugDir, dirent.name)
    try {
      const stat = await fsImpl.stat(path)
      remaining.push({ path, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      // It may have been removed by the age pass or another process.
    }
  }
  let totalBytes = remaining.reduce((total, file) => total + file.size, 0)
  for (const file of remaining.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (totalBytes <= MAX_DEBUG_LOG_TOTAL_BYTES) break
    try {
      await fsImpl.unlink(file.path)
      totalBytes -= file.size
      result.messages++
    } catch {
      result.errors++
    }
  }

  // Intentionally do NOT remove debugDir even if empty — needed for future logs
  return result
}
