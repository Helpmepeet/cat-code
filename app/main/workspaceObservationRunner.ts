import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { verifyBorrowedWorktreeIdentity } from '../../src/utils/borrowedWorktreeIdentity.js'
import { runNdjsonWorker } from './ndjsonWorker.js'
import { MAX_WORKSPACE_OBSERVATION_BYTES, parseSavedWorkspaceMetadata, parseWorkspaceObservationRequest, type SavedWorkspaceMetadata } from '../shared/workspaceObservation.js'
import { scanForSecrets } from '../shared/secretGuard.js'
import type { WorkspaceObservation } from '../shared/protocol.js'

export async function runWorkspaceObservationWorker(options: {
  command: string; args: string[]; cwd: string; engineSessionId: string; env?: NodeJS.ProcessEnv
}): Promise<SavedWorkspaceMetadata> {
  const request = parseWorkspaceObservationRequest({ engineSessionId: options.engineSessionId })
  if (!request) throw new Error('Invalid conversation identity')
  let metadata: SavedWorkspaceMetadata | null = null
  let invalid = false
  const terminal = await runNdjsonWorker({ ...options, input: `${JSON.stringify(request)}\n`,
    timeoutMs: 15_000, escalateKillAfterMs: 1_000, maxRecordBytes: MAX_WORKSPACE_OBSERVATION_BYTES,
    onOversizeRecord: () => { invalid = true },
    onRecord: line => {
      try {
        const value = JSON.parse(line.toString('utf8'))
        const parsed = parseSavedWorkspaceMetadata(value)
        if (metadata || !parsed || !scanForSecrets(value).ok) invalid = true
        else metadata = parsed
      } catch { invalid = true }
      return invalid ? 'stop' : 'continue'
    },
  })
  if (!metadata || invalid || terminal.code !== 0 || terminal.signal !== null || terminal.timedOut || terminal.aborted || terminal.stdinError || terminal.trailingBytes !== 0) {
    throw new Error('Could not read the conversation workspace')
  }
  return metadata
}

const execFileAsync = promisify(execFile)

async function readWorktreeRegistration(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
    cwd, env, timeout: 5_000, maxBuffer: 1024 * 1024, encoding: 'utf8',
  })
  return stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout
}

async function resolveSavedWorkspace(openingCwd: string, metadata: SavedWorkspaceMetadata): Promise<WorkspaceObservation> {
  let cwd = await realpath(openingCwd)
  if (metadata.borrowed) {
    // A borrowed checkout must still be the very same registered checkout, not
    // just a Git repository at the same path. Never fall back for this binding.
    await verifyBorrowedWorktreeIdentity(metadata.borrowed, readWorktreeRegistration)
    cwd = metadata.borrowed.checkout
  } else if (metadata.worktreePath) {
    // Engine-created worktrees keep the existing missing-directory fallback.
    try {
      if ((await stat(metadata.worktreePath)).isDirectory()) cwd = await realpath(metadata.worktreePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const { lastWorkingBranch } = metadata
  return { cwd, ...(lastWorkingBranch !== undefined ? { lastWorkingBranch } : {}) }
}

/** Cache transcript facts, never the checkout resolution or its current branch. */
export function createSavedWorkspaceObservationReader(
  read: (cwd: string, engineSessionId: string) => Promise<SavedWorkspaceMetadata>,
) {
  const cache = new Map<string, { stamp: string; value: SavedWorkspaceMetadata }>()
  let pending: { transcriptPath: string; stamp: string; promise: Promise<SavedWorkspaceMetadata> } | null = null

  async function readMetadata(cwd: string, engineSessionId: string, transcriptPath: string): Promise<SavedWorkspaceMetadata> {
    const file = await stat(transcriptPath, { bigint: true })
    const stamp = [cwd, engineSessionId, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('\0')
    const previous = cache.get(transcriptPath)
    if (previous?.stamp === stamp) return previous.value
    if (pending) {
      if (pending.transcriptPath === transcriptPath && pending.stamp === stamp) return pending.promise
      throw new Error('Another conversation workspace is being read')
    }
    const promise = read(cwd, engineSessionId)
    pending = { transcriptPath, stamp, promise }
    try {
      const value = await promise
      if (cache.size >= 32 && !cache.has(transcriptPath)) cache.delete(cache.keys().next().value!)
      cache.set(transcriptPath, { stamp, value })
      return value
    } finally {
      pending = null
    }
  }

  return async (cwd: string, engineSessionId: string, transcriptPath: string): Promise<WorkspaceObservation> =>
    resolveSavedWorkspace(cwd, await readMetadata(cwd, engineSessionId, transcriptPath))
}
