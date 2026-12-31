/**
 * What a finished turn came down to, in at most three short phrases for its
 * closed line in Focus ("Ran tests", "Committed"). Pure data, no JSX.
 *
 * Every phrase rests on a recorded call that finished. Nothing is read from the
 * agent's prose, and a command that failed never claims its outcome.
 */
import { deriveAgentDisplayVocabulary } from './agentIdentity.js'
import { isSessionBrowserTool } from './browserToolPresentation.js'
import { bashResultHasExit, codeModeCallCompleted, codeModeCallExecuted, codeModeInput, type CodeModeCall } from './codeMode.js'
import { classifyCodeModeCommandIcon, commandIconForKinds, withoutShellText, type CodeModeCommandIconIntent, type CodeModeCommandKind } from './codeModeCommandIcon.js'
import { codeModeLiveView } from './codeModeLiveView.js'
import { codeModeStepChildren, codeModeStepStatus } from './codeModeSteps.js'
import { getEmailToolIdentity } from './emailToolPresentation.js'
import type { FocusedSummary } from './focusedTranscriptLayout.js'
import { isPeerSpeechCall } from './peerSurfaces.js'
import { netChangedFiles } from './stepTimeline.js'
import { FAMILY_STYLE } from './toolCardPalette.js'
import { agentToolSourceOf } from './transcriptAgent.js'
import { deriveToolFamily, type NestedToolUseRow, type NestedTranscriptRow } from './transcriptProjector.js'

export type FocusedGistIcon =
  | { kind: 'command'; icon: CodeModeCommandIconIntent }
  | { kind: 'face'; id: string | null; name: string }
  | { kind: 'glyph'; mark: string; markClass: string }
export type FocusedGistItem = { key: string; icon: FocusedGistIcon | null; text: string }

const MAX_ITEMS = 3

type RecordedCall = { call: CodeModeCall; row: NestedToolUseRow | null; ran: boolean; completed: boolean; output: string }

const callsByRow = new WeakMap<NestedToolUseRow, readonly RecordedCall[]>()

/** A Script's inner calls, or the call itself, in one shape. */
function recordedCalls(row: NestedToolUseRow): readonly RecordedCall[] {
  const cached = callsByRow.get(row)
  if (cached) return cached
  const cell = codeModeLiveView(row)
  let calls: RecordedCall[]
  if (cell) {
    const children = codeModeStepChildren(row, cell.generation)
    calls = cell.calls.map(call => {
      const child = children.get(call.toolUseId)
      const status = codeModeStepStatus(call, child)
      const refused = status === 'blocked' || status === 'not-run' || status === 'skipped'
      const result = call.result && typeof call.result === 'object' && 'content' in call.result ? call.result.content : undefined
      return { call, row: child ?? null, ran: !refused && codeModeCallExecuted(call, child?.result?.isError ? child.result.content : undefined),
        completed: !refused && status !== 'failed' && codeModeCallCompleted(call),
        output: child?.result?.content ?? (typeof result === 'string' ? result : '') }
    })
  } else {
    const completed = row.status === 'success' && row.result?.isError !== true
    calls = [{ call: { toolUseId: row.toolUseId, name: row.toolName, input: row.input, status: row.status }, row, completed,
      ran: completed || row.status === 'error' && row.toolFamily === 'bash' && bashResultHasExit(row.result?.content),
      output: row.result?.content ?? '' }]
  }
  callsByRow.set(row, calls)
  return calls
}

const COMMAND_FAMILIES = new Set(['bash', 'read', 'write', 'edit', 'notebook', 'grep', 'web'])

/** The command mark for a step of plain tools; null when a tool outside the seven kinds is in it. */
export function commandKindsOf(rows: readonly NestedToolUseRow[]): readonly CodeModeCommandKind[] | null {
  const kinds = new Set<CodeModeCommandKind>()
  for (const row of rows) {
    if (row.toolName !== 'REPL' && (!COMMAND_FAMILIES.has(row.toolFamily) || isSessionBrowserTool(row.toolName))) return null
    for (const kind of classifiedKinds(row)) kinds.add(kind)
  }
  return [...kinds]
}

