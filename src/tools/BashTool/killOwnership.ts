// Ownership gate for process-terminating bash commands issued by a subagent.
//
// A worker used to be able to discover process ids with `ps` in one call and
// terminate them with a plain `kill 1 2 3` in the next. Nothing in the bash
// permission path connected the two, so the numbers were just numbers. The
// runtime does know which shells it started for which agent: BashTool stamps
// ToolUseContext.agentId onto every shell task it spawns, LocalShellTaskState
// carries it, and killShellTasksForAgent already terminates by agent. The link
// that was missing is the process id behind each task, which ShellCommand.pid
// supplies. With that, a worker's kill target can be matched against the shells
// that worker actually started, and everything else is refused.
//
// The main thread is not gated: no agentId, no check.

import type { AppState } from '../../state/AppState.js'
import { isLocalShellTask } from '../../tasks/LocalShellTask/guards.js'
import type { ToolUseContext } from '../../Tool.js'
import type { AgentId } from '../../types/ids.js'
import type { PermissionResult } from '../../types/permissions.js'
import type { ShellCommand } from '../../utils/ShellCommand.js'
import { splitCommand_DEPRECATED } from '../../utils/bash/commands.js'
import { BASH_TOOL_NAME } from './toolName.js'

/** Terminates by process id, so a target can be checked against owned shells. */
const PID_KILL_PROGRAMS = new Set(['kill'])

/**
 * Terminates by name or pattern. The set of processes these hit is decided by
 * the process table at run time, so no static check can bound it.
 */
const PATTERN_KILL_PROGRAMS = new Set(['pkill', 'killall'])

/**
 * Tokens that stand in front of the real program without changing it. `xargs`
 * is included so `… | xargs kill` is recognised, but it feeds targets from
 * stdin, which is why isTargetFedFromStdin exists below.
 */
const COMMAND_PREFIXES = new Set([
  'sudo',
  'doas',
  'command',
  'builtin',
  'exec',
  'env',
  'nohup',
  'setsid',
  'nice',
  'stdbuf',
  'time',
  'timeout',
  'gtimeout',
  'xargs',
])

/** Shell control keywords that may precede a command in the same split stage. */
const SHELL_CONTROL_PREFIXES = new Set([
  'if',
  'then',
  'else',
  'elif',
  'do',
  'while',
  'until',
  '{',
  '(',
  '!',
])

/** Nested shell or evaluator programs that can hide arbitrary kill calls inside string arguments. */
const NESTED_SHELL_PROGRAMS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'eval',
  'source',
  '.',
])

