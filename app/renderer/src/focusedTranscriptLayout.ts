import { backgroundAgentState, focusedCallLine, isDeclinedQuestion, type FocusedCallContext, type FocusedCallLine } from './focusedCallText.js'
import { isPeerSpeechCall } from './peerSurfaces.js'
import type { NestedToolUseRow, NestedTranscriptRow, ToolFamily } from './transcriptProjector.js'
import { deriveToolFamily } from './transcriptProjector.js'
import { bashResultHasExit, codeModeCallCompleted, codeModeCallExecuted, codeModeForRow, codeModeInput, type CodeModeEnvelope } from './codeMode.js'
import { codeModeChildView } from './codeModeChildView.js'
import { codeModeLiveView, codeModeReviewingChild } from './codeModeLiveView.js'
import { codeModeStepAutoDenied, codeModeStepChildren, codeModeStepStatus } from './codeModeSteps.js'
import { patchFilePaths, toolCardFilePath } from './transcriptToolTarget.js'
import { countDiff, countWrittenLines, selectToolDiffs } from './toolDiffs.js'
import { isMemoryRecall } from './memoryRecall.js'
import { isSessionBrowserTool } from './browserToolPresentation.js'

const SCRATCH_PATH = /^\/(?:tmp|var\/folders)\//

/** Lines each finished edit added and removed, summed per file. Not a net diff: a line edited twice counts twice. */
export type FocusedChangedFile = {
  path: string
  additions: number
  deletions: number
  /** The top-level row that changed it, which knows the folder a relative path belongs to. */
  rowId: string
}

export type FocusedSummary = {
  readPaths: readonly string[]
  /** Includes files a failed edit was for. */
  editedPaths: readonly string[]
  changedFiles: readonly FocusedChangedFile[]
  searchedPatterns: readonly string[]
  commands: number
  otherFamilies: Readonly<Partial<Record<ToolFamily, number>>>
  toolCalls: number
  additions: number
  deletions: number
  hasErrors: boolean
  /** Top-level rows that failed; zero when only the turn's result reported an error. */
  errorCount: number
  /** Top-level calls the user or a stop cancelled; not failures. */
  stoppedCount: number
  /** Calls refused by permissions, including Script children; not failures. */
  blockedCount: number
  /** Submitted Script children that never reached dispatch after a covering refusal. */
  notRunCount: number
  /** At least one Script has an actual Auto Mode denial, not only queued receipts. */
  scriptAutoDenied: boolean
  detachedScriptStatus: string
  summary: string
  /** The same counts as `summary` in a short `verb n · verb n` form for the turn head. */
  compact: string
  /** The first call still pending, with its Focus target, for naming what a stopped turn was doing. */
  activeCall: { toolUseId: string; target: string } | null
}
export type FocusedSegment = {
  kind: 'update' | 'reasoning' | 'stretch' | 'speech' | 'recall' | 'image' | 'browser'
  id: string
  rows: readonly NestedTranscriptRow[]
} & FocusedSummary
export type FocusedTurnItem = {
  kind: 'focused-turn'
  id: string
  rows: readonly NestedTranscriptRow[]
  segments: readonly FocusedSegment[]
  live: boolean
  completed: boolean
  /** An answer for this turn has begun outside the work, so nothing inside it is still the newest output. */
  answering: boolean
  durationMs: number | null
} & FocusedSummary
/** What a finished turn changed, shown after its answer. */
export type FocusedFilesItem = { kind: 'focused-files'; id: string; sessionId: string; files: readonly FocusedChangedFile[] }
export type FocusedTranscriptItem = { kind: 'rows'; rows: readonly NestedTranscriptRow[] } | FocusedTurnItem | FocusedFilesItem

/**
 * A finished generated image is a result for the reader, like the answer, so it
 * remains visible when tool work folds. It still counts toward the summary.
 */
export function isFocusedDeliverable(row: NestedTranscriptRow): boolean {
  return row.kind === 'tool-use' && row.status === 'success' &&
    row.toolFamily === 'imagegen' && row.result?.generatedImage !== undefined
}

