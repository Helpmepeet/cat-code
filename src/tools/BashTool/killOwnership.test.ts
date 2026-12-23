import { describe, expect, test } from 'bun:test'
import { spawn } from 'child_process'
import { once } from 'node:events'
import type { AppState } from '../../state/AppState.js'
import type { ToolPermissionContext, ToolUseContext } from '../../Tool.js'
import { asAgentId } from '../../types/ids.js'
import type {
  PermissionDenyDecision,
  PermissionResult,
} from '../../types/permissions.js'
import { TaskOutput } from '../../utils/task/TaskOutput.js'
import { type ShellCommand, wrapSpawn } from '../../utils/ShellCommand.js'
import {
  areOwnerShellPidsLive,
  checkKillOwnership,
  findKillInvocations,
  ownedShellPids,
  verifyOwnedKillTargets,
} from './killOwnership.js'
import { BashTool } from './BashTool.js'
import { readProcessParents, isProcessDescendant } from '../../utils/processSnapshot.js'

// A general-purpose subagent swept the machine for process ids in one Bash
// call and terminated fifteen of them in the next. Splitting discovery from
// termination defeated every command-shaped guard, and at least one of the
// process groups it stopped was not one it had started. The permission layer
// could not tell the difference because a bare number carries no owner. It
// can now: BashTool stamps the agent onto each shell task it spawns and
// ShellCommand exposes the process id behind it.

const RITCHIE = asAgentId('a8c3fed45084bfd9f')
const GOLDSTINE = asAgentId('a154c0a744d4180d7')

// The literal from the incident transcript, trimmed to three targets.
const INCIDENT_COMMAND = 'kill 37882 37884 37885'

function shellTask(
  agentId: ReturnType<typeof asAgentId>,
  pid: number | undefined,
  status: 'running' | 'completed' = 'running',
) {
  return {
    type: 'local_bash',
    status,
    command: 'cat-code -p --model gpt-5.6-luna',
    completionStatusSentInAttachment: false,
    shellCommand: { pid, status } as unknown as ShellCommand,
    lastReportedTotalLines: 0,
    isBackgrounded: true,
    agentId,
  }
}

function context({
  agentId,
  tasks = {},
}: {
  agentId?: ReturnType<typeof asAgentId>
  tasks?: Record<string, unknown>
}): ToolUseContext {
  const toolPermissionContext: ToolPermissionContext = {
    mode: 'default',
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
  }
  return {
    abortController: new AbortController(),
    agentId,
    getAppState: () =>
      ({ toolPermissionContext, tasks }) as unknown as AppState,
    setAppState: () => {},
    options: { tools: [] },
    messages: [],
  } as unknown as ToolUseContext
}

/** Narrows to the deny variant so its message is readable without a cast. */
function expectDeny(
  result: PermissionResult | null,
): PermissionDenyDecision {
  expect(result?.behavior).toBe('deny')
  if (result === null || result.behavior !== 'deny') {
    throw new Error('expected a deny decision')
  }
  return result
}