// Live steps rebuild their call objects on every update; the input and audit objects keep their identity.
const kindsByRecord = new WeakMap<object, readonly CodeModeCommandKind[]>()
function classifiedKinds(row: NestedToolUseRow): readonly CodeModeCommandKind[] {
  const calls = row.toolName === 'REPL' ? codeModeLiveView(row)?.calls ?? [] : null
  const key = calls ?? row.input
  const cached = kindsByRecord.get(key)
  if (cached) return cached
  const { kinds } = classifyCodeModeCommandIcon(calls ?? [{ toolUseId: row.toolUseId, name: row.toolName, input: row.input, status: row.status }])
  kindsByRecord.set(key, kinds)
  return kinds
}

type GitOutcome = 'commit' | 'push' | 'open' | 'merge'
const GIT = String.raw`\bgit(?:\s+-[cC]\s+\S+|\s+--\S+)*\s+`
const GIT_OUTCOMES: readonly (readonly [GitOutcome, RegExp, RegExp])[] = [
  ['commit', new RegExp(`${GIT}commit(?![-\\w])`), /\s--dry-run\b/],
  ['push', new RegExp(`${GIT}push(?![-\\w])`), /\s(?:--dry-run|-n|--delete|-d)(?=\s|$)/],
  ['open', /\bgh\s+pr\s+create\b/, /\s--dry-run\b/],
  // `--auto` only schedules the merge.
  ['merge', /\bgh\s+pr\s+merge\b/, /\s--(?:auto|disable-auto)\b/],
]
/** Commands that mention another command as text. */
const QUOTING = /^\s*(?:echo|printf|rg|grep|ag|cat|sed|awk|man|which)\b/

