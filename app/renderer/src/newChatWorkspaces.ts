import type { DesktopProject, KnownWorkspace } from '../../shared/projects.js'
import type { WorkspaceGroup } from './sessionsCatalogState.js'

export type NewChatWorkspace = {
  name: string
  cwd: string
  modifiedAtMs: number
  target: KnownWorkspace
}

/** Reuse the sidebar's grouping and disambiguation, including projects with no sessions yet. */
export function newChatWorkspaces(
  groups: readonly WorkspaceGroup[],
  projects: readonly DesktopProject[],
): NewChatWorkspace[] {
  const created = new Map(projects.map(project => [project.id, project.createdAt]))
  const choices: NewChatWorkspace[] = []
  for (const { cwd, name, projectId, rows } of groups) {
    if (!cwd) continue
    let target: KnownWorkspace | undefined = projectId ? { kind: 'project', id: projectId } : undefined
    let modifiedAtMs = projectId ? created.get(projectId) ?? 0 : 0
    for (const row of rows) {
      if (row.binding?.kind === 'managed' || !row.cwdExists) continue
      modifiedAtMs = Math.max(modifiedAtMs, row.modifiedAtMs)
      if (row.appSessionId && (!target || target.kind === 'history')) {
        target = { kind: 'session', id: row.appSessionId }
      } else if (!target) {
        target = { kind: 'history', id: row.sessionId }
      }
    }
    if (target) choices.push({ cwd, name, modifiedAtMs, target })
  }
  return choices.sort((a, b) => b.modifiedAtMs - a.modifiedAtMs)
}