/** The newest screenshot a stretch's computer steps returned, for its closed line. */
export function latestComputerScreenshot(rows: readonly NestedTranscriptRow[]): { mediaType: string; data: string } | null {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!
    const image = row.kind === 'tool-use' && row.toolFamily === 'computer' ? row.result?.images?.at(-1) : undefined
    if (image) return image
  }
  return null
}

const runningDetachedScript = (cell: CodeModeEnvelope | undefined): boolean =>
  cell?.status === 'running' && !!cell.taskId

/** A single settled or detached call uses its own line instead of a count. */
export function focusedNamedCall(rows: readonly NestedTranscriptRow[], ctx: Omit<FocusedCallContext, 'signalled'>): { line: FocusedCallLine; toolUseId: string } | null {
  const calls = rows.filter(row => row.kind === 'tool-use')
  const call = calls[0]
  if (calls.length !== 1 || call?.kind !== 'tool-use' ||
      call.status === 'pending' && !runningDetachedScript(codeModeForRow(call))) return null
  return { line: focusedCallLine(call, { ...ctx, signalled: false }), toolUseId: call.toolUseId }
}

const isBlocked = (row: NestedToolUseRow) => row.status === 'error' && row.autoModeReview?.outcome === 'blocked'

function rowHasError(row: NestedTranscriptRow): boolean {
  if (row.kind === 'tool-use' && (isPeerSpeechCall(row.toolName) || isDeclinedQuestion(row))) return false
  return (row.kind === 'tool-use' && row.status !== 'cancelled' && !isBlocked(row) &&
      (row.status === 'error' || row.result?.isError === true || backgroundAgentState(row) === 'failed')) ||
    (row.kind === 'result' && row.isError) ||
    (row.kind === 'system-notice' && row.noticeType === 'provider_error') ||
    row.children.some(rowHasError)
}

const createdLines = new WeakMap<NestedToolUseRow, number | null>()
/** A created file can lack a diff, so its lines come from what was written. */
function createdLineCount(row: NestedToolUseRow): number | null {
  if (row.status !== 'success' || row.toolFamily !== 'write' || selectToolDiffs(row.result).some(diff => diff.hunks.length)) return null
  const cached = createdLines.get(row)
  if (cached !== undefined) return cached
  const { content } = row.input
  const count = typeof content === 'string' && row.result?.isError === false &&
    row.result.content.startsWith('File created successfully at: ') ? countWrittenLines(content) : null
  createdLines.set(row, count)
  return count
}

/** Recover missing Script totals when the child results cover every changed file. */
function scriptTotals(row: NestedToolUseRow, cell: CodeModeEnvelope): ReadonlyMap<string, { adds: number; dels: number }> | null {
  const counted = new Map<string, { adds: number; dels: number }>()
  const add = (path: string, adds: number, dels: number) => {
    const file = counted.get(path)
    counted.set(path, { adds: (file?.adds ?? 0) + adds, dels: (file?.dels ?? 0) + dels })
  }
  const children = new Map<string, NestedToolUseRow>()
  for (const child of row.children) {
    if (child.kind !== 'tool-use' || child.sessionId !== row.sessionId) continue
    if (child.codeMode && (child.codeMode.cellId !== cell.cellId || child.codeMode.generation !== cell.generation)) continue
    children.set(child.toolUseId, child)
  }
  for (const call of cell.calls) {
    if (call.name !== 'Write' && call.name !== 'Edit' && call.name !== 'apply_patch' && call.name !== 'NotebookEdit') continue
    if (!codeModeCallCompleted(call)) continue
    const child = codeModeChildView(row, call, children.get(call.toolUseId))
    if (child.status !== 'success') return null
    const diffs = selectToolDiffs(child.result)
    if (!diffs.length) {
      const created = createdLineCount(child)
      const path = toolCardFilePath(child)
      if (created === null || !path) return null
      add(path, created, 0)
      continue
    }
    for (const diff of diffs) {
      // An empty hunk list also represents an unavailable diff.
      if (!diff.hunks.length) return null
      const counts = countDiff(diff)
      add(diff.filePath, counts.adds, counts.dels)
    }
  }
  return cell.changedFiles.every(file => counted.has(file.path) || [...counted.keys()].some(path =>
    !file.path.startsWith('/') && path.endsWith(`/${file.path}`) ||
    !path.startsWith('/') && file.path.endsWith(`/${path}`))) ? counted : null
}

