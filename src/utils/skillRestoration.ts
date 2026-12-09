import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { getSessionId } from '../bootstrap/state.js'
import { skillSourceFile, type SkillRestoreMetadata } from './skillMetadata.js'
import { getTaskPath } from './tasks.js'
import type { ThreadGoal } from './threadGoal.js'

const completedBySession = new Map<string, Set<string>>()
const attachmentSessions = new WeakMap<object, string>()

export function rememberCompletedSkillGoals(sessionId: string, goalIds: Iterable<string>): void {
  for (const goalId of goalIds) {
    let completed = completedBySession.get(sessionId)
    if (!completed) completedBySession.set(sessionId, completed = new Set())
    completed.add(goalId)
  }
}

export function bindArchivedSkillAttachment(attachment: object, sessionId: string): void {
  attachmentSessions.set(attachment, sessionId)
}

function readRegularFile(path: string): Buffer | undefined {
  // Archived metadata can name a path that was replaced by a FIFO or device.
  // Open without waiting and check the actual descriptor before reading.
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      return fstatSync(fd).isFile() ? readFileSync(fd) : undefined
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

export function shouldRestoreSkill(
  skill: SkillRestoreMetadata,
  { attachment, currentGoal }: { attachment?: object; currentGoal?: ThreadGoal | null } = {},
): boolean {
  const sessionId = (attachment && attachmentSessions.get(attachment)) ?? getSessionId()
  const scope = skill.scope
  if (scope?.kind === 'goal' &&
      ((currentGoal?.goalId === scope.goalId && currentGoal.status === 'complete') ||
        completedBySession.get(sessionId)?.has(scope.goalId))) {
    return false
  }
  if (scope?.kind === 'task' && typeof scope.listId === 'string' && typeof scope.taskId === 'string') {
    const bytes = readRegularFile(getTaskPath(scope.listId, scope.taskId))
    if (bytes) {
      try {
        const task = JSON.parse(bytes.toString('utf8'))
        if (task?.id === scope.taskId && task.status === 'completed') return false
      } catch { /* An unreadable task record has no known completion. */ }
    }
  }
  if (!skill.sourceFile) return true
  const { path, sha256 } = skill.sourceFile
  if (typeof path !== 'string' || !isAbsolute(path) || !/^[a-f0-9]{64}$/.test(sha256)) return false
  const bytes = readRegularFile(path)
  return bytes !== undefined && skillSourceFile(path, bytes).sha256 === sha256
}
