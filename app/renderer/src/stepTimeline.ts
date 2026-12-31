/**
 * What one step did, one line each, in the order the calls started. Pure data,
 * no JSX.
 *
 * Reading, editing and running keep their places: a file read before it was
 * edited is listed before the edit. Edits to one file with nothing else between
 * them are one line, showing the change they came to.
 */
import { userRejection } from './askUserQuestionTranscript.js'
import { visibleAutoModeReason } from './autoModeReview.js'
import { codeModeForRow, type CodeModeCall, type CodeModeEnvelope } from './codeMode.js'
import { codeModeChildView } from './codeModeChildView.js'
import { codeModeChildIsReviewing, codeModeLiveView } from './codeModeLiveView.js'
import { codeModeStepChildren, codeModeStepStatus } from './codeModeSteps.js'
import { isSessionBrowserTool } from './browserToolPresentation.js'
import { shellLooks, shellVerdict, shortShellCommand, type ShellLook, type ShellVerdict } from './focusedShell.js'
import { isMemoryRecall } from './memoryRecall.js'
import { savedOutputOf } from './focusedLineText.js'
import { createdFileDiff, netFileDiff } from './netFileDiff.js'
import { countDiff, selectToolDiffs } from './toolDiffs.js'
import type { NestedToolUseRow, NestedTranscriptRow, ToolDiffProjection } from './transcriptProjector.js'
import { patchFilePaths, toolCardFilePath } from './transcriptToolTarget.js'

export type StepLineState = 'done' | 'running' | 'reviewing' | 'background' | 'blocked' | 'declined' | 'not-run' | 'stopped' | 'unknown' | 'failed'

type LineBase = {
  /** The first call's id, so an opened line stays open while its Script settles. */
  key: string
  state: StepLineState
  row: NestedToolUseRow
  /** Why it was refused or failed, when the record says. */
  reason: string | null
}
export type CommandLine = LineBase & { kind: 'command'; command: string; short: string; verdict: ShellVerdict; savedOutput: CodeModeCall['savedOutput'] }
export type FileLine = LineBase & {
  kind: 'file'
  path: string
  created: boolean
  deleted: boolean
  /** Null when the edits were recorded without their lines. */
  diff: ToolDiffProjection | null
  additions: number
  deletions: number
}
export type LookLine = LineBase & Omit<ShellLook, 'output'> & {
  kind: 'look'
  /** This read or search's own output; null opens the whole call's output. */
  output: string | null
}
/** A call with its own surface: agents, web, images, questions and so on. */
export type RowLine = LineBase & { kind: 'row' }
export type StepLine = CommandLine | FileLine | LookLine | RowLine

type SourceCall = { call: CodeModeCall | null; row: NestedToolUseRow; status: string | undefined; error?: string }

const BACKGROUND = /^Command (?:is )?running in (?:the )?background\b/m

function stateOf({ row, status }: SourceCall): StepLineState {
  if (status === 'blocked') return 'blocked'
  if (status === 'not-run' || status === 'skipped') return 'not-run'
  if (status === 'cancelled') return 'stopped'
  if (status === 'unknown') return 'unknown'
  if (status === 'running') return codeModeChildIsReviewing(row) ? 'reviewing' : 'running'
  return status === 'failed' ? 'failed' : 'done'
}

/** The calls a row stands for: a Script's own, in start order, or the row itself. */
function callsOf(row: NestedToolUseRow, cell: CodeModeEnvelope | undefined): SourceCall[] {
  if (row.toolName !== 'REPL') {
    const status = row.status === 'pending' ? 'running' : row.status === 'cancelled' ? 'cancelled'
      : row.status === 'error' ? row.autoModeReview?.outcome === 'blocked' ? 'blocked' : 'failed' : undefined
    return [{ call: null, row, status }]
  }
  const children = codeModeStepChildren(row, cell?.generation)
  const calls = (cell?.calls ?? []).map((call): SourceCall => {
    const child = children.get(call.toolUseId)
    return { call, row: codeModeChildView(row, call, child), status: codeModeStepStatus(call, child), error: call.error }
  })
  // A restored child can lack its entry in the Script's own record.
  const known = new Set(calls.map(({ row }) => row.toolUseId))
  for (const child of row.children) {
    if (child.kind === 'tool-use' && !known.has(child.toolUseId) && !(cell && child.codeMode?.cellId === row.toolUseId)) calls.push(...callsOf(child, undefined))
  }
  return calls
}