/** Only top-level calls contribute counts; their original nested rows remain reachable. */
export function summarizeFocusedWork(rows: readonly NestedTranscriptRow[]): FocusedSummary {
  const reads = new Set<string>(), edits = new Set<string>(), searches = new Set<string>()
  const files = new Map<string, FocusedChangedFile>()
  const changed = (recorded: string, adds: number, dels: number, rowId: string) => {
    // macOS reports one scratch file under both names.
    const path = recorded.replace(/^\/private(?=\/(?:tmp|var)\/)/, '')
    const file = files.get(path)
    files.set(path, { path, additions: (file?.additions ?? 0) + adds, deletions: (file?.deletions ?? 0) + dels, rowId })
  }
  const other: Partial<Record<ToolFamily, number>> = {}
  let commands = 0, toolCalls = 0, additions = 0, deletions = 0, errorCount = 0, stoppedCount = 0, blockedCount = 0, notRunCount = 0, questions = 0, recalls = 0
  let browserCalls = 0, browserFailures = 0
  let hasTools = false, runningScripts = 0, reviewingScripts = 0, unknownScripts = 0
  let scriptAutoDenied = false
  let activeCall: FocusedSummary['activeCall'] = null
  const failedEditFamilies = new Set<ToolFamily>(), attemptedEdits = new Set<string>(), attemptedReads = new Set<string>()
  let readAttemptFailed = false
  for (const row of rows) {
    const hasError = rowHasError(row)
    if (hasError) errorCount++
    if (row.kind !== 'tool-use' || isPeerSpeechCall(row.toolName)) continue
    hasTools = true
    const cell = codeModeLiveView(row)
    if ((cell && cell.cellId === row.toolUseId) || row.toolName === 'REPL') {
      const calls = cell?.calls ?? []
      if (runningDetachedScript(cell)) {
        if (codeModeReviewingChild(row)) reviewingScripts++
        else runningScripts++
      } else if (cell?.status === 'unknown') unknownScripts++
      else if (row.status === 'pending' && activeCall === null) activeCall = { toolUseId: row.toolUseId, target: cell?.description ?? (typeof row.input.description === 'string' ? row.input.description : 'Script') }
      let innerErrors = 0, innerBlocked = 0, innerStopped = 0
      const children = calls.length > 0 ? codeModeStepChildren(row, cell?.generation) : undefined
      scriptAutoDenied ||= isBlocked(row)
      for (const call of calls) {
        const child = children?.get(call.toolUseId)
        const status = codeModeStepStatus(call, child)
        if (status === 'not-run') notRunCount++
        else if (status === 'blocked') {
          innerBlocked++
          scriptAutoDenied ||= codeModeStepAutoDenied(call, child)
        }
        else if (status === 'cancelled') innerStopped++
        else if (status !== 'unknown' && status !== 'skipped' && (call.error || status === 'failed')) innerErrors++
        if (status !== 'not-run' && status !== 'blocked' && status !== 'skipped' &&
          codeModeCallExecuted(call, child?.result?.isError ? child.result.content : undefined)) {
          toolCalls++
          if (call.name === 'Bash') commands++
        }
        const input = codeModeInput(call)
        const path = input.file_path ?? input.path
        if (status === 'failed' && deriveToolFamily(call.name) === 'read') {
          readAttemptFailed = true
          if (typeof path === 'string') attemptedReads.add(path)
        }
        if (status === 'failed' && !selectToolDiffs(child?.result).length) {
          const family = deriveToolFamily(call.name)
          if (family === 'edit' || family === 'write') {
            failedEditFamilies.add(family)
            if (typeof path === 'string') attemptedEdits.add(path)
          }
        }
        if (!codeModeCallCompleted(call) || status === 'failed' || status === 'blocked') continue
        if (call.name === 'Read' && typeof path === 'string') reads.add(path)
        else if (call.name === 'Bash') continue
        else if (call.name === 'Grep' && typeof input.pattern === 'string') searches.add(input.pattern)
        else {
          const family = deriveToolFamily(call.name)
          if (family !== 'edit' && family !== 'write' && family !== 'read' && family !== 'grep') other[family] = (other[family] ?? 0) + 1
        }
      }
      const outerBlocked = cell?.status === 'blocked' || isBlocked(row)
      const outerStopped = cell?.status === 'cancelled' || cell?.status === 'yielded' || row.status === 'cancelled'
      // The outer outcome summarizes the same inner work, not another failure.
      if (hasError) errorCount--
      errorCount += Math.max(innerErrors, !outerBlocked && !outerStopped && cell?.status !== 'unknown' &&
        (cell?.status === 'failed' || hasError) ? 1 : 0)
      blockedCount += Math.max(innerBlocked, outerBlocked ? 1 : 0)
      // The step says Paused. A pause at a limit keeps its note on the turn.
      const routinePause = cell?.status === 'yielded' && row.status !== 'cancelled' && !/limit reached/.test(cell.error ?? '')
      stoppedCount += Math.max(innerStopped, outerStopped && !routinePause ? 1 : 0)
      for (const file of cell?.changedFiles ?? []) {
        edits.add(file.path)
        additions += file.additions ?? 0
        deletions += file.deletions ?? 0
        changed(file.path, file.additions ?? 0, file.deletions ?? 0, row.id)
      }
      if (cell?.changedFiles.length && cell.changedFiles.every(file => file.additions === undefined && file.deletions === undefined)) {
        const totals = scriptTotals(row, cell)
        for (const [path, { adds, dels }] of totals ?? []) {
          additions += adds
          deletions += dels
          changed(path, adds, dels, row.id)
        }
      }
      continue
    }
    if (row.status === 'pending') {
      activeCall ??= { toolUseId: row.toolUseId, target: focusedCallLine(row, { signalled: false, cwd: null, tasks: null, turnRows: rows }).target }
      continue
    }
    if (row.status === 'cancelled') { stoppedCount++; continue }
    if (isBlocked(row)) { blockedCount++; continue }
    if (row.toolFamily === 'bash' && row.status === 'error' && !bashResultHasExit(row.result?.content)) continue
    toolCalls++
    if (isSessionBrowserTool(row.toolName)) {
      browserCalls++
      if (hasError) browserFailures++
      continue
    }
    const path = toolCardFilePath(row)
    const diffs = selectToolDiffs(row.result)
    if (row.status === 'error' && row.toolFamily !== 'bash' && !diffs.length && !isDeclinedQuestion(row)) {
      if (row.toolFamily === 'read') {
        readAttemptFailed = true
        if (path) attemptedReads.add(path)
      } else if (row.toolFamily === 'edit' || row.toolFamily === 'write') {
        failedEditFamilies.add(row.toolFamily)
        if (path) attemptedEdits.add(path)
        for (const header of patchFilePaths(row)) attemptedEdits.add(header)
      }
      continue
    }
    const created = createdLineCount(row) ?? 0
    additions += created
    switch (row.toolFamily) {
      case 'read': if (isMemoryRecall(row)) recalls++; else if (path) reads.add(path); break
      case 'edit': case 'write': {
        // Diffs name every file a call changed (added below). Without them, a patch's
        // headers still say which files it was for, as a failed patch has none.
        if (!diffs.length) {
          if (path) { edits.add(path); changed(path, created, 0, row.id) }
          for (const header of patchFilePaths(row)) { edits.add(header); changed(header, 0, 0, row.id) }
        }
        break
      }
      case 'grep': {
        const pattern = row.input.pattern
        if (typeof pattern === 'string') searches.add(pattern)
        break
      }
      case 'bash': commands++; break
      default:
        other[row.toolFamily] = (other[row.toolFamily] ?? 0) + 1
        if (row.toolName === 'AskUserQuestion') questions++
    }
    for (const diff of diffs) {
      edits.add(diff.filePath)
      let adds = 0, dels = 0
      for (const hunk of diff.hunks) for (const line of hunk.lines) {
        if (line.startsWith('+')) adds++
        else if (line.startsWith('-')) dels++
      }
      additions += adds
      deletions += dels
      changed(diff.filePath, adds, dels, row.id)
    }
  }
  // A patch header is relative and a diff path absolute; one file must not count twice.
  for (const edited of [...edits]) {
    if (!edited.startsWith('/') && [...edits].some(other => other.endsWith(`/${edited}`))) edits.delete(edited)
  }
  for (const [path, file] of [...files]) {
    const absolute = path.startsWith('/') ? undefined : [...files.keys()].find(other => other.endsWith(`/${path}`))
    if (absolute === undefined) continue
    files.delete(path)
    changed(absolute, file.additions, file.deletions, files.get(absolute)!.rowId)
  }
  // Scratch files beside real ones are not what the turn changed.
  const lasting = [...files.values()].filter(file => !SCRATCH_PATH.test(file.path))
  // Paths still name what a failed edit was for; only the words stop calling it edited.
  const editedPaths = new Set([...edits, ...attemptedEdits])
  for (const path of [...editedPaths]) {
    if (!path.startsWith('/') && [...editedPaths].some(other => other.endsWith(`/${path}`))) editedPaths.delete(path)
  }
  const parts: string[] = [], compact: string[] = []
  const count = (verb: string, n: number, noun: string) => {
    if (!n) return
    parts.push(`${verb} ${n} ${noun}${n === 1 ? '' : 's'}`)
    compact.push(`${verb} ${n}`)
  }
  count('read', reads.size, 'file'); count('edited', edits.size, 'file')
  if (recalls) {
    parts.push(`recalled ${recalls} ${recalls === 1 ? 'memory' : 'memories'}`)
    compact.push(`recalled ${recalls}`)
  }
  count('searched', searches.size, 'pattern'); count('ran', commands, 'command')
  count('delegated', other.agent ?? 0, 'task')
  if (browserCalls) {
    const failures = browserFailures ? ` (${browserFailures} failed)` : ''
    parts.push(`used the browser ${browserCalls} ${browserCalls === 1 ? 'time' : 'times'}${failures}`)
    compact.push(`browser ${browserCalls}${failures}`)
  }
  // Everything else is a noun; only a lead noun gets its old verb so it still reads as a sentence.
  const nouns: readonly (readonly [number, string, string, string])[] = [
    [other['agent-control'] ?? 0, 'agent message', 'message', 'sent'], [other.web ?? 0, 'web request', 'web', 'made'],
    [other.mcp ?? 0, 'MCP call', 'MCP', 'made'], [other.skill ?? 0, 'skill', 'skill', 'used'],
    [other.imagegen ?? 0, 'image', 'image', 'requested'], [other.notebook ?? 0, 'notebook', 'notebook', 'edited'],
    [other.computer ?? 0, 'computer step', 'computer', 'used'], [other.lsp ?? 0, 'code intelligence request', 'LSP', 'made'],
    [questions, 'question', 'question', 'asked'], [(other.other ?? 0) - questions, 'other call', 'other', 'made'],
  ]
  for (const [n, noun, label, verb] of nouns) {
    if (!n) continue
    const leading = parts.length === 0 || label === 'notebook'
    parts.push(`${leading ? `${verb} ` : ''}${n} ${noun}${n === 1 ? '' : 's'}`)
    compact.push(`${label} ${n}`)
  }
  const refusedAll = blockedCount > 0 && toolCalls === 0
  const detachedScriptStatus = [
    reviewingScripts > 0 ? `${reviewingScripts} ${reviewingScripts === 1 ? 'script' : 'scripts'} reviewing` : '',
    runningScripts > 0 ? `${runningScripts} ${runningScripts === 1 ? 'script' : 'scripts'} running` : '',
    unknownScripts > 0 ? `unknown outcome for ${unknownScripts} ${unknownScripts === 1 ? 'script' : 'scripts'}` : '',
  ].filter(Boolean).join(' · ')
  if (detachedScriptStatus) {
    parts.push(detachedScriptStatus)
    compact.push(detachedScriptStatus)
  }
  const tried: string[] = []
  const attemptedFiles = (n: number) => n ? ` ${n} file${n === 1 ? '' : 's'}` : ''
  if (readAttemptFailed) tried.push(`tried to read${attemptedFiles(attemptedReads.size)}`)
  if (failedEditFamilies.size) {
    const verb = failedEditFamilies.size === 1 ? [...failedEditFamilies][0] : 'change'
    tried.push(`tried to ${verb}${attemptedFiles(attemptedEdits.size)}`)
  }
  const summary = parts.join(', ') || (tried.length ? tried.join(', ') : refusedAll ? `blocked ${blockedCount} call${blockedCount === 1 ? '' : 's'}`
    : toolCalls && !errorCount ? `used ${toolCalls} tool${toolCalls === 1 ? '' : 's'}` : hasTools ? 'Tool activity' : 'Reasoned')
  return { readPaths: [...reads], editedPaths: [...editedPaths], changedFiles: lasting.length ? lasting : [...files.values()], searchedPatterns: [...searches], commands,
    otherFamilies: other, toolCalls, additions, deletions, hasErrors: errorCount > 0, errorCount, stoppedCount, blockedCount, notRunCount, scriptAutoDenied, detachedScriptStatus, summary,
    compact: compact.join(' · ') || (refusedAll || tried.length || errorCount ? '' : summary), activeCall }
}