describe('kill ownership at the Bash permission entry point', () => {
  test('a subagent is denied the incident command', async () => {
    const result = await BashTool.checkPermissions(
      { command: INCIDENT_COMMAND },
      context({ agentId: RITCHIE }),
    )
    expect(expectDeny(result).message).toContain('37882')
  })

  test('the main thread is not gated', async () => {
    const result = await BashTool.checkPermissions(
      { command: INCIDENT_COMMAND },
      context({}),
    )
    expect(result.behavior).not.toBe('deny')
  })

  test('a subagent may stop a shell it started itself', async () => {
    const result = await BashTool.checkPermissions(
      { command: 'kill -9 37882' },
      context({
        agentId: RITCHIE,
        tasks: { 'task-1': shellTask(RITCHIE, 37882) },
      }),
    )
    expect(result.behavior).not.toBe('deny')
  })

  test('another agent owning the process is not the same as owning it', async () => {
    const result = await checkKillOwnership(
      'kill -9 37882',
      context({
        agentId: RITCHIE,
        tasks: { 'task-1': shellTask(GOLDSTINE, 37882) },
      }),
    )
    expect(result?.behavior).toBe('deny')
  })

  test('a finished task no longer lends its process id', async () => {
    const result = await checkKillOwnership(
      'kill 37882',
      context({
        agentId: RITCHIE,
        tasks: { 'task-1': shellTask(RITCHIE, 37882, 'completed') },
      }),
    )
    expect(result?.behavior).toBe('deny')
  })

  test('one unowned target in a list of owned ones still denies', async () => {
    const result = await checkKillOwnership(
      'kill 37882 37884',
      context({
        agentId: RITCHIE,
        tasks: { 'task-1': shellTask(RITCHIE, 37882) },
      }),
    )
    expect(expectDeny(result).decisionReason).toEqual({
      type: 'asyncAgent',
      reason: 'kill targets 37884 are not owned by a running shell of this agent',
    })
  })

  test('the deny message points at no tool the worker lacks', async () => {
    const message = expectDeny(
      await checkKillOwnership(INCIDENT_COMMAND, context({ agentId: RITCHIE })),
    ).message
    expect(message).not.toContain('TaskStop')
    expect(message).not.toContain('KillShell')
    expect(message).not.toContain('—')
  })
})

describe('kill forms a subagent cannot be allowed', () => {
  const denied = [
    'kill -9 37882',
    'kill -TERM 37882',
    'kill -SIGTERM 37882',
    'kill -s TERM 37882',
    'kill -n 15 37882',
    'kill -- 37882',
    'kill -- -37882',
    'kill -9 -37882',
    'kill -TERM -1',
    'kill -9 -1',
    'kill -s TERM -1',
    'kill -TERM -0',
    'kill -s',
    'sudo kill 37882',
    '/bin/kill 37882',
    'pkill -f cat-code',
    'killall node',
    'kill $(pgrep -f cat-code)',
    'kill `pgrep -f cat-code`',
    'kill $PID',
    'kill %1',
    "ps -axo pid= | rg 'cat-code' | xargs kill -9",
    'echo hi && kill 37882',
  ]
  for (const command of denied) {
    test(command, async () => {
      const result = await checkKillOwnership(command, context({ agentId: RITCHIE }))
      expect(result?.behavior).toBe('deny')
    })
  }
})

describe('commands that only mention stopping something', () => {
  const allowed = [
    'echo kill',
    'rg kill src/',
    'git log --grep=kill',
    'grep -rn "killall" src/',
    'cat killswitch.md',
    'kill -l',
    'ps -axo pid=,etime=,state=,command=',
    'bun test src/tools/BashTool/killOwnership.test.ts',
  ]
  for (const command of allowed) {
    test(command, async () => {
      expect(await checkKillOwnership(command, context({ agentId: RITCHIE }))).toBe(
        null,
      )
    })
  }
})

