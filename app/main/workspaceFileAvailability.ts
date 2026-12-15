import type { SessionDescriptor, WorkspaceFileAvailabilityResult } from '../shared/hostApi.js'
import { checkWorkspaceFile, type WorkspaceFileSessionLookup } from './openWorkspaceFile.js'

/** Fixed read-only host operation; no resolved path or file contents cross IPC. */
export async function workspaceFileAvailability(
  input: unknown,
  sessions: readonly SessionDescriptor[] | WorkspaceFileSessionLookup,
): Promise<boolean> {
  return await fileAvailability(input, sessions) === 'available'
}

async function fileAvailability(
  input: unknown,
  sessions: readonly SessionDescriptor[] | WorkspaceFileSessionLookup,
): Promise<WorkspaceFileAvailabilityResult> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return 'missing'
  if (Object.keys(input).some(key => key !== 'appSessionId' && key !== 'path')) return 'missing'
  const result = await checkWorkspaceFile(input, sessions)
  return result === 'busy' ? 'busy' : result ? 'available' : 'missing'
}

/** Both host availability methods share this budget; overload never means missing. */
export function createWorkspaceFileAvailabilityChecker(lookup: WorkspaceFileSessionLookup) {
  let active = 0
  return async (input: unknown): Promise<WorkspaceFileAvailabilityResult> => {
    if (active >= 8) return 'busy'
    active++
    try { return await fileAvailability(input, lookup) }
    finally { active-- }
  }
}
