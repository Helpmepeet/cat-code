/** One desktop-supervised debug-retention run; never started by each sidecar. */

import { open, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEBUG_CLEANUP_MARKER, isDebugCleanupDue } from '../shared/debugCleanup.js'

async function main(): Promise<void> {
  const directory = process.env.CATCODE_DEBUG_CLEANUP_MARKER_DIR
  if (!directory) return
  const marker = join(directory, DEBUG_CLEANUP_MARKER)
  const lock = join(directory, 'debug-cleanup.lock')
  if (!(await isDebugCleanupDue(directory))) return
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(lock, 'wx', 0o600)
  } catch {
    // Another desktop instance/worker owns the shared directory scan.
    return
  }
  try {
    const { cleanupOldDebugLogs } = await import('../../src/utils/fileRetention.js')
    await cleanupOldDebugLogs()
    await writeFile(marker, '', { mode: 0o600 })
  } finally {
    await handle.close().catch(() => {})
    await unlink(lock).catch(() => {})
  }
}

void main()
