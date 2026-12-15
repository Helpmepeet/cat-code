import { isAbsolute, resolve } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { readSessionRelocation } from '../../src/utils/sessionRelocationState.js'
import { localFileUrlPath } from '../shared/localFileUrl.js'

import type { SessionDescriptor } from '../shared/hostApi.js'
import type { OpenWorkspaceFileTarget } from '../shared/protocol.js'

export type { OpenWorkspaceFileTarget }

const MAX_OPEN_FILE_PATH_CHARS = 4_096
const MAX_SOURCE_COORDINATE = 2_147_483_647
const ALLOWED_TARGETS = new Set<string>(['default', 'vscode', 'zed', 'cursor', 'finder', 'chrome', 'safari'])

export interface SourceLocation {
  line: number
  column?: number
}

export interface ResolvedWorkspaceFile {
  path: string
  session: WorkspaceFileSession
  target?: OpenWorkspaceFileTarget
  location?: SourceLocation
}

type WorkspaceFileSession = Pick<SessionDescriptor, 'appSessionId' | 'cwd' | 'engineSessionId' | 'moving'>
export type WorkspaceFileSessionLookup = (id: string) => WorkspaceFileSession | undefined

export function sameWorkspaceFileSession(expected: WorkspaceFileSession, current?: WorkspaceFileSession): boolean {
  return !!current && !current.moving && current.appSessionId === expected.appSessionId &&
    current.cwd === expected.cwd && current.engineSessionId === expected.engineSessionId
}

/** Resolve one file and distinguish a changing workspace from a missing target. */
export async function checkWorkspaceFile(
  input: unknown,
  sessions: readonly SessionDescriptor[] | WorkspaceFileSessionLookup,
): Promise<ResolvedWorkspaceFile | 'busy' | null> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  if (Object.keys(record).some(key => key !== 'appSessionId' && key !== 'path' && key !== 'target')) {
    return null
  }
  const appSessionId = record.appSessionId
  const inputPath = record.path
  const target = record.target
  if (
    typeof appSessionId !== 'string' ||
    typeof inputPath !== 'string' ||
    inputPath.length === 0 ||
    inputPath.length > MAX_OPEN_FILE_PATH_CHARS ||
    inputPath.includes('\0') ||
    (target !== undefined && (typeof target !== 'string' || !ALLOWED_TARGETS.has(target)))
  ) {
    return null
  }
  let rawPath: string = inputPath
  if (/^file:/i.test(rawPath)) {
    const path = localFileUrlPath(rawPath)
    if (path === null) return null
    rawPath = path
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawPath)) {
    return null
  }

  if (rawPath.startsWith('~/')) rawPath = resolve(homedir(), rawPath.slice(2))

  const validTarget = target as OpenWorkspaceFileTarget | undefined
  const hasCurrentLookup = typeof sessions === 'function'
  const session = hasCurrentLookup ? sessions(appSessionId) : sessions.find(item => item.appSessionId === appSessionId)
  if (!session || session.appSessionId !== appSessionId) return null
  if (session.moving) return 'busy'

  const resolved = await resolveFileInSession(rawPath, validTarget, session)
  if (hasCurrentLookup) {
    const current = sessions(appSessionId)
    if (!current) return null
    if (!sameWorkspaceFileSession(session, current)) return 'busy'
  }
  return resolved
}

async function resolveFileInSession(
  rawPath: string,
  validTarget: OpenWorkspaceFileTarget | undefined,
  session: WorkspaceFileSession,
): Promise<ResolvedWorkspaceFile | null> {
  try {
    // Without a message-origin identity, a historical relative link can name
    // an unrelated destination file. Relocated chats must use absolute links
    // until the opening boundary can validate the link's original workspace.
    if (!isAbsolute(rawPath) && session.engineSessionId && readSessionRelocation(session.engineSessionId)) {
      return null
    }
    const workspace = await realpath(session.cwd)
    // A trailing :line[:column] is ambiguous on POSIX. Prefer a real literal
    // file first; only fall back to source-location parsing when that literal
    // cannot pass the same canonical regular-file checks.
    const candidates: Array<{ path: string; location?: SourceLocation }> = [{ path: rawPath }]
    const suffix = /:(\d+)(?::(\d+))?$/.exec(rawPath)
    if (suffix && suffix.index > 0) {
      const line = Number(suffix[1])
      const column = suffix[2] === undefined ? undefined : Number(suffix[2])
      if (
        Number.isSafeInteger(line) && line > 0 && line <= MAX_SOURCE_COORDINATE &&
        (column === undefined ||
          (Number.isSafeInteger(column) && column > 0 && column <= MAX_SOURCE_COORDINATE))
      ) {
        candidates.push({
          path: rawPath.slice(0, suffix.index),
          location: { line, ...(column === undefined ? {} : { column }) },
        })
      }
    }
    for (const candidate of candidates) {
      try {
        const requested = await realpath(resolve(workspace, candidate.path))
        if (!(await stat(requested)).isFile()) {
          continue
        }
        return {
          path: requested,
          session,
          ...(validTarget === undefined ? {} : { target: validTarget }),
          ...(candidate.location === undefined ? {} : { location: candidate.location }),
        }
      } catch {
        // A non-existent literal may still be a valid source-location target.
      }
    }
    return null
  } catch {
    return null
  }
}

export async function resolveWorkspaceFile(
  input: unknown,
  sessions: readonly SessionDescriptor[] | WorkspaceFileSessionLookup,
): Promise<ResolvedWorkspaceFile | null> {
  const resolved = await checkWorkspaceFile(input, sessions)
  return resolved === 'busy' ? null : resolved
}

export async function openWorkspaceFile(
  input: unknown,
  sessions: readonly SessionDescriptor[] | WorkspaceFileSessionLookup,
  openPath: (path: string, target?: OpenWorkspaceFileTarget, location?: SourceLocation) => Promise<boolean | string>,
): Promise<boolean> {
  const resolved = await resolveWorkspaceFile(input, sessions)
  if (!resolved) return false
  try {
    const result = await openPath(resolved.path, resolved.target, resolved.location)
    return typeof result === 'boolean' ? result : result === ''
  } catch {
    return false
  }
}