const readRange = (input: Record<string, unknown>): string | null => {
  const offset = typeof input.offset === 'number' ? Math.max(1, Math.trunc(input.offset)) : null
  const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.trunc(input.limit) : null
  if (offset === null && limit === null) return null
  const from = offset ?? 1
  return limit === null ? 'from ' + from : limit === 1 ? String(from) : from + '–' + (from + limit - 1)
}

type Edit = { path: string; diff: ToolDiffProjection | null }

/** Every file one edit call changed. An unsuccessful call can still have changed some. */
function editsOf({ row, status }: SourceCall): Edit[] {
  const diffs = selectToolDiffs(row.result)
  if (diffs.length) return diffs.map(diff => ({ path: diff.filePath, diff: diff.hunks.length || diff.operation === 'delete' ? diff : null }))
  if (status !== undefined) return []
  const path = toolCardFilePath(row)
  const { content } = row.input
  if (path && row.toolFamily === 'write' && typeof content === 'string' && row.result?.content.startsWith('File created successfully at: ')) {
    return [{ path, diff: createdFileDiff(path, content) }]
  }
  return (path ? [path] : patchFilePaths(row)).map(path => ({ path, diff: null }))
}

function fileLine(key: string, row: NestedToolUseRow, edits: readonly Edit[]): FileLine {
  const diffs = edits.flatMap(({ diff }) => diff ? [diff] : [])
  const known = diffs.length === edits.length
  // Edits that do not line up are listed one after another, with their own totals.
  const diff = !known ? null : netFileDiff(diffs) ??
    { filePath: diffs.at(-1)!.filePath, hunks: diffs.flatMap(({ hunks }) => hunks) }
  const counts = diff ? countDiff(diff) : { adds: 0, dels: 0 }
  return { kind: 'file', key, row, state: 'done', reason: null, path: edits.at(-1)!.path, diff,
    created: diffs[0]?.operation === 'add', deleted: diffs.at(-1)?.operation === 'delete', additions: counts.adds, deletions: counts.dels }
}

const linesByRow = new WeakMap<NestedToolUseRow, readonly StepLine[]>()

