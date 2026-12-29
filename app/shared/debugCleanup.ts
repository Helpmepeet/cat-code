import { stat } from 'node:fs/promises'
import { join } from 'node:path'

const DAY_MS = 24 * 60 * 60 * 1000
export const DEBUG_CLEANUP_MARKER = 'debug-cleanup.last-run'

export async function isDebugCleanupDue(directory: string): Promise<boolean> {
  try {
    const previous = await stat(join(directory, DEBUG_CLEANUP_MARKER))
    return Date.now() - previous.mtimeMs >= DAY_MS
  } catch {
    return true
  }
}
