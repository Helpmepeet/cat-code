import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import {
  inspectBorrowedWorktreeIdentity,
  verifyBorrowedWorktreeIdentity,
  type BorrowedWorktreeIdentity,
} from './borrowedWorktreeIdentity.js'
import { execFileNoThrowWithCwd } from './execFileNoThrow.js'
import { gitExe } from './git.js'

export type { BorrowedWorktreeIdentity } from './borrowedWorktreeIdentity.js'

export type BorrowedGitWrite = { identity: BorrowedWorktreeIdentity; ref: string; command: string }
export const BORROWED_GIT_WRITE_UNAVAILABLE = 'Scoped Git writes in an entered worktree require the macOS sandbox. The checkout has not changed.'

/** Keep elevated Git metadata access out of compound commands and shell expansions. */
export function isBorrowedGitWrite(command: string): boolean {
  return /^git add -- (?:[A-Za-z0-9._/-]+|'[^'\r\n]+')(?: (?:[A-Za-z0-9._/-]+|'[^'\r\n]+'))*$/.test(command) ||
    /^git commit -m (?:[A-Za-z0-9._-]+|'[^'\r\n]+'|"[A-Za-z0-9 ._/-]+")$/.test(command)
}

function inside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

async function readGit(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.keys(process.env).filter(key => key.startsWith('GIT_')).map(key => [key, undefined]))
  const result = await execFileNoThrowWithCwd(gitExe(), ['--no-optional-locks', ...args], {
    cwd, env, timeout: 5_000, stdin: 'ignore', maxBuffer: 1024 * 1024,
  })
  if (result.code !== 0) throw new Error('Could not read Git worktree registration')
  return result.stdout
}

export function inspectBorrowedWorktree(origin: string, path: string): Promise<BorrowedWorktreeIdentity> {
  return inspectBorrowedWorktreeIdentity(origin, path, readGit)
}

export function verifyBorrowedWorktree(identity: BorrowedWorktreeIdentity): Promise<void> {
  return verifyBorrowedWorktreeIdentity(identity, readGit)
}

export async function prepareBorrowedGitWrite(identity: BorrowedWorktreeIdentity, command: string): Promise<BorrowedGitWrite> {
  await verifyBorrowedWorktree(identity)
  const ref = await readGit(identity.checkout, 'symbolic-ref', '--quiet', 'HEAD')
  if (!ref.startsWith('refs/heads/') || !inside(join(identity.commonDir, ref), join(identity.commonDir, 'refs', 'heads'))) {
    throw new Error('The worktree must be on a local branch for a sandboxed Git write.')
  }
  return { identity, command, ref }
}

export async function borrowedGitWritePaths(scope: BorrowedGitWrite): Promise<string[]> {
  // The Linux runtime ignores missing lockfile allow paths and cannot grant
  // these writes without also exposing other branch and checkout metadata.
  if (process.platform !== 'darwin') throw new Error(BORROWED_GIT_WRITE_UNAVAILABLE)
  const fresh = await prepareBorrowedGitWrite(scope.identity, scope.command)
  if (fresh.ref !== scope.ref) throw new Error('The worktree branch changed before the Git command could run.')
  const { gitDir, commonDir } = scope.identity
  const objects = join(commonDir, 'objects')
  const ref = join(commonDir, scope.ref)
  const log = join(commonDir, 'logs', scope.ref)
  for (const parent of [objects, dirname(ref), dirname(log)]) {
    if (await realpath(parent) !== parent) throw new Error('Git metadata paths must not be redirected.')
  }
  const index = ['index', 'index.lock'].map(name => join(gitDir, name))
  const files = scope.command.startsWith('git add ') ? index : [...index, ref, ref + '.lock', log,
    ...['HEAD.lock', 'logs/HEAD', 'COMMIT_EDITMSG', 'MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'AUTO_MERGE'].map(name => join(gitDir, name))]
  for (const file of files) {
    const entry = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (entry && !entry.isFile()) throw new Error('Git metadata files must not be redirected.')
  }
  return [objects, ...files]
}
