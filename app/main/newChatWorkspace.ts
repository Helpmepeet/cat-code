import type { KnownWorkspace } from '../shared/projects.js'
import type { SessionBinding } from '../shared/sessionBinding.js'

type WorkspaceRow = { cwd: string; binding?: SessionBinding }

/** Resolve only the selected entry. A stale folder must not silently follow a new symlink. */
export function resolveNewChatWorkspace(target: KnownWorkspace, sources: {
  project: (id: string) => { cwd: string } | undefined
  session: (id: string) => WorkspaceRow | undefined
  history: (id: string) => (WorkspaceRow & { cwdExists: boolean; isInteractive?: boolean }) | undefined
  validate: (cwd: string) => { ok: true; realpath: string } | { ok: false }
}): string | undefined {
  let cwd: string | undefined
  if (target.kind === 'project') {
    cwd = sources.project(target.id)?.cwd
  } else if (target.kind === 'session') {
    const row = sources.session(target.id)
    if (row?.binding?.kind === 'project') cwd = row.cwd
  } else {
    const row = sources.history(target.id)
    // Pre-managed-chat transcripts have no binding, just as in the sidebar catalog.
    if (row?.cwdExists && row.binding?.kind !== 'managed' && row.isInteractive !== false) cwd = row.cwd
  }
  if (!cwd) return undefined
  const checked = sources.validate(cwd)
  return checked.ok && checked.realpath === cwd ? cwd : undefined
}
