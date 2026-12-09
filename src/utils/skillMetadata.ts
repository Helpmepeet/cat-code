import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

export type SkillScope =
  | { kind: 'goal'; goalId: string }
  | { kind: 'task'; listId: string; taskId: string }

export type SkillSourceFile = { path: string; sha256: string; size?: number }

export type SkillRestoreMetadata = {
  scope?: SkillScope
  sourceFile?: SkillSourceFile
  invokedAt?: number
}

export function skillSourceFile(path: string, bytes: Buffer): SkillSourceFile {
  return { path: resolve(path), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
}

export function skillInvocationScope(context: {
  goalTurn?: { goalId: string }
  skillScope?: SkillScope
}): SkillScope | undefined {
  return context.skillScope ?? (context.goalTurn && { kind: 'goal', goalId: context.goalTurn.goalId })
}
