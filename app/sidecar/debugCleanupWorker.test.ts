import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, rm, symlink, truncate, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEBUG_CLEANUP_MARKER, isDebugCleanupDue } from '../shared/debugCleanup.js'

test('desktop and worker agree on daily retention, including competing launches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cat-code-debug-'))
  const config = join(home, 'config')
  const directory = join(config, 'desktop')
  const logs = join(config, 'debug')
  const marker = join(directory, DEBUG_CLEANUP_MARKER)
  const lock = join(directory, 'debug-cleanup.lock')
  const oldLog = join(logs, 'expired.txt')
  const largeLog = join(logs, 'large.txt')
  const newLog = join(logs, 'new.txt')
  const latest = join(logs, 'latest')
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000)
  const run = async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'debugCleanupWorker.ts')], {
      cwd: home,
      env: { HOME: home, CLAUDE_CONFIG_DIR: config, CATCODE_DEBUG_CLEANUP_MARKER_DIR: directory },
      stdout: 'ignore',
      stderr: 'inherit',
    })
    expect(await proc.exited).toBe(0)
  }
  try {
    await mkdir(directory, { recursive: true })
    await mkdir(logs)
    await writeFile(join(config, 'settings.json'), '{"cleanupPeriodDays":5}')
    await writeFile(oldLog, 'expired')
    await utimes(oldLog, daysAgo(8), daysAgo(8))
    await writeFile(largeLog, '')
    await truncate(largeLog, 101 * 1024 * 1024)
    await utimes(largeLog, daysAgo(1), daysAgo(1))
    await writeFile(newLog, 'keep')
    await symlink(newLog, latest)

    expect(await isDebugCleanupDue(directory)).toBe(true)
    await writeFile(lock, '')
    await run()
    expect(existsSync(oldLog)).toBe(true)
    expect(existsSync(marker)).toBe(false)
    await unlink(lock)
    await run()
    expect(existsSync(oldLog)).toBe(false)
    expect(existsSync(largeLog)).toBe(false)
    expect(existsSync(newLog)).toBe(true)
    expect((await lstat(latest)).isSymbolicLink()).toBe(true)
    expect(existsSync(lock)).toBe(false)
    expect(await isDebugCleanupDue(directory)).toBe(false)

    await writeFile(oldLog, 'newly added')
    await utimes(oldLog, daysAgo(8), daysAgo(8))
    await run()
    expect(existsSync(oldLog)).toBe(true)
    await utimes(marker, daysAgo(2), daysAgo(2))
    expect(await isDebugCleanupDue(directory)).toBe(true)
    await run()
    expect(existsSync(oldLog)).toBe(false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 30_000)