const segmentCache = new WeakMap<readonly NestedTranscriptRow[], readonly FocusedSegment[]>()
// Source rows are immutable. Keep only the latest model per first row, so new
// outer arrays can reuse history without retaining a session-wide version log.
const segmentModels = new WeakMap<NestedTranscriptRow, FocusedSegment>()
const turnModels = new WeakMap<NestedTranscriptRow, FocusedTurnItem>()
const filesModels = new WeakMap<FocusedTurnItem, { parts: readonly FocusedTurnItem[]; item: FocusedFilesItem | null }>()

/** One list for the turn, however many parts its answers and dividers split the work into. */
function changedFilesOf(parts: readonly FocusedTurnItem[], id: string): FocusedFilesItem | null {
  const last = parts.at(-1)
  if (!last) return null
  const cached = filesModels.get(last)
  if (cached?.item?.id === id && cached.parts.length === parts.length && cached.parts.every((part, index) => part === parts[index])) return cached.item
  const files = new Map<string, FocusedChangedFile>()
  for (const part of parts) for (const file of part.changedFiles) {
    const earlier = files.get(file.path)
    files.set(file.path, earlier ? { ...file, additions: earlier.additions + file.additions, deletions: earlier.deletions + file.deletions } : file)
  }
  const lasting = [...files.values()].filter(file => !SCRATCH_PATH.test(file.path))
  const item: FocusedFilesItem | null = files.size
    ? { kind: 'focused-files', id, sessionId: last.rows[0]!.sessionId, files: lasting.length ? lasting : [...files.values()] } : null
  filesModels.set(last, { parts, item })
  return item
}
const sameRows = (left: readonly NestedTranscriptRow[], right: readonly NestedTranscriptRow[]) =>
  left.length === right.length && left.every((row, index) => row === right[index])