export function focusedStepLines(row: NestedToolUseRow): readonly StepLine[] {
  const cached = linesByRow.get(row)
  if (cached) return cached
  const cell = codeModeLiveView(row)
  const lines: StepLine[] = []
  /** Files edited since anything else ran, with the line each one is on. */
  let open = new Map<string, { index: number; edits: Edit[] }>()
  for (const source of callsOf(row, cell)) {
    const { call, row: child } = source
    const declined = child.autoModeReview?.outcome === 'blocked' ? null : userRejection(source.error) ?? (child.result?.isError ? userRejection(child.result.content) : null)
    const state = declined ? 'declined' : stateOf(source)
    const reason = declined ? declined.said : visibleAutoModeReason(child.autoModeReview) ?? source.error ?? (state === 'failed' ? child.result?.content || null : null)
    const base = { key: child.toolUseId, row: child, state, reason }
    if (child.toolFamily === 'edit' || child.toolFamily === 'write') {
      const edits = editsOf(source)
      for (const edit of edits) {
        const previous = open.get(edit.path)
        if (previous) {
          previous.edits.push(edit)
          lines[previous.index] = fileLine(lines[previous.index]!.key, lines[previous.index]!.row, previous.edits)
        } else {
          open.set(edit.path, { index: lines.length, edits: [edit] })
          lines.push(fileLine(edits.length > 1 ? child.toolUseId + ':file:' + edit.path : child.toolUseId, child, [edit]))
        }
      }
      if (!edits.length || state !== 'done') {
        const path = toolCardFilePath(child) ?? patchFilePaths(child).join(', ')
        lines.push({ ...base, kind: 'file', key: edits.length ? child.toolUseId + ':outcome' : child.toolUseId, path, created: false, deleted: false, diff: null, additions: 0, deletions: 0 })
        open = new Map()
      }
      continue
    }
    open = new Map()
    if (child.toolFamily === 'bash' && typeof child.input.command === 'string' && !child.codeModeInputOmitted) {
      const { command } = child.input
      const content = child.result?.content ?? ''
      const looks = state === 'done' && !child.input.run_in_background && !BACKGROUND.test(content)
        ? shellLooks(command, call?.savedOutput || savedOutputOf(content) ? null : content) : state === 'running' ? shellLooks(command, null) : null
      if (looks) {
        for (const [index, look] of looks.entries()) lines.push({ ...base, ...look, kind: 'look', key: index ? child.toolUseId + ':' + index : child.toolUseId })
        continue
      }
      const background = state === 'done' && (child.input.run_in_background === true || BACKGROUND.test(content))
      lines.push({ ...base, kind: 'command', state: background ? 'background' : state, command, short: shortShellCommand(command), savedOutput: call?.savedOutput,
        verdict: state === 'done' && !background || state === 'failed' ? shellVerdict(command, { isError: state === 'failed', content }) : { tone: null, text: null } })
      continue
    }
    if (child.toolName === 'Read' && !isMemoryRecall(child) && !child.result?.images?.length) {
      const path = toolCardFilePath(child)
      if (path) { lines.push({ ...base, kind: 'look', verb: 'Read', target: path, where: [], range: readRange(child.input), output: null }); continue }
    }
    if (child.toolFamily === 'grep' && typeof child.input.pattern === 'string') {
      const where = typeof child.input.path === 'string' && child.input.path ? [child.input.path] : []
      lines.push({ ...base, kind: 'look', verb: child.toolName === 'Glob' ? 'Listed' : 'Searched', target: child.input.pattern, where, range: null, output: null })
      continue
    }
    lines.push({ ...base, kind: 'row' })
  }
  // The host saw changes that no recorded edit shows.
  for (const file of cell?.changedFiles ?? []) {
    if (lines.some(line => line.kind === 'file' && samePath(line.path, file.path))) continue
    lines.push({ kind: 'file', key: row.toolUseId + ':changed:' + file.path, row, state: 'done', reason: null, path: file.path, created: false, deleted: false, diff: null,
      additions: file.additions ?? 0, deletions: file.deletions ?? 0 })
  }
  linesByRow.set(row, lines)
  return lines
}

/** macOS reports one scratch file under both names. */
const realPath = (path: string) => path.replace(/^\/private(?=\/(?:tmp|var)\/)/, '')

/** A patch header is relative and a diff path absolute. */
function samePath(left: string, right: string): boolean {
  const a = realPath(left), b = realPath(right)
  return a === b || a.endsWith('/' + b) || b.endsWith('/' + a)
}

export type ScriptEnding = { label: string; reason: string | null; tone: 'bad' | null }

/** How a Script itself ended, which its calls cannot tell: its own code can fail after every call worked. */
export function scriptEnding(row: NestedToolUseRow, lines: readonly StepLine[]): ScriptEnding | null {
  const cell = codeModeForRow(row)
  const status = cell?.status ?? (row.status === 'cancelled' ? 'cancelled' : row.status === 'error' ? 'failed' : undefined)
  if (status === undefined || status === 'completed' || status === 'running' || status === 'blocked') return null
  const files = lines.filter(line => line.kind === 'file' && line.state === 'done').length
  const after = files ? ' after changing ' + files + (files === 1 ? ' file' : ' files') : ''
  const error = cell?.error ?? (row.status === 'error' ? row.result?.content ?? null : null)
  // The call that failed already says why, on its own line.
  const told = !!error && lines.some(line => line.reason !== null && error.includes(line.reason.slice(0, 200)))
  const reason = error && !told ? (cell?.line ? 'Line ' + cell.line + ': ' : '') + error : null
  switch (status) {
    case 'cancelled': return { label: 'Stopped' + after, reason: null, tone: null }
    case 'yielded': return { label: 'Paused' + after, reason, tone: null }
    case 'unknown': return { label: 'Outcome unknown', reason: null, tone: null }
    default: return { label: (files ? 'Stopped partway' : 'Script failed') + after, reason, tone: 'bad' }
  }
}

export const REFUSED: ReadonlySet<StepLineState> = new Set(['blocked', 'declined', 'not-run'])

