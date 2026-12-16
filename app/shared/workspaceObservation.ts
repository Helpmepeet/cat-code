import { isAbsolute } from 'node:path'
import type { BorrowedWorktreeIdentity } from '../../src/utils/borrowedWorktreeIdentity.js'

export const MAX_WORKSPACE_OBSERVATION_BYTES = 32 * 1024

/** Transcript facts only. Main resolves the current checkout at read time. */
export type SavedWorkspaceMetadata = {
  lastWorkingBranch?: string | null
  worktreePath?: string
  borrowed?: BorrowedWorktreeIdentity
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function absolutePath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && value.length <= 4096 && !value.includes('\0')
}

function directoryId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^\d+:\d+:-?\d+$/.test(value)
}

function parseBorrowed(value: unknown): BorrowedWorktreeIdentity | null {
  if (!record(value) || Object.keys(value).length !== 7) return null
  const { primary, checkout, commonDir, gitDir, checkoutId, commonId, gitDirId } = value
  if (!absolutePath(primary) || !absolutePath(checkout) || !absolutePath(commonDir) || !absolutePath(gitDir) ||
    !directoryId(checkoutId) || !directoryId(commonId) || !directoryId(gitDirId)) return null
  return { primary, checkout, commonDir, gitDir, checkoutId, commonId, gitDirId }
}

export function parseWorkspaceObservationRequest(value: unknown): { engineSessionId: string } | null {
  if (!record(value) || Object.keys(value).some(key => key !== 'engineSessionId')) return null
  return typeof value.engineSessionId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.engineSessionId)
    ? { engineSessionId: value.engineSessionId } : null
}

export function parseSavedWorkspaceMetadata(value: unknown): SavedWorkspaceMetadata | null {
  if (!record(value) || Object.keys(value).some(key => key !== 'lastWorkingBranch' && key !== 'worktreePath' && key !== 'borrowed')) return null
  const { lastWorkingBranch, worktreePath } = value
  if (lastWorkingBranch !== undefined && lastWorkingBranch !== null &&
    (typeof lastWorkingBranch !== 'string' || lastWorkingBranch.length === 0 || lastWorkingBranch.length > 4096)) return null
  if (worktreePath !== undefined && !absolutePath(worktreePath)) return null
  const borrowed = value.borrowed === undefined ? undefined : parseBorrowed(value.borrowed)
  if (borrowed === null || (borrowed && worktreePath !== borrowed.checkout)) return null
  return {
    ...(lastWorkingBranch !== undefined ? { lastWorkingBranch } : {}),
    ...(worktreePath !== undefined ? { worktreePath } : {}),
    ...(borrowed ? { borrowed } : {}),
  }
}
