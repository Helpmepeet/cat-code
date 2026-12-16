import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export type BorrowedWorktreeIdentity = {
  primary: string
  checkout: string
  commonDir: string
  gitDir: string
  checkoutId: string
  commonId: string
  gitDirId: string
}

type ReadGit = (cwd: string, ...args: string[]) => Promise<string>

function inside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

async function directoryId(path: string): Promise<string> {
  const entry = await stat(path, { bigint: true })
  if (!entry.isDirectory()) throw new Error('Not a directory')
  return [entry.dev, entry.ino, entry.birthtimeNs].join(':')
}

/** Authorization reads fresh metadata; project identity caches are not proof of ownership. */
export async function inspectBorrowedWorktreeIdentity(origin: string, path: string, readGit: ReadGit): Promise<BorrowedWorktreeIdentity> {
  if (!isAbsolute(path)) throw new Error('Use the absolute path to the existing worktree.')
  const [checkout, originRoot] = await Promise.all([
    realpath(path), readGit(origin, 'rev-parse', '--show-toplevel').then(value => realpath(value)),
  ])
  const registrations = await readGit(originRoot, 'worktree', 'list', '--porcelain', '-z')
  const rows = registrations.split('\0\0').map(row => row.split('\0'))
  const primaryPath = rows[0]?.[0]?.startsWith('worktree ') && rows[0][0].slice(9)
  const primary = primaryPath && await realpath(primaryPath)
  const target = rows.find(row => row[0] === 'worktree ' + checkout && !row.some(field => field.startsWith('prunable')))
  if (!primary || originRoot !== primary || inside(checkout, primary) || inside(primary, checkout) || !target) {
    throw new Error('Choose a registered sibling worktree of this repository, outside the primary checkout.')
  }
  const targetBranch = target.find(field => field.startsWith('branch '))
  if (targetBranch && rows.some(row => row !== target && row.includes(targetBranch))) {
    throw new Error('The target shares its branch with another checkout.')
  }
  const pointer = join(checkout, '.git')
  if (!(await lstat(pointer)).isFile()) throw new Error('Expected a linked Git worktree.')
  const gitPointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readFile(pointer, 'utf8'))
  if (!gitPointer) throw new Error('Invalid Git worktree pointer.')
  const gitDir = await realpath(resolve(checkout, gitPointer[1]!))
  const commonDir = await realpath(join(primary, '.git'))
  if (dirname(gitDir) !== join(commonDir, 'worktrees')) throw new Error('Git worktree points to another repository.')
  const [backlink, common, topLevel] = await Promise.all([
    readFile(join(gitDir, 'gitdir'), 'utf8').then(value => realpath(resolve(gitDir, value.trim()))),
    readFile(join(gitDir, 'commondir'), 'utf8').then(value => realpath(resolve(gitDir, value.trim()))),
    readGit(checkout, 'rev-parse', '--show-toplevel').then(value => realpath(value)),
  ])
  if (backlink !== pointer || common !== commonDir || topLevel !== checkout) throw new Error('Git worktree registration does not match the checkout.')
  const [checkoutId, commonId, gitDirId] = await Promise.all([directoryId(checkout), directoryId(commonDir), directoryId(gitDir)])
  return { primary, checkout, commonDir, gitDir, checkoutId, commonId, gitDirId }
}

export async function verifyBorrowedWorktreeIdentity(identity: BorrowedWorktreeIdentity, readGit: ReadGit): Promise<void> {
  try {
    if (isDeepStrictEqual(await inspectBorrowedWorktreeIdentity(identity.primary, identity.checkout, readGit), identity)) return
  } catch { /* An uncheckable checkout is not a safe destination. */ }
  throw new Error('The selected worktree changed or is unavailable. No work was redirected to the primary checkout.')
}