/** What went wrong inside a step, for its title once the lines are out of sight. */
export function stepProblems(lines: readonly StepLine[]): string[] {
  const count = (test: (line: StepLine) => boolean) => new Set(lines.filter(test).map(line => line.row.toolUseId)).size
  const failed = count(line => line.state === 'failed' || line.kind === 'command' && line.verdict.tone === 'bad')
  const blocked = count(line => line.state === 'blocked'), declined = count(line => line.state === 'declined')
  return [failed ? failed + ' failed' : '', blocked ? blocked + ' blocked' : '', declined ? declined + ' declined' : ''].filter(Boolean)
}

const MAX_NAMES = 2
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const listed = (names: readonly string[]) => {
  const unique = [...new Set(names)]
  return unique.length > MAX_NAMES ? unique.slice(0, MAX_NAMES).join(', ') + ' and ' + (unique.length - MAX_NAMES) + ' more' : unique.join(' and ')
}

/** A Script without a description is named from what it recorded. */
export function scriptTitle(row: NestedToolUseRow, lines: readonly StepLine[]): string {
  const given = codeModeLiveView(row)?.description ?? row.input.description
  if (typeof given === 'string' && given.trim() && given.trim() !== 'Script') return given.trim()
  const changed = lines.filter((line): line is FileLine => line.kind === 'file' && !!line.path)
  const edited = changed.filter(line => line.state === 'done')
  if (edited.length) return 'Edited ' + listed(edited.map(line => fileName(line.path)))
  const commands = lines.filter((line): line is CommandLine => line.kind === 'command')
  const command = commands.find(line => !REFUSED.has(line.state))
  if (command) return 'Ran ' + command.short.split('\n')[0]
  // Nothing went through, so the title says only what was asked for.
  if (changed.length) return 'Edit ' + listed(changed.map(line => fileName(line.path)))
  if (commands.length) return commands[0]!.short.split('\n')[0]!
  const look = (verb: ShellLook['verb']) => lines.flatMap(line => line.kind === 'look' && line.verb === verb ? [line.target] : [])
  const reads = look('Read'), searches = look('Searched')
  if (reads.length) return 'Read ' + listed(reads.map(fileName))
  if (searches.length) return 'Searched for ' + listed(searches)
  return lines.length ? 'Ran a script' : 'Worked on saved values'
}

const SCRATCH_PATH = /^(?:\/private)?\/(?:tmp|var\/folders)\//
export type NetChangedFile = { path: string; diff: ToolDiffProjection | null; additions: number; deletions: number; created: boolean; deleted: boolean; row: NestedToolUseRow }

const netByRows = new WeakMap<readonly NestedTranscriptRow[], readonly NetChangedFile[]>()

/** What a stretch of work left changed. A file edited and put back is not in it. */
export function netChangedFiles(rows: readonly NestedTranscriptRow[]): readonly NetChangedFile[] {
  const cached = netByRows.get(rows)
  if (cached) return cached
  const byPath = new Map<string, { row: NestedToolUseRow; edits: Edit[]; counted: { additions: number; deletions: number } }>()
  for (const row of rows) {
    if (row.kind !== 'tool-use' || isSessionBrowserTool(row.toolName)) continue
    for (const line of focusedStepLines(row)) {
      if (line.kind !== 'file' || line.state !== 'done' || !line.path) continue
      const path = realPath(line.path)
      const key = [...byPath.keys()].find(known => samePath(known, path)) ?? path
      const entry = byPath.get(key) ?? { row, edits: [], counted: { additions: 0, deletions: 0 } }
      entry.edits.push({ path, diff: line.diff })
      entry.counted.additions += line.additions
      entry.counted.deletions += line.deletions
      byPath.set(key.length >= path.length ? key : path, entry)
      if (key !== path && path.length > key.length) byPath.delete(key)
    }
  }
  const files = [...byPath].flatMap(([path, { row, edits, counted }]): NetChangedFile[] => {
    const { diff, additions, deletions, created, deleted } = fileLine(path, row, edits)
    if (!diff) return [{ path, diff, created, deleted, row, ...counted }]
    // Created and deleted again leaves nothing.
    return diff.hunks.length || created !== deleted ? [{ path, diff, additions, deletions, created, deleted, row }] : []
  })
  // Scratch files beside real ones are not what the work changed.
  const lasting = files.filter(file => !SCRATCH_PATH.test(file.path))
  const result = lasting.length ? lasting : files
  netByRows.set(rows, result)
  return result
}