export function deriveFocusedSegments(rows: readonly NestedTranscriptRow[]): readonly FocusedSegment[] {
  const cached = segmentCache.get(rows)
  if (cached) return cached
  const segments: FocusedSegment[] = []
  let stretch: NestedTranscriptRow[] = []
  let stretchKind: 'stretch' | 'browser' = 'stretch'
  const flush = () => {
    if (!stretch.length) return
    segments.push({ kind: stretchKind, id: `focused-${stretchKind}:${stretch[0]!.id}`, rows: stretch, ...summarizeFocusedWork(stretch) })
    stretch = []
  }
  for (const row of rows) {
    if (row.kind === 'tool-use' && isSessionBrowserTool(row.toolName)) {
      if (stretchKind !== 'browser') flush()
      stretchKind = 'browser'
      stretch.push(row)
    } else if (row.kind === 'tool-use' && row.toolFamily === 'imagegen') {
      // Give the preview a stable spot before later work, even before it arrives.
      flush()
      segments.push({ kind: 'image', id: `focused-image:${row.id}`, rows: [row], ...summarizeFocusedWork([row]) })
    } else if (row.kind === 'tool-use' && isMemoryRecall(row)) {
      flush()
      segments.push({ kind: 'recall', id: `focused-recall:${row.id}`, rows: [row], ...summarizeFocusedWork([row]) })
    } else if (row.kind === 'tool-use' && isPeerSpeechCall(row.toolName)) {
      flush()
      segments.push({ kind: 'speech', id: `focused-speech:${row.id}`, rows: [row], ...summarizeFocusedWork([row]) })
    } else if (row.kind === 'assistant-text') {
      flush()
      segments.push({ kind: 'update', id: `focused-update:${row.id}`, rows: [row], ...summarizeFocusedWork([row]) })
    } else if (row.kind === 'thinking' && row.content.trim().length > 0) {
      flush()
      const previous = segments.at(-1)
      if (previous?.kind === 'reasoning') previous.rows = [...previous.rows, row]
      else segments.push({ kind: 'reasoning', id: `focused-reasoning:${row.id}`, rows: [row], ...summarizeFocusedWork([row]) })
    } else {
      if (stretchKind !== 'stretch') flush()
      stretchKind = 'stretch'
      stretch.push(row)
    }
  }
  flush()
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!
    const key = segment.rows[0]!
    const previous = segmentModels.get(key)
    if (previous?.kind === segment.kind && previous.id === segment.id && sameRows(previous.rows, segment.rows)) {
      segments[index] = previous
    } else segmentModels.set(key, segment)
  }
  segmentCache.set(rows, segments)
  return segments
}

