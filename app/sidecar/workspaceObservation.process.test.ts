import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createSavedWorkspaceObservationReader, runWorkspaceObservationWorker } from '../main/workspaceObservationRunner.js'
import { createSessionBranchReader } from '../main/workspaceBranches.js'
import type { SessionDescriptor } from '../shared/hostApi.js'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-provenance-')))
  const cwd = join(root, 'project')
  const worktree = join(root, 'entered-worktree')
  const config = join(root, 'config')
  const home = join(root, 'home')
  mkdirSync(cwd); mkdirSync(config); mkdirSync(home)
  const blocker = join(root, 'block-network.ts')
  writeFileSync(blocker, 'globalThis.fetch = async () => { throw new Error("Network disabled in workspace fixture") }\n')
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: config,
    CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SIMPLE: '1', TEST_ENABLE_SESSION_PERSISTENCE: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const git = (at: string, ...args: string[]) => execFileSync('git', ['-C', at, ...args], { env, stdio: 'pipe' })
  const children: Array<ReturnType<typeof Bun.spawn>> = []
  const sessionId = randomUUID()
  const descriptor = { appSessionId: sessionId, engineSessionId: sessionId, cwd } as SessionDescriptor
  const run = async (mode: string) => {
    const child = Bun.spawn([process.execPath, `--preload=${blocker}`, resolve('app/sidecar/workspaceObservation.fixture.ts'), mode, sessionId, worktree], {
      cwd, env, stdout: 'pipe', stderr: 'pipe',
    })
    children.push(child)
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect(code, `${mode} failed: ${stderr}`).toBe(0)
    return stdout
  }
  let workerStarts = 0
  const readSaved = createSavedWorkspaceObservationReader((cwd, engineSessionId) => {
    workerStarts++
    return runWorkspaceObservationWorker({
      command: process.execPath,
      args: [`--preload=${blocker}`, resolve('app/sidecar/workspaceObservationWorker.ts'), '--bare'],
      cwd, engineSessionId, env,
    })
  })
  return { cwd, worktree, git, run, workerStarts: () => workerStarts,
    async start(mode: 'mint' | 'mint-borrowed') {
      git(cwd, 'init', '-b', 'main')
      git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial')
      git(cwd, 'worktree', 'add', '-b', 'entered', worktree)
      const stdout = await run(mode)
      const transcript = stdout.split('\n').find(row => row.startsWith('TRANSCRIPT='))?.slice('TRANSCRIPT='.length)
      if (!transcript) throw new Error('Fixture did not write a transcript')
      const readColdPreview = createSessionBranchReader({
        host: () => ({
          getSessionDescriptor: id => id === sessionId ? descriptor : undefined,
          getWorkspaceObservation: () => undefined,
          canPreview: () => true,
        }),
        isLive: () => false,
        readSaved: row => readSaved(row.cwd, row.engineSessionId!, transcript),
      })
      return () => readColdPreview(sessionId)
    },
    async cleanup() {
      for (const child of children) if (child.exitCode === null) child.kill('SIGTERM')
      await Promise.all(children.map(child => child.exited))
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('cold resume restores the engine worktree cwd without adopting an external checkout branch', async () => {
  const f = fixture()
  try {
    const poll = await f.start('mint')
    f.git(f.worktree, 'switch', '-c', 'external')
    expect(await poll()).toEqual({ ok: true, value: { current: 'external', recordedBranch: 'entered' } })
    const stdout = await f.run('resume')
    const line = stdout.split('\n').find(row => row.startsWith('OBSERVATION='))
    expect(line, stdout).toBeDefined()
    expect(JSON.parse(line!.slice('OBSERVATION='.length))).toEqual({
      actualCwd: f.worktree,
      recordedBranch: 'entered',
      restored: { cwd: f.worktree, lastWorkingBranch: 'entered' },
      observedAgain: { cwd: f.worktree, lastWorkingBranch: 'entered' },
      continued: { cwd: f.worktree, lastWorkingBranch: 'external' },
    })
  } finally { await f.cleanup() }
}, 60_000)

test('saved linked worktree polls start one worker until the transcript changes, including removal and replacement', async () => {
  const f = fixture()
  try {
    const poll = await f.start('mint')
    const expectBranch = async (current: string, recordedBranch = 'entered') => {
      expect(await poll()).toEqual({ ok: true, value: { current, recordedBranch } })
    }
    for (let i = 0; i < 5; i++) await expectBranch('entered')
    f.git(f.worktree, 'switch', '-c', 'external')
    await expectBranch('external')
    f.git(f.cwd, 'worktree', 'remove', f.worktree)
    await expectBranch('main')
    f.git(f.cwd, 'worktree', 'add', '-b', 'replacement', f.worktree)
    await expectBranch('replacement')
    expect(f.workerStarts()).toBe(1)

    await f.run('leave')
    await expectBranch('main', 'main')
    await expectBranch('main', 'main')
    expect(f.workerStarts()).toBe(2)
  } finally { await f.cleanup() }
}, 60_000)

test('saved borrowed checkouts recheck registration and reject removal and same-path replacement without another worker', async () => {
  const f = fixture()
  try {
    const poll = await f.start('mint-borrowed')
    const external = { ok: true, value: { current: 'external', recordedBranch: 'entered' } } as const
    expect(await poll()).toEqual({ ok: true, value: { current: 'entered', recordedBranch: 'entered' } })
    f.git(f.worktree, 'switch', '-c', 'external')
    for (let i = 0; i < 3; i++) expect(await poll()).toEqual(external)
    f.git(f.cwd, 'worktree', 'remove', f.worktree)
    expect(await poll()).toMatchObject({ ok: false, error: { code: 'branch_unavailable' } })
    f.git(f.cwd, 'worktree', 'add', f.worktree, 'external')
    expect(await poll()).toMatchObject({ ok: false, error: { code: 'branch_unavailable' } })
    expect(f.workerStarts()).toBe(1)
  } finally { await f.cleanup() }
}, 60_000)