const COMMAND_SUBSTITUTION = /\$\(|`|<\(|>\(/
const KILL_TOKEN_PATTERN = /(^|[^\w-])(kill|pkill|killall)([^\w-]|$)/g

/** VAR=value in command position. */
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=/

/**
 * Highest number treated as a signal rather than a process group when it
 * follows a dash. Real signal numbers stop well below this on every platform
 * we run on; anything larger is a pid.
 */
const MAX_SIGNAL_NUMBER = 64

export type KillTargets =
  /** Every target resolved to a literal number. Group ids are stored positive. */
  | { kind: 'pids'; program: string; pids: number[]; groups?: number[] }
  /** At least one target cannot be resolved without running the command. */
  | { kind: 'unresolvable'; program: string }

/** Drops one layer of matching quotes so `kill '123'` reads as `kill 123`. */
function unquote(token: string): string {
  if (token.length < 2) {
    return token
  }
  const first = token[0]
  if (
    (first === '"' || first === "'") &&
    token[token.length - 1] === first &&
    !token.slice(1, -1).includes(first)
  ) {
    return token.slice(1, -1)
  }
  return token
}

function programName(token: string): string {
  const slash = token.lastIndexOf('/')
  return slash === -1 ? token : token.slice(slash + 1)
}

/**
 * Reads the arguments of a `kill` invocation. Returns null as soon as one
 * argument is something other than a literal number or a signal flag, because
 * a target we cannot name is a target we cannot prove is ours.
 */
function parseKillArguments(args: string[]): { pids: number[]; groups?: number[] } | null {
  const pids: number[] = []
  const groups: number[] = []
  let optionsEnded = false
  let signalSeen = false
  for (let i = 0; i < args.length; i++) {
    const arg = unquote(args[i]!)
    if (arg === '') {
      continue
    }
    if (!optionsEnded && arg === '--') {
      optionsEnded = true
      continue
    }
    if (!optionsEnded && !signalSeen && pids.length === 0 && (arg === '-l' || arg === '-L')) {
      return i === args.length - 1 ? { pids: [] } : null
    }
    if (!optionsEnded && !signalSeen && pids.length === 0 && (arg === '-s' || arg === '-n')) {
      if (i + 1 >= args.length) return null
      signalSeen = true
      i++
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const body = arg.slice(1)
      if (/^\d+$/.test(body)) {
        const value = Number(body)
        // Only the first option before any target can be a numeric signal.
        // Once a signal has already been given (e.g. `kill -TERM -1`), `-1`
        // or `-0` is a target (`-1` signals all processes owned by the user).
        if (!optionsEnded && !signalSeen && pids.length === 0 && value <= MAX_SIGNAL_NUMBER) {
          signalSeen = true
          continue
        }
        pids.push(value)
        groups.push(value)
        continue
      }
      if (!optionsEnded && !signalSeen && pids.length === 0 && /^[A-Za-z][A-Za-z0-9]*$/.test(body)) {
        signalSeen = true
        continue
      }
      return null
    }
    if (/^\d+$/.test(arg)) {
      pids.push(Number(arg))
      continue
    }
    return null
  }
  return { pids, ...(groups.length ? { groups } : {}) }
}

/**
 * `xargs kill` takes its targets from the previous stage of the pipeline, so
 * the arguments written on the line are not the full target list.
 */
function isTargetFedFromStdin(tokens: string[], programIndex: number): boolean {
  for (let i = 0; i < programIndex; i++) {
    if (programName(unquote(tokens[i]!)) === 'xargs') {
      return true
    }
  }
  return false
}

function tokenizeStage(part: string): string[] {
  const raw = part.trim().split(/\s+/).filter(Boolean)
  const tokens: string[] = []
  for (const token of raw) {
    let trimmed = token
    while (trimmed.length > 1 && (trimmed[0] === '(' || trimmed[0] === '{' || trimmed[0] === '!')) {
      tokens.push(trimmed[0]!)
      trimmed = trimmed.slice(1)
    }
    while (trimmed.length > 1 && (trimmed.endsWith(')') || trimmed.endsWith('}') || trimmed.endsWith(';'))) {
      trimmed = trimmed.slice(0, -1)
    }
    if (trimmed) tokens.push(trimmed)
  }
  return tokens
}

function stageProgramIndex(tokens: string[]): number {
  let i = 0
  while (
    i < tokens.length &&
    (SHELL_CONTROL_PREFIXES.has(tokens[i]!) ||
      ENV_ASSIGNMENT.test(tokens[i]!) ||
      COMMAND_PREFIXES.has(programName(unquote(tokens[i]!))) ||
      tokens[i]!.startsWith('-') ||
      /^\d+[smhd]?$/.test(tokens[i]!))
  ) {
    i++
  }
  return i
}

/**
 * Finds every process-terminating invocation in a command. Only the command
 * position of each pipeline stage counts, so `rg kill src/` and `echo kill`
 * are not invocations.
 */
export function findKillInvocations(command: string): KillTargets[] {
  const found: KillTargets[] = []
  for (const part of splitCommand_DEPRECATED(command)) {
    const tokens = tokenizeStage(part)
    const i = stageProgramIndex(tokens)
    if (i >= tokens.length) {
      continue
    }
    const program = programName(unquote(tokens[i]!))
    if (PATTERN_KILL_PROGRAMS.has(program)) {
      found.push({ kind: 'unresolvable', program })
      continue
    }
    if (!PID_KILL_PROGRAMS.has(program)) {
      continue
    }
    if (isTargetFedFromStdin(tokens, i)) {
      found.push({ kind: 'unresolvable', program })
      continue
    }
    const args = tokens.slice(i + 1).filter(token => token !== '}' && token !== ')')
    const targets = parseKillArguments(args)
    found.push(
      targets === null
        ? { kind: 'unresolvable', program }
        : { kind: 'pids', program, ...targets },
    )
  }
  return found
}

function hasOpaqueKillSurface(command: string, invocationCount: number): boolean {
  if (COMMAND_SUBSTITUTION.test(command)) return true
  for (const part of splitCommand_DEPRECATED(command)) {
    const tokens = tokenizeStage(part)
    const i = stageProgramIndex(tokens)
    if (i < tokens.length && NESTED_SHELL_PROGRAMS.has(programName(unquote(tokens[i]!)))) {
      return true
    }
  }
  const rawMatches = [...command.matchAll(KILL_TOKEN_PATTERN)].length
  return rawMatches !== invocationCount
}

function liveOwnedShells(
  agentId: AgentId | undefined,
  appState: AppState,
): { ownedPids: Set<number>; shells: ShellCommand[] } {
  const ownedPids = new Set<number>()
  const shells: ShellCommand[] = []
  for (const task of Object.values(appState.tasks ?? {})) {
    if (
      isLocalShellTask(task) &&
      task.agentId === agentId &&
      task.status === 'running'
    ) {
      const shell = task.shellCommand
      if (shell && (shell.status === 'running' || shell.status === 'backgrounded')) {
        shells.push(shell)
        if (shell.pid !== undefined) {
          ownedPids.add(shell.pid)
        }
      }
    }
  }
  return { ownedPids, shells }
}

/**
 * Process ids of the shells this agent has running. The shell is its own
 * process group leader, so the same number covers `kill -pid` too.
 */
export function ownedShellPids(
  agentId: AgentId,
  appState: AppState,
): Set<number> {
  return liveOwnedShells(agentId, appState).ownedPids
}

export type OwnedKillTargetVerification = {
  evidence: {
    verifiedOwnedKillPids: number[]
    allKillTargetsOwned: boolean
  }
  /** Root shell PIDs that vouched for the verified targets, for fast sync freshness checks. */
  ownerShellPids: number[]
}

/**
 * Inspects a Bash command's `kill` targets against the live shells started by
 * the current principal (either the main thread or a subagent). Returns
 * verified evidence only when at least one target is proven owned.
 */
export async function verifyOwnedKillTargets(
  command: string,
  context: ToolUseContext,
): Promise<OwnedKillTargetVerification | undefined> {
  if (!/(^|[^\w-])(kill|pkill|killall)([^\w-]|$)/.test(command)) {
    return undefined
  }
  const invocations = findKillInvocations(command)
  if (
    invocations.length === 0 ||
    invocations.every(inv => inv.kind === 'pids' && inv.pids.length === 0)
  ) {
    return undefined
  }
  const { ownedPids, shells } = liveOwnedShells(context.agentId, context.getAppState())
  if (shells.length === 0) {
    return undefined
  }
  const verified = new Set<number>()
  const ownerShells = new Set<number>()
  // Only assert allKillTargetsOwned when the entire command is statically
  // accounted for with no shell indirection, substitutions, or unparsed kills.
  let allOwned = !hasOpaqueKillSurface(command, invocations.length)
  for (const invocation of invocations) {
    if (invocation.kind === 'unresolvable') {
      allOwned = false
      continue
    }
    for (const pid of invocation.pids) {
      if (ownedPids.has(pid)) {
        verified.add(pid)
        ownerShells.add(pid)
        continue
      }
      let ownedTarget = false
      if (!invocation.groups?.includes(pid)) {
        for (const shell of shells) {
          if (await shell.ownsProcess?.(pid)) {
            ownedTarget = true
            verified.add(pid)
            if (shell.pid !== undefined) {
              ownerShells.add(shell.pid)
            }
            break
          }
        }
      }
      if (!ownedTarget) {
        allOwned = false
      }
    }
  }
  if (verified.size === 0) {
    return undefined
  }
  return {
    evidence: {
      verifiedOwnedKillPids: [...verified].sort((a, b) => a - b),
      allKillTargetsOwned: allOwned,
    },
    ownerShellPids: [...ownerShells].sort((a, b) => a - b),
  }
}

export function areOwnerShellPidsLive(
  ownerShellPids: readonly number[],
  context: ToolUseContext,
): boolean {
  const { ownedPids } = liveOwnedShells(context.agentId, context.getAppState())
  return ownerShellPids.every(pid => ownedPids.has(pid))
}

const DENY_GUIDANCE =
  'Stop only a command you started yourself, using the process id that command reported. ' +
  'Commands you start in the background are stopped for you when your work finishes, so ' +
  'waiting for one or reading its output so far is usually the better move. ' +
  'If a process really has to go, say so in your result and let the person running you do it.'

/**
 * Deny a subagent's attempt to terminate a process it did not start.
 * Returns null for the main thread, for commands that terminate nothing, and
 * for targets that are all this agent's own live shells or positive descendants.
 */
export async function checkKillOwnership(
  command: string,
  context: ToolUseContext,
): Promise<PermissionResult | null> {
  const agentId = context.agentId
  if (!agentId) {
    return null
  }
  // Cheap reject for the overwhelming majority of commands, before parsing.
  if (!/(^|[^\w-])(kill|pkill|killall)([^\w-]|$)/.test(command)) {
    return null
  }
  const invocations = findKillInvocations(command)
  if (invocations.length === 0) {
    return null
  }
  const owned = ownedShellPids(agentId, context.getAppState())
  const shells = Object.values(context.getAppState().tasks ?? {})
    .filter(isLocalShellTask)
    .filter(task => task.agentId === agentId && task.status === 'running')
    .flatMap(task => task.shellCommand ? [task.shellCommand] : [])
  for (const invocation of invocations) {
    if (invocation.kind === 'unresolvable') {
      return {
        behavior: 'deny',
        message:
          `Permission to use ${BASH_TOOL_NAME} with command ${command} has been denied. ` +
          `This command does not name the processes ${invocation.program} would stop, ` +
          `so there is no way to tell whether they belong to you. ` +
          DENY_GUIDANCE,
        decisionReason: {
          type: 'asyncAgent',
          reason: `${invocation.program} targets cannot be resolved to a process this agent started`,
        },
      }
    }
    const foreign: number[] = []
    for (const pid of invocation.pids) {
      if (owned.has(pid)) continue
      // A negative target signals an entire group. Descendant ownership only
      // proves one positive PID; it must not lend an unrelated group that id.
      let descendant = false
      if (!invocation.groups?.includes(pid)) {
        for (const shell of shells) {
          if (await shell.ownsProcess?.(pid)) {
            descendant = true
            break
          }
        }
      }
      if (!descendant) foreign.push(pid)
    }
    if (foreign.length > 0) {
      return {
        behavior: 'deny',
        message:
          `Permission to use ${BASH_TOOL_NAME} with command ${command} has been denied. ` +
          `Could not verify that ${foreign.length === 1 ? 'process' : 'processes'} ` +
          `${foreign.join(', ')} ${foreign.length === 1 ? 'belongs' : 'belong'} to a running command you started. ` +
          DENY_GUIDANCE,
        decisionReason: {
          type: 'asyncAgent',
          reason: `kill targets ${foreign.join(', ')} are not owned by a running shell of this agent`,
        },
      }
    }
  }
  return null
}