const finishedSegments = new WeakMap<FocusedSegment, readonly FocusedSegment[]>()

/**
 * A finished stretch gives each Script its own line, since a Script says in a
 * sentence what it was for. Plain calls between them stay counted together.
 * Live stretches keep one rolling line.
 */
export function separateFinishedScripts(segment: FocusedSegment): readonly FocusedSegment[] {
  const tools = segment.rows.filter(row => row.kind === 'tool-use')
  if (segment.kind !== 'stretch' || tools.length < 2 || !tools.some(row => row.toolName === 'REPL')) return [segment]
  const cached = finishedSegments.get(segment)
  if (cached) return cached
  const groups: NestedTranscriptRow[][] = [], leading: NestedTranscriptRow[] = []
  let open: NestedTranscriptRow[] | null = null
  for (const row of segment.rows) {
    if (row.kind === 'tool-use' && row.toolName === 'REPL') {
      groups.push([row])
      open = null
    } else if (row.kind !== 'tool-use' && groups.length) groups.at(-1)!.push(row)
    else if (row.kind !== 'tool-use') leading.push(row)
    else {
      if (!open) groups.push(open = [])
      open.push(row)
    }
  }
  groups[0]!.unshift(...leading)
  const result = groups.map((rows): FocusedSegment =>
    ({ kind: 'stretch', id: `focused-stretch:${rows[0]!.id}`, rows, ...summarizeFocusedWork(rows) }))
  finishedSegments.set(segment, result)
  return result
}

