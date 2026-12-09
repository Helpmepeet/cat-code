import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { extname, isAbsolute } from 'node:path'
import { getSessionId } from '../bootstrap/state.js'
import { skillSourceFile, type SkillRestoreMetadata } from './skillMetadata.js'
import { getTaskPath } from './tasks.js'
import type { ThreadGoal } from './threadGoal.js'

const completedBySession = new Map<string, Set<string>>()
const attachmentSessions = new WeakMap<object, string>()
const MAX_SKILL_SOURCE_BYTES = 4 * 1024 * 1024
const MAX_TASK_RECORD_BYTES = 256 * 1024
const MAX_CACHED_DIGESTS = 128
const skillDigests = new Map<string, { identity: string; sha256: string }>()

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

function withRegularFile<T>(
  path: string,
  maxBytes: number,
  expectedSize: number | undefined,
  read: (fd: number, size: number, identity: string) => T | undefined,
): T | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (!stat.isFile() || stat.size > BigInt(maxBytes) ||
          (expectedSize !== undefined && BigInt(expectedSize) !== stat.size)) return
      return read(fd, Number(stat.size), `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`)
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

function readBytes(fd: number, size: number): Buffer | undefined {
  const bytes = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, offset)
    if (count === 0) return
    offset += count
  }
  return bytes
}

function currentSkillDigest(path: string, size?: number): string | undefined {
  return withRegularFile(path, MAX_SKILL_SOURCE_BYTES, size, (fd, length, identity) => {
    const cached = skillDigests.get(path)
    if (cached?.identity === identity) return cached.sha256
    const bytes = readBytes(fd, length)
    if (!bytes) return
    const { sha256 } = skillSourceFile(path, bytes)
    skillDigests.delete(path)
    if (skillDigests.size >= MAX_CACHED_DIGESTS) {
      const first = skillDigests.keys().next().value
      if (first !== undefined) skillDigests.delete(first)
    }
    skillDigests.set(path, { identity, sha256 })
    return sha256
  })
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
    const bytes = withRegularFile(getTaskPath(scope.listId, scope.taskId), MAX_TASK_RECORD_BYTES, undefined, readBytes)
    if (bytes) {
      try {
        const task = JSON.parse(bytes.toString('utf8'))
        if (task?.id === scope.taskId && task.status === 'completed') return false
      } catch { /* An unreadable task record has no known completion. */ }
    }
  }
  if (!skill.sourceFile) return true
  const { path, sha256, size } = skill.sourceFile
  if (typeof path !== 'string' || !isAbsolute(path) || extname(path).toLowerCase() !== '.md' ||
      !/^[a-f0-9]{64}$/.test(sha256) || (size !== undefined && (!Number.isSafeInteger(size) || size < 0))) return false
  return currentSkillDigest(path, size) === sha256
}