function gitOutcomes(command: string, output: string): readonly GitOutcome[] {
  // Still running: how it ends is not recorded here.
  if (/^Command (?:is )?running in (?:the )?background\b/m.test(output)) return []
  // Quoted text is an argument (a commit message, a PR body), except a quoted
  // command substitution such as url="$(gh pr create)".
  const plain = withoutShellText(command).replace(/\\\r?\n/g, ' ').replace(/"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g,
    token => /^"\$\((?!\s*cat\b)/.test(token) ? ` ${token.slice(3, -2)} ` : '""')
  const found: GitOutcome[] = []
  for (const statement of plain.split(/\|\||&&|[;\n|]/)) {
    if (QUOTING.test(statement) || /\s(?:--help|-h)(?=\s|$)/.test(statement)) continue
    for (const [outcome, does, except] of GIT_OUTCOMES) {
      if (!does.test(statement) || except.test(statement)) continue
      // A later command in the same call can hide git's own refusal.
      if (outcome === 'commit' && /^(?:nothing to commit|nothing added to commit|no changes added to commit|Aborting commit)/m.test(output)) continue
      if (/^fatal: /m.test(output) || outcome === 'push' && /\[(?:remote )?rejected\]|^error: failed to push/m.test(output)) continue
      found.push(outcome)
    }
  }
  return found
}

function gitWords(outcomes: ReadonlyMap<GitOutcome, number>): string | null {
  const opened = outcomes.get('open') ?? 0, merged = outcomes.get('merge') ?? 0
  const prs = (n: number) => n === 1 ? 'a PR' : `${n} PRs`
  if (opened && opened === merged) return `Opened and merged ${prs(opened)}`
  if (opened && merged) return `Opened ${prs(opened)} and merged ${merged}`
  if (opened) return `Opened ${prs(opened)}`
  if (merged) return `Merged ${prs(merged)}`
  if (outcomes.has('commit')) return outcomes.has('push') ? 'Committed and pushed' : 'Committed'
  return outcomes.has('push') ? 'Pushed' : null
}

const command = (kinds: readonly CodeModeCommandKind[]): FocusedGistIcon => ({ kind: 'command', icon: commandIconForKinds(kinds) })
const glyph = (family: keyof typeof FAMILY_STYLE): FocusedGistIcon => ({ kind: 'glyph', mark: FAMILY_STYLE[family].mark, markClass: FAMILY_STYLE[family].color })
const count = (n: number, one: string, many: string) => n === 1 ? one : `${n} ${many}`

/** What the turn was when nothing in it stands out: reading, searching, running things. */
function plainWork(calls: readonly RecordedCall[], summary: FocusedSummary): FocusedGistItem | null {
  const kinds = new Set(calls.flatMap(({ call, ran, completed }) =>
    completed || ran && deriveToolFamily(call.name) === 'bash' ? classifyCodeModeCommandIcon([call]).kinds : []))
  const shell = calls.some(({ call, ran }) => ran && deriveToolFamily(call.name) === 'bash')
  const parts: [CodeModeCommandKind, string][] = []
  if (kinds.has('read')) parts.push(['read', 'read'])
  if (kinds.has('search')) parts.push(['search', 'searched'])
  if (shell && (kinds.has('bash') || kinds.has('web') || kinds.has('git') && parts.length)) parts.push(['bash', 'ran commands'])
  if (!parts.length && shell && kinds.has('git')) parts.push(['git', 'used git'])
  if (!parts.length) return null
  const only = parts.length === 1 ? parts[0]![0] : null
  const words = only === 'read' && !shell && summary.readPaths.length ? `read ${count(summary.readPaths.length, 'a file', 'files')}`
    : only === 'bash' ? `ran ${count(summary.commands, 'a command', 'commands')}`
    : parts.map(([, word]) => word).join(', ').replace(/, ([^,]*)$/, ' and $1')
  return { key: 'work', icon: command(parts.map(([kind]) => kind)), text: capitalize(words) }
}

/** Only for settled turns: it reads every recorded command. */
export function focusedGist(rows: readonly NestedTranscriptRow[], summary: FocusedSummary): readonly FocusedGistItem[] {
  const tools = rows.filter((row): row is NestedToolUseRow => row.kind === 'tool-use' && !isPeerSpeechCall(row.toolName))
  const calls = tools.flatMap(row => recordedCalls(row))
  const git = new Map<GitOutcome, number>()
  const agents: { id: string | null; name: string }[] = []
  const skills = new Set<string>(), services = new Set<string>()
  let tested = false, images = 0, browser = false, computer = false, web = false, questions = 0
  let messages = rows.filter(row => row.kind === 'tool-use' && row.status === 'success' && isPeerSpeechCall(row.toolName)).length
  let sessions = 0, moved = false
  for (const { call, row, ran, completed, output } of calls) {
    if (!ran) continue
    const input = codeModeInput(call)
    const family = deriveToolFamily(call.name)
    if (family === 'bash') {
      if (typeof input.command !== 'string' || call.inputOmission) continue
      if (classifyCodeModeCommandIcon([call]).kinds.includes('test')) tested = true
      if (completed && input.run_in_background !== true) for (const outcome of gitOutcomes(input.command, output)) git.set(outcome, (git.get(outcome) ?? 0) + 1)
      continue
    }
    if (!completed) continue
    const email = getEmailToolIdentity(call.name)
    if (isSessionBrowserTool(call.name)) browser = true
    else if (email) services.add(email.provider === 'gmail' ? 'Gmail' : 'Outlook')
    else if (call.name === 'AskUserQuestion') questions++
    else if (call.name === 'SendMessage' || call.name === 'Announce') messages++
    else if (call.name === 'CreatePeer') sessions++
    else if (call.name === 'JumpToProject' || call.name === 'JumpWorkspace') moved = true
    else if (family === 'mcp') services.add(call.name.split('__')[1] || call.name)
    else if (family === 'agent') {
      const identity = row ? deriveAgentDisplayVocabulary(agentToolSourceOf(row)).identity : null
      const agent = { id: identity?.id ?? null, name: identity?.name ?? '' }
      // Resuming a worker is not a second one.
      if (agent.id === null || !agents.some(({ id }) => id === agent.id)) agents.push(agent)
    } else if (family === 'skill') skills.add(String(input.skill ?? input.command ?? ''))
    else if (family === 'imagegen') images++
    else if (family === 'computer') computer = true
    else if (family === 'web') web = true
  }
  // Listed in the order work usually happens; `rank` decides who stays past the limit.
  const items: (FocusedGistItem & { rank: number })[] = []
  const add = (rank: number, key: string, icon: FocusedGistIcon | null, text: string) => { items.push({ rank, key, icon, text }) }
  const skill = skills.size === 1 ? [...skills][0]!.replace(/^\//, '') : ''
  if (skills.size) add(5, 'skill', glyph('skill'), `Used ${skill || count(skills.size, 'a skill', 'skills')}`)
  const agent = agents[0]
  if (agent) add(1, 'agent', agent.name ? { kind: 'face', ...agent } : glyph('agent'),
    `Asked ${agents.length === 1 && agent.name ? agent.name : count(agents.length, 'an agent', 'agents')}`)
  if (images) add(2, 'image', glyph('imagegen'), `Made ${count(images, 'an image', 'images')}`)
  const changed = netChangedFiles(rows).length
  if (changed) add(3, 'edit', command(['edit']), `Edited ${count(changed, 'a file', 'files')}`)
  if (tested) add(4, 'test', command(['test']), 'Ran tests')
  const gitText = gitWords(git)
  if (gitText) add(0, 'git', command(['git']), gitText)
  if (browser) add(6, 'browser', command(['web']), 'Used the browser')
  if (computer) add(6, 'computer', glyph('computer'), 'Used the computer')
  if (web) add(7, 'web', command(['web']), 'Checked the web')
  if (services.size) add(7, 'service', glyph('mcp'), `Used ${services.size === 1 ? [...services][0] : `${services.size} services`}`)
  if (questions) add(8, 'question', { kind: 'glyph', mark: '?', markClass: 'text-accent' }, `Asked ${count(questions, 'a question', 'questions')}`)
  const plain = plainWork(calls, summary)
  if (sessions) add(8, 'session', glyph('agent-control'), `Started ${count(sessions, 'a session', 'sessions')}`)
  // The transcript shows these two on their own; they only name a turn that did nothing else.
  const quiet = items.length === 0 && plain === null
  if (quiet && messages) add(9, 'message', glyph('agent-control'), `Sent ${count(messages, 'a message', 'messages')}`)
  if (quiet && moved) add(9, 'moved', null, 'Switched project')
  // Items this minor would otherwise stand for the whole turn.
  if (plain && items.every(item => item.rank >= 5)) items.unshift({ rank: 4, ...plain })
  if (items.length) {
    const kept = new Set([...items].sort((a, b) => a.rank - b.rank).slice(0, MAX_ITEMS))
    return items.filter(item => kept.has(item)).map(({ key, icon, text }) => ({ key, icon, text }))
  }
  // The line already names what was refused, stopped or still running.
  if (summary.notRunCount || summary.stoppedCount || summary.detachedScriptStatus) return []
  if (!tools.length && rows.some(row => row.kind === 'thinking' || row.kind === 'redacted-thinking')) return [{ key: 'other', icon: null, text: 'Thought' }]
  // Failures and refusals inside a finished turn are told on their own steps.
  if (calls.every(call => !call.completed)) return [{ key: 'other', icon: null, text: 'Worked' }]
  if (tools.every(row => row.toolName === 'REPL')) return [{ key: 'other', icon: command([]), text: `Ran ${count(tools.length, 'a script', 'scripts')}` }]
  return [{ key: 'other', icon: null, text: `Ran ${count(tools.length, 'a step', 'steps')}` }]
}

function capitalize(text: string): string { return text.charAt(0).toUpperCase() + text.slice(1) }