const cache = new WeakMap<readonly NestedTranscriptRow[], Map<boolean, readonly FocusedTranscriptItem[]>>()
const isWork = (row: NestedTranscriptRow) => !row.isHidden &&
  (row.kind === 'assistant-text' || row.kind === 'thinking' || row.kind === 'redacted-thinking' || row.kind === 'tool-use') &&
  !row.parentToolUseId

const isOperator = (row: NestedTranscriptRow) =>
  (row.kind === 'user-text' || row.kind === 'user-image' || row.kind === 'question-reply') && !row.isHidden && !row.parentToolUseId
const isControlPoint = (row: NestedTranscriptRow) =>
  row.kind === 'system-notice' || row.kind === 'injected-turn' || row.kind === 'task-notification' ||
  (row.isHidden && (row.kind === 'assistant-text' || row.kind === 'thinking' ||
    row.kind === 'redacted-thinking' || row.kind === 'tool-use'))

/** Partial history and context chunks still group work, without attributing a whole-turn duration. */
export function deriveFocusedTranscript(
  rows: readonly NestedTranscriptRow[],
  turnLive: boolean,
  fragmentAfter?: ReadonlySet<string>,
): readonly FocusedTranscriptItem[] {
  const cached = fragmentAfter ? undefined : cache.get(rows)?.get(turnLive)
  if (cached) return cached
  const items: FocusedTranscriptItem[] = []
  let passthrough: NestedTranscriptRow[] = []
  const pass = (row: NestedTranscriptRow) => { passthrough.push(row) }
  const flush = () => { if (passthrough.length) { items.push({ kind: 'rows', rows: passthrough }); passthrough = [] } }
  for (let i = 0; i < rows.length;) {
    const anchor = rows[i]!
    const hasOperator = isOperator(anchor)
    if (hasOperator) {
      pass(rows[i++]!)
      // A submission may project images before or after its text.
      while (rows[i] && isOperator(rows[i]!) && rows[i]!.frameId === anchor.frameId) pass(rows[i++]!)
    } else if (!isWork(anchor)) {
      pass(rows[i++]!)
      continue
    }
    const start = i
    while (i < rows.length && (isWork(rows[i]!) || isControlPoint(rows[i]!))) i++
    const end = rows[i]
    const result = end?.kind === 'result' ? end : null
    const live = i === rows.length && turnLive
    const last = rows[i - 1]
    // Backfilled previews omit result frames, but retain the stored message's
    // stop reason. Do not apply this fallback to live, stopped or failed turns.
    const replayCompleted = !live && (!end || isOperator(end)) &&
      last?.kind === 'assistant-text' && last.replayEndTurn === true
    const successful = result ? result.subtype === 'success' && !result.isError && !result.errors.length : replayCompleted
    const answers = new Set<number>()
    for (let j = start; j < i; j++) {
      const row = rows[j]!
      if (isWork(row) && row.kind === 'assistant-text' && row.phase === 'final_answer') answers.add(j)
    }
    // Old transcripts and providers without phases retain the turn-end fallback.
    // Explicit commentary can never be promoted just because it was last.
    if (!answers.size && successful) for (let j = i - 1; j >= start; j--) {
      const row = rows[j]!
      if (!isWork(row)) continue
      if (row.kind === 'assistant-text' && row.phase === undefined) answers.add(j)
      break
    }
    const fragments: { start: number; end: number }[] = []
    for (let j = start; j < i;) {
      if (!isWork(rows[j]!) || answers.has(j)) { j++; continue }
      const from = j++
      // Display dividers split the work, not the producer turn or its completion evidence.
      while (j < i && isWork(rows[j]!) && !answers.has(j) && !fragmentAfter?.has(rows[j - 1]!.id)) j++
      fragments.push({ start: from, end: j })
    }
    if (!fragments.length && live && !answers.size) fragments.push({ start: i, end: i })
    let fragmentIndex = 0
    const parts: FocusedTurnItem[] = []
    for (let j = start; j <= i;) {
      const fragment = fragments[fragmentIndex]
      if (!fragment || fragment.start !== j) {
        if (j < i) pass(rows[j]!)
        j++
        continue
      }
      flush()
      const work = rows.slice(fragment.start, fragment.end)
      // A result measures the whole turn, not an individual control-point fragment.
      const duration = hasOperator && fragments.length === 1 ? result?.durationMs : undefined
      const id = fragmentIndex === 0 ? `focused-turn:${anchor.id}` : `focused-turn:${anchor.id}:after:${rows[fragment.start - 1]!.id}`
      const completed = successful && answers.size > 0
      const answering = answers.size > 0
      const durationMs = typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : null
      const key = work[0] ?? anchor
      const previous = turnModels.get(key)
      if (previous?.id === id && previous.live === live && previous.completed === completed &&
        previous.answering === answering && previous.durationMs === durationMs &&
        // A result can change failure state without changing any work row.
        previous.hasErrors === (previous.errorCount > 0 || result?.isError === true) &&
        sameRows(previous.rows, work)) {
        items.push(previous)
        parts.push(previous)
      } else {
        const summary = summarizeFocusedWork(work)
        const model: FocusedTurnItem = { kind: 'focused-turn', id, rows: work,
          segments: deriveFocusedSegments(work), live, completed, answering, durationMs,
          ...summary, hasErrors: summary.hasErrors || result?.isError === true }
        turnModels.set(key, model)
        items.push(model)
        parts.push(model)
      }
      fragmentIndex++
      j = fragment.end > j ? fragment.end : j + 1
    }
    const files = live ? null : changedFilesOf(parts, `focused-files:${anchor.id}`)
    if (files) {
      flush()
      items.push(files)
    }
    // The result and all non-work boundaries remain visible through the normal renderer.
  }
  flush()
  if (!fragmentAfter) {
    const variants = cache.get(rows) ?? new Map()
    variants.set(turnLive, items)
    cache.set(rows, variants)
  }
  return items
}