describe('ownership is read from a real spawned shell', () => {
  test('the permission entry point admits a live test child, but not its group or another worker', async () => {
    if (process.platform === 'win32') return
    // The shell remains the tracked task; the worker sees the long-running
    // command's child PID in ps, exactly as in the memory incident.
    const child = spawn('/bin/sh', ['-c', 'sleep 30 & wait'], {
      detached: true, stdio: 'ignore',
    })
    const shellCommand = wrapSpawn(child, new AbortController().signal, 30_000,
      new TaskOutput('kill_ownership_descendant_test', null, false))
    const task = { ...shellTask(RITCHIE, undefined), shellCommand }
    const owner = context({ agentId: RITCHIE, tasks: { t: task } })
    try {
      let descendant: number | undefined
      for (let i = 0; i < 50 && !descendant; i++) {
        const parents = await readProcessParents()
        descendant = [...parents.keys()].find(pid => pid !== child.pid && isProcessDescendant(pid, child.pid!, parents))
        if (!descendant) await Bun.sleep(20)
      }
      expect(descendant).toBeDefined()
      const permission = await BashTool.checkPermissions({ command: `kill -TERM ${descendant}` }, owner)
      expect(permission.behavior).not.toBe('deny')
      expect((await checkKillOwnership(`kill -- -${descendant}`, owner))?.behavior).toBe('deny')
      expect((await checkKillOwnership(`kill ${descendant}`, context({
        agentId: GOLDSTINE, tasks: { t: task },
      })))?.behavior).toBe('deny')
      // Carry the admitted command through BashTool.call, then wait for the
      // original shell result. This verifies the permission and launch paths.
      const exited = once(child, 'exit')
      await BashTool.call({ command: `kill -TERM ${descendant}` }, owner)
      await exited
      await shellCommand.result
      expect(await checkKillOwnership(`kill ${descendant}`, owner)).toMatchObject({ behavior: 'deny' })
      expect(await checkKillOwnership(`kill ${child.pid}`, owner)).toMatchObject({ behavior: 'deny' })
    } finally {
      shellCommand.kill()
      await shellCommand.result
      shellCommand.cleanup()
    }
  })

  test('a running shell task lends the process id of its own child', async () => {
    if (process.platform === 'win32') {
      return
    }
    const child = spawn('/bin/sh', ['-c', 'exit 0'], {
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    const shellCommand = wrapSpawn(
      child,
      new AbortController().signal,
      60_000,
      new TaskOutput('kill_ownership_pid_test', null, false),
    )
    try {
      expect(shellCommand.pid).toBe(child.pid!)
      const task = {
        ...shellTask(RITCHIE, undefined),
        shellCommand,
      }
      expect(ownedShellPids(RITCHIE, { tasks: { t: task } } as never)).toEqual(
        new Set([child.pid!]),
      )
    } finally {
      await shellCommand.result
      shellCommand.cleanup()
    }
  })
})

describe('findKillInvocations', () => {
  test('reads a process group target as its positive group id', () => {
    expect(findKillInvocations('kill -9 -37882')).toEqual([
      { kind: 'pids', program: 'kill', pids: [37882], groups: [37882] },
    ])
  })

  test('a signal number is not mistaken for a target', () => {
    expect(findKillInvocations('kill -15 37882')).toEqual([
      { kind: 'pids', program: 'kill', pids: [37882] },
    ])
  })

  test('every stage of a compound command is inspected', () => {
    expect(findKillInvocations('kill 1 && kill 2')).toEqual([
      { kind: 'pids', program: 'kill', pids: [1] },
      { kind: 'pids', program: 'kill', pids: [2] },
    ])
  })
})

describe('verifyOwnedKillTargets', () => {
  test('verifies root shell PIDs for both workers and the main thread without crossing principals', async () => {
    const mainTask = { ...shellTask(RITCHIE, 41001), agentId: undefined }
    const workerTask = shellTask(RITCHIE, 42002)
    const tasks = { main: mainTask, worker: workerTask }

    expect(await verifyOwnedKillTargets('kill -TERM 41001', context({ tasks }))).toEqual({
      evidence: { verifiedOwnedKillPids: [41001], allKillTargetsOwned: true },
      ownerShellPids: [41001],
    })
    expect(await verifyOwnedKillTargets('kill -9 -41001', context({ tasks }))).toEqual({
      evidence: { verifiedOwnedKillPids: [41001], allKillTargetsOwned: true },
      ownerShellPids: [41001],
    })
    expect(await verifyOwnedKillTargets('kill 42002', context({ tasks }))).toBeUndefined()
    expect(await verifyOwnedKillTargets('kill 42002', context({ agentId: RITCHIE, tasks }))).toEqual({
      evidence: { verifiedOwnedKillPids: [42002], allKillTargetsOwned: true },
      ownerShellPids: [42002],
    })
    expect(await verifyOwnedKillTargets('kill 41001', context({ agentId: RITCHIE, tasks }))).toBeUndefined()
    expect(await verifyOwnedKillTargets('kill -l', context({ tasks }))).toBeUndefined()
  })

  test('marks mixed owned and unowned or pattern kills as allKillTargetsOwned: false', async () => {
    const tasks = { worker: shellTask(RITCHIE, 37882) }
    expect(await verifyOwnedKillTargets('kill 37882 37884', context({ agentId: RITCHIE, tasks }))).toEqual({
      evidence: { verifiedOwnedKillPids: [37882], allKillTargetsOwned: false },
      ownerShellPids: [37882],
    })
    expect(await verifyOwnedKillTargets('kill 37882 && pkill node', context({ agentId: RITCHIE, tasks }))).toEqual({
      evidence: { verifiedOwnedKillPids: [37882], allKillTargetsOwned: false },
      ownerShellPids: [37882],
    })
    // Guard against `-1` / `-0` after a signal flag and hidden compound/nested kills.
    for (const command of [
      'kill -TERM -1 37882',
      'kill -9 -1 37882',
      'kill -s TERM -1 37882',
      'kill -TERM -0 37882',
      'kill -TERM 37882; if true; then kill 99999; fi',
      'kill -TERM 37882; { kill 99999; }',
      'kill -TERM 37882; $(kill 99999)',
      "kill -TERM 37882 && sh -c 'kill 99999'",
    ]) {
      expect(await verifyOwnedKillTargets(command, context({ agentId: RITCHIE, tasks }))).toEqual({
        evidence: { verifiedOwnedKillPids: [37882], allKillTargetsOwned: false },
        ownerShellPids: [37882],
      })
    }
    // Common `if kill -0 <pid>; then kill -TERM <pid>; fi` cleanup stays verified when all targets are owned.
    expect(await verifyOwnedKillTargets(
      'if kill -0 37882 2>/dev/null; then kill -TERM 37882; fi',
      context({ agentId: RITCHIE, tasks }),
    )).toEqual({
      evidence: { verifiedOwnedKillPids: [37882], allKillTargetsOwned: true },
      ownerShellPids: [37882],
    })
  })

  test('verifies a live descendant PID, rejects descendant group kills, and expires after exit', async () => {
    if (process.platform === 'win32') return
    const child = spawn('/bin/sh', ['-c', 'sleep 30 & wait'], {
      detached: true, stdio: 'ignore',
    })
    const shellCommand = wrapSpawn(child, new AbortController().signal, 30_000,
      new TaskOutput('verify_kill_descendant_test', null, false))
    const task = { ...shellTask(RITCHIE, undefined), agentId: undefined, shellCommand }
    const mainCtx = context({ tasks: { t: task } })
    try {
      let descendant: number | undefined
      for (let i = 0; i < 50 && !descendant; i++) {
        const parents = await readProcessParents()
        descendant = [...parents.keys()].find(pid => pid !== child.pid && isProcessDescendant(pid, child.pid!, parents))
        if (!descendant) await Bun.sleep(20)
      }
      expect(descendant).toBeDefined()
      expect(await verifyOwnedKillTargets(`kill -TERM ${descendant}`, mainCtx)).toEqual({
        evidence: { verifiedOwnedKillPids: [descendant!], allKillTargetsOwned: true },
        ownerShellPids: [child.pid!],
      })
      expect(areOwnerShellPidsLive([child.pid!], mainCtx)).toBe(true)
      // Descendant PID cannot vouch for a process-group signal, even when combined with a positive kill.
      expect(await verifyOwnedKillTargets(`kill -- -${descendant}`, mainCtx)).toBeUndefined()
      expect(await verifyOwnedKillTargets(`kill ${descendant} && kill -- -${descendant}`, mainCtx)).toEqual({
        evidence: { verifiedOwnedKillPids: [descendant!], allKillTargetsOwned: false },
        ownerShellPids: [child.pid!],
      })
      shellCommand.kill()
      await shellCommand.result
      expect(areOwnerShellPidsLive([child.pid!], mainCtx)).toBe(false)
      expect(await verifyOwnedKillTargets(`kill -TERM ${descendant}`, mainCtx)).toBeUndefined()
    } finally {
      shellCommand.kill()
      await shellCommand.result
      shellCommand.cleanup()
    }
  })
})
