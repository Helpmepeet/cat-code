import {
  commonLeadingWhitespace,
  leadingWhitespaceAdjustment,
  matchesAdjustedIndentationLine,
  replaceLeadingWhitespace,
} from '../../utils/leadingWhitespace.js'
import {
  MAX_FILE_PATCH_COMPLETE_WITNESSES,
  MAX_FILE_PATCH_WITNESS_PLACEMENTS,
  sampleHunkCoordinates,
  type HunkCoordinate,
} from './evidence.js'

/**
 * Pure source-coordinate placement for one update operation.
 *
 * This module deliberately does not import the parser or applier.  The parser
 * is being evolved alongside it, so the input is structural and accepts both
 * the proposed `hints` field and the current `scopeHints` spelling.  Nothing
 * in this module has filesystem access or mutates the source snapshot.
 */

export type PlannerLine = {
  kind: 'context' | 'delete' | 'add'
  text: string
}

export type PlannerNewlineSide = 'old' | 'new' | 'both'

/** `afterHunkLine` is a zero-based index into the hunk's `lines` array. */
export type PlannerNewlineMarker = {
  afterHunkLine: number
  appliesTo: PlannerNewlineSide
}

export type PlannerHunk = {
  /** New parser spelling. */
  hints?: readonly string[]
  /** Compatibility spelling accepted by the adapter during the refactor. */
  scopeHints?: readonly string[]
  lines: readonly PlannerLine[]
  isEndOfFile?: boolean
  /** Historical structured input. It is output-level only, never old-side evidence. */
  noNewlineAtEndOfFile?: boolean
  newlineMarkers?: readonly PlannerNewlineMarker[]
  newline?:
    | {
        kind?: 'canonical'
        markers: readonly PlannerNewlineMarker[]
      }
    | {
        kind: 'legacy-output'
        outputAtEof: 'present' | 'absent'
      }
}

export type PlannerSource = {
  lines: readonly string[]
  /** Whether the source byte sequence has a final LF. */
  hasFinalNewline: boolean
}

export type PlannerSourceInput = string | PlannerSource | readonly string[]

export type PlannerMatchTier = 'exact'
export type PlannerCandidateBoundary = 'none' | 'bof' | 'eof'

export type HunkCandidate = {
  hunkIndex: number
  /** Zero-based inclusive source line coordinate. */
  sourceStart: number
  /** Zero-based exclusive source line coordinate. */
  sourceEnd: number
  boundary: PlannerCandidateBoundary
  matchTier: PlannerMatchTier
  /** One deterministic witness line per effective hint, when hints exist. */
  diagnosticHintLines?: number[]
  /** Viable exact placements at this forward tie-break, including the chosen one. */
  forwardMatchCount?: number
  /**
   * Replace this leading prefix on every nonblank old and added line.
   * `from` is the common old-side prefix. Added blank lines stay unchanged;
   * blank context keeps the source bytes.
   */
  indentationAdjustment?: { from: string; to: string }
}

export type PlannerOutputEvidence = {
  lineCount: number
  hasFinalNewline: boolean
  /** True when the final output line is produced by a planned hunk. */
  outputEofAffected: boolean
}

export type UpdatePlacementPlan = {
  path: string
  hunks: HunkCandidate[]
  output: PlannerOutputEvidence
  /** Hunks are source-ordered; each candidate retains its original hunkIndex. */
  reordered?: true
}

export type PlannerFailureCode =
  | 'PATCH_ANCHOR_NOT_FOUND'
  | 'PATCH_ANCHOR_NONCONSECUTIVE'
  | 'PATCH_HINT_NOT_FOUND'
  | 'PATCH_INVALID_INSERTION'
  | 'PATCH_HARD_EOF_CONFLICT'
  | 'PATCH_ORDER_CONFLICT'
  | 'PATCH_ANCHOR_AMBIGUOUS'
  | 'PATCH_NEWLINE_CONFLICT'
  | 'PATCH_PLANNER_LIMIT'

export type PlannerFailureKind =
  | 'missing-fingerprint'
  | 'nonconsecutive-fingerprint'
  | 'missing-hint'
  | 'invalid-insertion'
  | 'hard-eof'
  | 'ordering'
  | 'overlap'
  | 'ambiguity'
  | 'newline'
  | 'limit'

export type PlannerDiagnostic = {
  hunkIndex: number
  sourceLine: number
  /** This is evidence only and can never authorize a candidate. */
  reason: 'trimmed-line-near-match'
}

export type PlannerFailure = {
  code: PlannerFailureCode
  kind: PlannerFailureKind
  path: string
  hunkIndex?: number
  hunkCount: number
  /** Bounded exact candidate coordinates, in original source coordinates. */
  candidateCoordinates?: HunkCoordinate[]
  candidateCoordinatesOmitted?: number
  completePlanWitnesses?: Array<{ placements: Array<HunkCoordinate & { hunkIndex: number }>; placementsOmitted: number }>
  witnessReconstructionTruncated?: boolean
  message: string
  diagnostics?: PlannerDiagnostic[]
  diagnosticsTruncated?: boolean
  /** Planning usage is useful to callers when a bound is intentionally tight. */
  usage: PlannerUsage
}

export type PlannerSuccess = {
  ok: true
  plan: UpdatePlacementPlan
  usage: PlannerUsage
}

export type PlannerFailureResult = {
  ok: false
  failure: PlannerFailure
}

export type PlannerResult = PlannerSuccess | PlannerFailureResult

export type PlannerLimits = {
  maxSourcePositionsScanned: number
  maxCandidatesPerHunk: number
  maxCandidatesTotal: number
  maxHintComparisons: number
  maxDpTransitions: number
  maxPredecessors: number
  maxDiagnosticComparisons: number
  /** Independent reconstruction budgets; exhaustion preserves ambiguity. */
  maxWitnessTransitions: number
  maxWitnessNodes: number
}

export type PlannerUsage = {
  /** Includes shared exact-index lookups and visits to cached starts. */
  sourcePositionsScanned: number
  candidatesRetained: number
  hintComparisons: number
  dpTransitions: number
  predecessorsStored: number
  approximateComparisons: number
}

export type PlanUpdateInput = {
  path: string
  source: PlannerSourceInput
  hunks: readonly PlannerHunk[]
  limits?: Partial<PlannerLimits>
  /** Diagnostic evidence is opt-in and never changes the placement decision. */
  diagnostics?: boolean
}

export const DEFAULT_PLANNER_LIMITS: PlannerLimits = {
  maxSourcePositionsScanned: 100_000,
  maxCandidatesPerHunk: 2_000,
  maxCandidatesTotal: 10_000,
  maxHintComparisons: 2_000_000,
  maxDpTransitions: 100_000,
  maxPredecessors: 100_000,
  maxDiagnosticComparisons: 20_000,
  maxWitnessTransitions: 20_000,
  maxWitnessNodes: 4_000,
}

type EffectiveHunk = {
  hints: string[]
  lines: readonly PlannerLine[]
  isEndOfFile: boolean
  noNewlineAtEndOfFile: boolean
  markers: readonly PlannerNewlineMarker[]
  legacyOutputAtEof?: 'present' | 'absent'
}

type ExactStartIndex = {
  startsByAnchor: Map<string, number[]>
  nextUnscanned: number
}

type CandidateSet = {
  candidates: HunkCandidate[]
  exactCoordinates: HunkCoordinate[]
  exactCoordinatesOmitted?: number
  effectiveHintCount: number
  fingerprint: readonly string[]
  fingerprintLength: number
  /** For hard EOF hunks, distinguishes an interior-only exact match. */
  boundaryExactMatch?: boolean
  invalidInsertion?: PlannerFailure
}

type InternalOutputLine = {
  text: string
  sourceIndex?: number
  hunkIndex?: number
  hunkLineIndex?: number
}

type PlannerCounters = PlannerUsage & {
  limits: PlannerLimits
}

class PlannerLimitError extends Error {
  readonly counter: keyof PlannerUsage

  constructor(counter: keyof PlannerUsage) {
    super(`planner limit exceeded: ${counter}`)
    this.name = 'PlannerLimitError'
    this.counter = counter
  }
}

function mergedLimits(limits: Partial<PlannerLimits> | undefined): PlannerLimits {
  return Object.fromEntries(
    Object.entries(DEFAULT_PLANNER_LIMITS).map(([name, fallback]) => {
      const supplied = limits?.[name as keyof PlannerLimits]
      return [
        name,
        supplied === undefined
          ? fallback
          : Number.isSafeInteger(supplied) && supplied >= 0
            ? supplied
            : 0,
      ]
    }),
  ) as PlannerLimits
}

function newCounters(limits: PlannerLimits): PlannerCounters {
  return {
    sourcePositionsScanned: 0,
    candidatesRetained: 0,
    hintComparisons: 0,
    dpTransitions: 0,
    predecessorsStored: 0,
    approximateComparisons: 0,
    limits,
  }
}

function charge(
  counters: PlannerCounters,
  counter: keyof PlannerUsage,
  amount = 1,
): void {
  const next = counters[counter] + amount
  if (next > counters.limits[limitName(counter)]) {
    throw new PlannerLimitError(counter)
  }
  counters[counter] = next
}

function limitName(counter: keyof PlannerUsage): keyof PlannerLimits {
  switch (counter) {
    case 'sourcePositionsScanned':
      return 'maxSourcePositionsScanned'
    case 'candidatesRetained':
      return 'maxCandidatesTotal'
    case 'hintComparisons':
      return 'maxHintComparisons'
    case 'dpTransitions':
      return 'maxDpTransitions'
    case 'predecessorsStored':
      return 'maxPredecessors'
    case 'approximateComparisons':
      return 'maxDiagnosticComparisons'
  }
}

function snapshotUsage(counters: PlannerCounters): PlannerUsage {
  return {
    sourcePositionsScanned: counters.sourcePositionsScanned,
    candidatesRetained: counters.candidatesRetained,
    hintComparisons: counters.hintComparisons,
    dpTransitions: counters.dpTransitions,
    predecessorsStored: counters.predecessorsStored,
    approximateComparisons: counters.approximateComparisons,
  }
}

function normalizeSource(source: PlannerSourceInput): PlannerSource {
  if (typeof source === 'string') {
    const normalized = source.replaceAll('\r\n', '\n')
    const hasFinalNewline = normalized.endsWith('\n')
    if (normalized.length === 0) return { lines: [], hasFinalNewline: false }
    const parts = normalized.split('\n')
    if (hasFinalNewline) parts.pop()
    return { lines: parts, hasFinalNewline }
  }
  if (Array.isArray(source)) {
    return { lines: source.slice(), hasFinalNewline: false }
  }
  const structured = source as PlannerSource
  return {
    lines: structured.lines.slice(),
    hasFinalNewline: structured.hasFinalNewline,
  }
}

function effectiveHunk(hunk: PlannerHunk): EffectiveHunk {
  const hints = (hunk.hints ?? hunk.scopeHints ?? []).slice()
  const markers = hunk.newlineMarkers ?? (hunk.newline?.kind !== 'legacy-output' ? hunk.newline?.markers : undefined) ?? []
  const legacyOutputAtEof =
    hunk.newline?.kind === 'legacy-output'
      ? hunk.newline.outputAtEof
      : hunk.noNewlineAtEndOfFile === true
        ? 'absent'
        : undefined
  return {
    hints,
    lines: hunk.lines,
    isEndOfFile: hunk.isEndOfFile === true,
    noNewlineAtEndOfFile: hunk.noNewlineAtEndOfFile === true,
    markers,
    ...(legacyOutputAtEof === undefined ? {} : { legacyOutputAtEof }),
  }
}

function effectiveHints(hints: readonly string[]): string[] {
  return hints.map(hint => hint.trim()).filter(hint => hint.length > 0)
}

function fingerprint(hunk: EffectiveHunk): string[] {
  return hunk.lines.filter(line => line.kind !== 'add').map(line => line.text)
}

function createExactStartIndex(hunks: readonly EffectiveHunk[]): ExactStartIndex | undefined {
  if (hunks.length < 2) return undefined
  const startsByAnchor = new Map<string, number[]>()
  let searches = 0
  for (const hunk of hunks) {
    if (hunk.isEndOfFile) continue
    const anchor = hunk.lines.find(line => line.kind !== 'add')?.text
    if (anchor === undefined) continue
    searches += 1
    if (!startsByAnchor.has(anchor)) startsByAnchor.set(anchor, [])
  }
  return searches > 1 ? { startsByAnchor, nextUnscanned: 0 } : undefined
}

function* indexedExactStarts(
  index: ExactStartIndex,
  anchor: string,
  maxStart: number,
  sourceLines: readonly string[],
  counters: PlannerCounters,
): Generator<number, void> {
  const starts = index.startsByAnchor.get(anchor)!
  for (const start of starts) {
    if (start > maxStart) return
    charge(counters, 'sourcePositionsScanned')
    yield start
  }
  // Extend the shared prefix only as far as this hunk needs. Keep at most one
  // offset per charged source line, and only for requested anchors. Exhausting
  // the scan budget throws rather than treating a partial index as complete.
  while (index.nextUnscanned <= maxStart) {
    charge(counters, 'sourcePositionsScanned')
    const start = index.nextUnscanned++
    const matchingStarts = index.startsByAnchor.get(sourceLines[start]!)
    if (matchingStarts === undefined) continue
    matchingStarts.push(start)
    if (matchingStarts === starts) yield start
  }
}

function candidateBoundary(
  hunk: EffectiveHunk,
  start: number,
  end: number,
  sourceLength: number,
): PlannerCandidateBoundary {
  if (hunk.isEndOfFile && end === sourceLength) return 'eof'
  if (start === 0 && hunk.lines.every(line => line.kind === 'add')) return 'bof'
  return 'none'
}

function findHintWitnesses(
  sourceLines: readonly string[],
  hints: readonly string[],
  sourceStart: number,
  counters: PlannerCounters,
): number[] | undefined {
  if (hints.length === 0) return []

  const witnesses: number[] = []
  let searchFrom = 0
  const searchThrough = Math.min(sourceStart, sourceLines.length - 1)
  for (const hint of hints) {
    let found = -1
    for (let sourceLine = searchFrom; sourceLine <= searchThrough; sourceLine += 1) {
      charge(counters, 'hintComparisons')
      if (sourceLines[sourceLine]!.trim() === hint) {
        found = sourceLine
        break
      }
    }
    if (found < 0) return undefined
    witnesses.push(found)
    searchFrom = found + 1
  }
  return witnesses
}

function makeCandidate(
  hunkIndex: number,
  hunk: EffectiveHunk,
  start: number,
  end: number,
  sourceLines: readonly string[],
  counters: PlannerCounters,
  totalCandidates: { value: number },
): HunkCandidate | undefined {
  const hints = effectiveHints(hunk.hints)
  const witnesses = findHintWitnesses(sourceLines, hints, start, counters)
  if (witnesses === undefined) return undefined

  charge(counters, 'candidatesRetained')
  totalCandidates.value += 1
  const candidate: HunkCandidate = {
    hunkIndex,
    sourceStart: start,
    sourceEnd: end,
    boundary: candidateBoundary(hunk, start, end, sourceLines.length),
    matchTier: 'exact',
  }
  if (witnesses.length > 0) candidate.diagnosticHintLines = witnesses
  return candidate
}

function discoverCandidates(
  hunk: EffectiveHunk,
  hunkIndex: number,
  hunkCount: number,
  sourceLines: readonly string[],
  counters: PlannerCounters,
  totalCandidates: { value: number },
  exactStartIndex: ExactStartIndex | undefined,
): CandidateSet {
  const hints = effectiveHints(hunk.hints)
  const fp = fingerprint(hunk)

  if (fp.length === 0) {
    if (hunk.isEndOfFile) {
      if (hunkIndex !== hunkCount - 1) {
        return {
          candidates: [],
          exactCoordinates: [],
          effectiveHintCount: hints.length,
          fingerprint: fp,
          fingerprintLength: 0,
          invalidInsertion: failureBase(
            'PATCH_HARD_EOF_CONFLICT',
            'hard-eof',
            `EOF-marked context-free hunk ${hunkIndex + 1} must be the final hunk.`,
            hunkIndex,
            hunkCount,
            counters,
          ),
        }
      }
      const candidate = makeCandidate(
        hunkIndex,
        hunk,
        sourceLines.length,
        sourceLines.length,
        sourceLines,
        counters,
        totalCandidates,
      )
      if (candidate && 1 > counters.limits.maxCandidatesPerHunk) {
        throw new PlannerLimitError('candidatesRetained')
      }
      return {
        candidates: candidate ? [candidate] : [],
        exactCoordinates: [{ hunkIndex, start: sourceLines.length, end: sourceLines.length }],
        effectiveHintCount: hints.length,
        fingerprint: fp,
        fingerprintLength: 0,
      }
    }

    if (hunkIndex !== 0) {
      return {
        candidates: [],
        exactCoordinates: [],
        effectiveHintCount: hints.length,
        fingerprint: fp,
        fingerprintLength: 0,
        invalidInsertion: failureBase(
          'PATCH_INVALID_INSERTION',
          'invalid-insertion',
          `Context-free insertion hunk ${hunkIndex + 1} requires the first hunk or an EOF marker.`,
          hunkIndex,
          hunkCount,
          counters,
        ),
      }
    }

    const candidate = makeCandidate(
      hunkIndex,
      hunk,
      0,
      0,
      sourceLines,
      counters,
      totalCandidates,
    )
    if (candidate && 1 > counters.limits.maxCandidatesPerHunk) {
      throw new PlannerLimitError('candidatesRetained')
    }
    return {
      candidates: candidate ? [candidate] : [],
      exactCoordinates: [{ hunkIndex, start: 0, end: 0 }],
      effectiveHintCount: hints.length,
      fingerprint: fp,
      fingerprintLength: 0,
    }
  }

  if (hunk.isEndOfFile && hunkIndex !== hunkCount - 1) {
    return {
      candidates: [],
      exactCoordinates: [],
      effectiveHintCount: hints.length,
      fingerprint: fp,
      fingerprintLength: fp.length,
      invalidInsertion: failureBase(
        'PATCH_HARD_EOF_CONFLICT',
        'hard-eof',
        `EOF-marked hunk ${hunkIndex + 1} must be the final hunk.`,
        hunkIndex,
        hunkCount,
        counters,
      ),
    }
  }

  const maxStart = sourceLines.length - fp.length
  // EOF is a hard constraint, but scan the other exact positions as evidence
  // so a misplaced interior match can be reported as a hard-EOF conflict
  // rather than silently looking like an ordinary missing anchor.
  const exactCoordinates: HunkCoordinate[] = []
  let exactCoordinatesOmitted = 0
  const candidates: HunkCandidate[] = []
  let boundaryExactMatch = false
  const starts = exactStartIndex !== undefined && !hunk.isEndOfFile
    ? indexedExactStarts(exactStartIndex, fp[0]!, maxStart, sourceLines, counters)
    : undefined
  // The index checks exact string equality for the first line, not just a
  // hash. Every remaining line still needs to match at every eligible start.
  const firstOffset = starts === undefined ? 0 : 1

  // Check the only admissible EOF position first. Interior matches are useful
  // failure evidence, but cannot affect a successful hard-EOF placement.
  for (let position = 0; position <= maxStart; position += 1) {
    let start = position
    if (starts !== undefined) {
      const next = starts.next()
      if (next.done) break
      start = next.value
    } else if (hunk.isEndOfFile) {
      start = position === 0 ? maxStart : position - 1
    }
    let matches = true
    for (let offset = firstOffset; offset < fp.length; offset += 1) {
      // Charge the actual line comparisons, not merely the candidate-window
      // starts. This prevents a long repeated fingerprint from doing
      // quadratic unaccounted work before the planner fails closed.
      charge(counters, 'sourcePositionsScanned')
      if (sourceLines[start + offset] !== fp[offset]) {
        matches = false
        break
      }
    }
    if (!matches) continue

    if (exactCoordinates.length < 40) {
      exactCoordinates.push({ hunkIndex, start, end: start + fp.length })
    } else {
      exactCoordinatesOmitted += 1
    }
    if (hunk.isEndOfFile && start === maxStart) boundaryExactMatch = true
    if (hunk.isEndOfFile && start !== maxStart) continue
    const before = candidates.length
    const candidate = makeCandidate(
      hunkIndex,
      hunk,
      start,
      start + fp.length,
      sourceLines,
      counters,
      totalCandidates,
    )
    if (candidate) candidates.push(candidate)
    if (candidates.length > before && candidates.length > counters.limits.maxCandidatesPerHunk) {
      throw new PlannerLimitError('candidatesRetained')
    }
    if (totalCandidates.value > counters.limits.maxCandidatesTotal) {
      throw new PlannerLimitError('candidatesRetained')
    }
    if (hunk.isEndOfFile && boundaryExactMatch) break
  }

  return {
    candidates,
    exactCoordinates,
    exactCoordinatesOmitted,
    effectiveHintCount: hints.length,
    fingerprint: fp,
    fingerprintLength: fp.length,
    ...(hunk.isEndOfFile ? { boundaryExactMatch } : {}),
  }
}

function failureBase(
  code: PlannerFailureCode,
  kind: PlannerFailureKind,
  message: string,
  hunkIndex: number | undefined,
  hunkCount: number,
  counters: PlannerCounters,
  extra: Partial<PlannerFailure> = {},
): PlannerFailure {
  return {
    code,
    kind,
    path: '',
    ...(hunkIndex === undefined ? {} : { hunkIndex }),
    hunkCount,
    message,
    usage: snapshotUsage(counters),
    ...extra,
  }
}

function withPath(failure: PlannerFailure, path: string): PlannerFailure {
  return { ...failure, path }
}

function failureFromCandidateSet(
  set: CandidateSet,
  sourceLines: readonly string[],
  isEndOfFile: boolean,
  hunkIndex: number,
  hunkCount: number,
  path: string,
  counters: PlannerCounters,
): PlannerFailure | undefined {
  if (set.invalidInsertion) return withPath(set.invalidInsertion, path)
  if (set.candidates.length > 0) return undefined
  if (set.fingerprintLength > 0 && set.exactCoordinates.length > 0) {
    // A fingerprint exists, but only away from the mandated EOF boundary.
    // This is intentionally distinct from a missing fingerprint.
    if (isEndOfFile && set.boundaryExactMatch !== true) {
      return withPath(
        failureBase(
          'PATCH_HARD_EOF_CONFLICT',
          'hard-eof',
          `The exact fingerprint for hunk ${hunkIndex + 1} exists away from the required source EOF.`,
          hunkIndex,
          hunkCount,
          counters,
          {
            candidateCoordinates: set.exactCoordinates,
            candidateCoordinatesOmitted: set.exactCoordinatesOmitted ?? 0,
            diagnosticsTruncated: (set.exactCoordinatesOmitted ?? 0) > 0,
          },
        ),
        path,
      )
    }
  }
  if (set.effectiveHintCount > 0 && set.exactCoordinates.length > 0) {
    return withPath(
      failureBase(
        'PATCH_HINT_NOT_FOUND',
        'missing-hint',
        `No exact placement for hunk ${hunkIndex + 1} satisfies all trimmed, whole-line hints.`,
        hunkIndex,
        hunkCount,
        counters,
        {
            candidateCoordinates: set.exactCoordinates,
            candidateCoordinatesOmitted: set.exactCoordinatesOmitted ?? 0,
            diagnosticsTruncated: (set.exactCoordinatesOmitted ?? 0) > 0,
          },
      ),
      path,
    )
  }
  if (
    set.fingerprintLength > 1 &&
    hasAllFingerprintLines(sourceLines, set.fingerprint, counters)
  ) {
    return withPath(
      failureBase(
        'PATCH_ANCHOR_NONCONSECUTIVE',
        'nonconsecutive-fingerprint',
        `The old-side lines for hunk ${hunkIndex + 1} all exist in the source, but not as one consecutive ordered block. Include unchanged lines that connect them or refresh the patch from the current file.`,
        hunkIndex,
        hunkCount,
        counters,
      ),
      path,
    )
  }
  return withPath(
    failureBase(
      'PATCH_ANCHOR_NOT_FOUND',
      'missing-fingerprint',
      `The exact old-side fingerprint for hunk ${hunkIndex + 1} does not occur in the immutable source snapshot.`,
      hunkIndex,
      hunkCount,
      counters,
    ),
    path,
  )
}

function hasAllFingerprintLines(
  sourceLines: readonly string[],
  expectedLines: readonly string[],
  counters: PlannerCounters,
): boolean {
  const used = new Set<number>()
  for (const expected of expectedLines) {
    let found = false
    for (let sourceIndex = 0; sourceIndex < sourceLines.length; sourceIndex += 1) {
      charge(counters, 'sourcePositionsScanned')
      if (!used.has(sourceIndex) && sourceLines[sourceIndex] === expected) {
        used.add(sourceIndex)
        found = true
        break
      }
    }
    if (!found) return false
  }
  return true
}

type Continuation = { count: 0 | 1 | 2; path?: HunkCandidate[] }

type PlanNode = {
  candidate: HunkCandidate
  previous?: PlanNode
}

type NewlineFrontier = {
  previousEnd: number
  markerState: 'none' | 'active' | 'invalid'
  activeMarkerHunk?: number
  failure?: PlannerFailure
  count: 1 | 2
  node?: PlanNode
}

function newlineFailure(
  message: string,
  hunkIndex: number,
  hunkCount: number,
  counters: PlannerCounters,
): PlannerFailure {
  return failureBase(
    'PATCH_NEWLINE_CONFLICT',
    'newline',
    message,
    hunkIndex,
    hunkCount,
    counters,
  )
}

function advanceNewlineFrontier(
  source: PlannerSource,
  hunks: readonly EffectiveHunk[],
  frontier: NewlineFrontier,
  candidate: HunkCandidate,
  counters: PlannerCounters,
): Pick<NewlineFrontier, 'markerState' | 'activeMarkerHunk' | 'failure'> {
  if (frontier.markerState === 'invalid') {
    return {
      markerState: 'invalid',
      ...(frontier.activeMarkerHunk === undefined
        ? {}
        : { activeMarkerHunk: frontier.activeMarkerHunk }),
      ...(frontier.failure === undefined ? {} : { failure: frontier.failure }),
    }
  }

  const hunk = hunks[candidate.hunkIndex]!
  const markers = markerForHunk(hunk)
  const oldLinePositions: number[] = []
  const emittedLineIndexes: number[] = []
  let oldOffset = candidate.sourceStart
  for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex += 1) {
    charge(counters, 'dpTransitions')
    const line = hunk.lines[lineIndex]!
    if (line.kind !== 'add') {
      oldLinePositions[lineIndex] = oldOffset
      oldOffset += 1
    }
    if (line.kind !== 'delete') emittedLineIndexes.push(lineIndex)
  }

  const newMarkers: PlannerNewlineMarker[] = []
  for (const marker of markers) {
    charge(counters, 'dpTransitions')
    const line = hunk.lines[marker.afterHunkLine]
    if (!line) {
      return {
        markerState: 'invalid',
        failure: newlineFailure(
          `No-newline marker for hunk ${candidate.hunkIndex + 1} is not attached to a hunk line.`,
          candidate.hunkIndex,
          hunks.length,
          counters,
        ),
      }
    }
    const oldCompatible = line.kind === 'context' || line.kind === 'delete'
    const newCompatible = line.kind === 'context' || line.kind === 'add'
    if ((marker.appliesTo === 'old' || marker.appliesTo === 'both') && !oldCompatible) {
      return {
        markerState: 'invalid',
        failure: newlineFailure(
          `Old-side no-newline marker for hunk ${candidate.hunkIndex + 1} is attached to an added line.`,
          candidate.hunkIndex,
          hunks.length,
          counters,
        ),
      }
    }
    if ((marker.appliesTo === 'new' || marker.appliesTo === 'both') && !newCompatible) {
      return {
        markerState: 'invalid',
        failure: newlineFailure(
          `New-side no-newline marker for hunk ${candidate.hunkIndex + 1} is attached to a deleted line.`,
          candidate.hunkIndex,
          hunks.length,
          counters,
        ),
      }
    }
    if (marker.appliesTo === 'old' || marker.appliesTo === 'both') {
      const oldPosition = oldLinePositions[marker.afterHunkLine]
      if (
        oldPosition === undefined ||
        oldPosition !== source.lines.length - 1 ||
        candidate.sourceEnd !== source.lines.length ||
        source.hasFinalNewline
      ) {
        return {
          markerState: 'invalid',
          failure: newlineFailure(
            `Old-side no-newline marker for hunk ${candidate.hunkIndex + 1} conflicts with the source EOF state.`,
            candidate.hunkIndex,
            hunks.length,
            counters,
          ),
        }
      }
    }
    if (marker.appliesTo === 'new' || marker.appliesTo === 'both') {
      newMarkers.push(marker)
    }
  }

  const copiedGap = candidate.sourceStart > Math.max(0, frontier.previousEnd)
  if (
    frontier.markerState === 'active' &&
    (copiedGap || emittedLineIndexes.length > 0)
  ) {
    const owner = frontier.activeMarkerHunk ?? candidate.hunkIndex
    return {
      markerState: 'invalid',
      activeMarkerHunk: owner,
      failure: newlineFailure(
        `New-side no-newline marker for hunk ${owner + 1} does not reach the final output line.`,
        owner,
        hunks.length,
        counters,
      ),
    }
  }

  if (newMarkers.length > 1 || (newMarkers.length > 0 && frontier.markerState === 'active')) {
    return {
      markerState: 'invalid',
      failure: newlineFailure(
        'More than one new-side no-newline marker would claim the final output line.',
        candidate.hunkIndex,
        hunks.length,
        counters,
      ),
    }
  }
  if (newMarkers.length === 1) {
    const marker = newMarkers[0]!
    if (marker.afterHunkLine !== emittedLineIndexes.at(-1)) {
      return {
        markerState: 'invalid',
        failure: newlineFailure(
          `New-side no-newline marker for hunk ${candidate.hunkIndex + 1} does not reach the final output line.`,
          candidate.hunkIndex,
          hunks.length,
          counters,
        ),
      }
    }
    return {
      markerState: 'active',
      activeMarkerHunk: candidate.hunkIndex,
    }
  }

  return {
    markerState: frontier.markerState,
    ...(frontier.activeMarkerHunk === undefined
      ? {}
      : { activeMarkerHunk: frontier.activeMarkerHunk }),
  }
}

function reconstructPlan(node: PlanNode | undefined): HunkCandidate[] {
  const path: HunkCandidate[] = []
  let cursor = node
  while (cursor !== undefined) {
    path.push(cursor.candidate)
    cursor = cursor.previous
  }
  return path.reverse()
}

function countPlans(
  candidateSets: readonly CandidateSet[],
  source: PlannerSource,
  hunks: readonly EffectiveHunk[],
  counters: PlannerCounters,
): { continuation: Continuation; firstNewlineFailure?: PlannerFailure } {
  let frontier = new Map<string, NewlineFrontier>([
    ['-1:none', { previousEnd: -1, markerState: 'none', count: 1 }],
  ])

  for (let hunkIndex = 0; hunkIndex < candidateSets.length; hunkIndex += 1) {
    const next = new Map<string, NewlineFrontier>()
    for (const state of frontier.values()) {
      for (const candidate of candidateSets[hunkIndex]!.candidates) {
        charge(counters, 'dpTransitions')
        if (candidate.sourceStart < state.previousEnd) continue
        const newline = advanceNewlineFrontier(
          source,
          hunks,
          state,
          candidate,
          counters,
        )
        const key = `${candidate.sourceEnd}:${newline.markerState}`
        const existing = next.get(key)
        const incomingCount = state.count
        if (existing === undefined) {
          let node: PlanNode | undefined
          if (incomingCount === 1) {
            charge(counters, 'predecessorsStored')
            node = { candidate, ...(state.node === undefined ? {} : { previous: state.node }) }
          }
          next.set(key, {
            previousEnd: candidate.sourceEnd,
            markerState: newline.markerState,
            ...(newline.activeMarkerHunk === undefined
              ? {}
              : { activeMarkerHunk: newline.activeMarkerHunk }),
            ...(newline.failure === undefined ? {} : { failure: newline.failure }),
            count: incomingCount,
            ...(node === undefined ? {} : { node }),
          })
          continue
        }
        existing.count = 2
        existing.node = undefined
        existing.failure ??= newline.failure
      }
    }
    frontier = next
    if (frontier.size === 0) break
  }

  let count: 0 | 1 | 2 = 0
  let uniqueNode: PlanNode | undefined
  let firstNewlineFailure: PlannerFailure | undefined
  for (const state of frontier.values()) {
    let failure = state.failure
    if (
      failure === undefined &&
      state.markerState === 'active' &&
      state.previousEnd < source.lines.length
    ) {
      const owner = state.activeMarkerHunk ?? hunks.length - 1
      failure = newlineFailure(
        `New-side no-newline marker for hunk ${owner + 1} does not reach the final output line.`,
        owner,
        hunks.length,
        counters,
      )
    }
    if (state.markerState === 'invalid' || failure !== undefined) {
      firstNewlineFailure ??= failure
      continue
    }
    if (state.count === 2 || count === 1) {
      count = 2
      uniqueNode = undefined
      continue
    }
    if (count === 0) {
      count = state.count
      uniqueNode = state.node
      if (state.count === 2) uniqueNode = undefined
    }
  }

  return {
    continuation: {
      count,
      ...(count === 1 ? { path: reconstructPlan(uniqueNode) } : {}),
    },
    ...(firstNewlineFailure === undefined ? {} : { firstNewlineFailure }),
  }
}

function buildOutput(
  source: PlannerSource,
  hunks: readonly EffectiveHunk[],
  planHunks: readonly HunkCandidate[],
  counters: PlannerCounters,
): { length: number; finalLine?: InternalOutputLine; hunkLines: Map<string, number> } {
  const output: { length: number; finalLine?: InternalOutputLine; hunkLines: Map<string, number> } =
    { length: 0, hunkLines: new Map() }
  const emit = (line: InternalOutputLine) => {
    if (line.hunkIndex !== undefined) {
      output.hunkLines.set(`${line.hunkIndex}:${line.hunkLineIndex}`, output.length)
    }
    output.length += 1
    output.finalLine = line
  }
  const retainSourceRange = (start: number, end: number) => {
    if (end <= start) return
    // Unchanged source runs need only their length and final-line identity.
    // Charge each run, not each line, without materializing the output.
    charge(counters, 'dpTransitions')
    output.length += end - start
    output.finalLine = { text: source.lines[end - 1]!, sourceIndex: end - 1 }
  }
  let cursor = 0
  for (const candidate of planHunks) {
    retainSourceRange(cursor, candidate.sourceStart)
    const hunk = hunks[candidate.hunkIndex]!
    let sourceCursor = candidate.sourceStart
    for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex += 1) {
      const line = hunk.lines[lineIndex]!
      charge(counters, 'dpTransitions')
      if (line.kind === 'add') {
        emit({
          text: line.text,
          hunkIndex: candidate.hunkIndex,
          hunkLineIndex: lineIndex,
        })
      } else if (line.kind === 'context') {
        emit({
          text: source.lines[sourceCursor]!,
          sourceIndex: sourceCursor,
          hunkIndex: candidate.hunkIndex,
          hunkLineIndex: lineIndex,
        })
        sourceCursor += 1
      } else {
        sourceCursor += 1
      }
    }
    cursor = candidate.sourceEnd
  }
  retainSourceRange(cursor, source.lines.length)
  return output
}

function markerForHunk(hunk: EffectiveHunk): readonly PlannerNewlineMarker[] {
  return hunk.markers
}

function validateNewlines(
  source: PlannerSource,
  hunks: readonly EffectiveHunk[],
  planHunks: readonly HunkCandidate[],
  counters: PlannerCounters,
): { output: PlannerOutputEvidence } | PlannerFailure {
  const outputLines = buildOutput(source, hunks, planHunks, counters)
  const outputLast = outputLines.length - 1
  const newMarkers: Array<{ hunkIndex: number; lineIndex: number }> = []
  let outputEofAffected = false
  const legacyOutputAtEof = new Map<number, 'present' | 'absent'>()

  for (const candidate of planHunks) {
    const hunk = hunks[candidate.hunkIndex]!
    const fp = fingerprint(hunk)
    const oldLinePositions: number[] = []
    let oldOffset = candidate.sourceStart
    for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex += 1) {
      const line = hunk.lines[lineIndex]!
      charge(counters, 'dpTransitions')
      if (line.kind !== 'add') {
        oldLinePositions[lineIndex] = oldOffset
        oldOffset += 1
      }
    }
    for (const marker of markerForHunk(hunk)) {
      const line = hunk.lines[marker.afterHunkLine]
      if (!line) {
        return failureBase(
          'PATCH_NEWLINE_CONFLICT',
          'newline',
          `No-newline marker for hunk ${candidate.hunkIndex + 1} is not attached to a hunk line.`,
          candidate.hunkIndex,
          hunks.length,
          counters,
        )
      }
      const oldCompatible = line.kind === 'context' || line.kind === 'delete'
      const newCompatible = line.kind === 'context' || line.kind === 'add'
      if ((marker.appliesTo === 'old' || marker.appliesTo === 'both') && !oldCompatible) {
        return failureBase(
          'PATCH_NEWLINE_CONFLICT',
          'newline',
          `Old-side no-newline marker for hunk ${candidate.hunkIndex + 1} is attached to an added line.`,
          candidate.hunkIndex,
          hunks.length,
          counters,
        )
      }
      if ((marker.appliesTo === 'new' || marker.appliesTo === 'both') && !newCompatible) {
        return failureBase(
          'PATCH_NEWLINE_CONFLICT',
          'newline',
          `New-side no-newline marker for hunk ${candidate.hunkIndex + 1} is attached to a deleted line.`,
          candidate.hunkIndex,
          hunks.length,
          counters,
        )
      }
      if (marker.appliesTo === 'old' || marker.appliesTo === 'both') {
        const oldPosition = oldLinePositions[marker.afterHunkLine]
        if (oldPosition === undefined || oldPosition !== source.lines.length - 1 || candidate.sourceEnd !== source.lines.length) {
          return failureBase(
            'PATCH_NEWLINE_CONFLICT',
            'newline',
            `Old-side no-newline marker for hunk ${candidate.hunkIndex + 1} does not attach to the source EOF.`,
            candidate.hunkIndex,
            hunks.length,
            counters,
          )
        }
        if (source.hasFinalNewline) {
          return failureBase(
            'PATCH_NEWLINE_CONFLICT',
            'newline',
            `Old-side no-newline marker for hunk ${candidate.hunkIndex + 1} conflicts with a newline in the source snapshot.`,
            candidate.hunkIndex,
            hunks.length,
            counters,
          )
        }
      }
      if (marker.appliesTo === 'new' || marker.appliesTo === 'both') {
        newMarkers.push({ hunkIndex: candidate.hunkIndex, lineIndex: marker.afterHunkLine })
      }
    }

    const changesOutput = hunk.lines.some(line => line.kind !== 'context')
    if (changesOutput && candidate.sourceEnd === source.lines.length) {
      outputEofAffected = true
    }
    if (hunk.legacyOutputAtEof !== undefined) {
      legacyOutputAtEof.set(candidate.hunkIndex, hunk.legacyOutputAtEof)
    }
    // Keep fp referenced here: it documents that a fingerprinted EOF hunk is
    // validated by its candidate range, while a context-free EOF hunk is zero-width.
    void fp
  }

  for (const marker of newMarkers) {
    charge(counters, 'dpTransitions')
    const matchingOutput = outputLines.hunkLines.get(`${marker.hunkIndex}:${marker.lineIndex}`)
    if (matchingOutput === undefined || matchingOutput !== outputLast) {
      return failureBase(
        'PATCH_NEWLINE_CONFLICT',
        'newline',
        `New-side no-newline marker for hunk ${marker.hunkIndex + 1} does not reach the final output line.`,
        marker.hunkIndex,
        hunks.length,
        counters,
      )
    }
  }

  const finalLine = outputLines.finalLine
  let outputEofOwner: number | undefined = finalLine?.hunkIndex
  if (outputEofOwner === undefined) {
    // Deleting the source tail can leave a sourced line as the final output
    // line. In that case the tail-deleting hunk still owns output EOF.
    for (let i = planHunks.length - 1; i >= 0; i -= 1) {
      charge(counters, 'dpTransitions')
      const candidate = planHunks[i]!
      const hunk = hunks[candidate.hunkIndex]!
      if (candidate.sourceEnd === source.lines.length && hunk.lines.some(line => line.kind !== 'context')) {
        outputEofOwner = candidate.hunkIndex
        break
      }
    }
  }

  let hasFinalNewline = false
  if (outputLines.length === 0) {
    hasFinalNewline = false
  } else if (newMarkers.length > 0) {
    hasFinalNewline = false
  } else if (
    outputEofAffected &&
    outputEofOwner !== undefined &&
    legacyOutputAtEof.get(outputEofOwner) === 'absent'
  ) {
    hasFinalNewline = false
  } else if (
    outputEofAffected &&
    outputEofOwner !== undefined &&
    legacyOutputAtEof.get(outputEofOwner) === 'present'
  ) {
    hasFinalNewline = true
  } else if (outputEofAffected) {
    // An unmarked output line introduced or retained by an EOF-affecting hunk
    // gets the canonical default final newline.
    hasFinalNewline = true
  } else {
    hasFinalNewline = source.hasFinalNewline
  }

  return {
    output: {
      lineCount: outputLines.length,
      hasFinalNewline,
      outputEofAffected,
    },
  }
}

/** A second, bounded diagnostic frontier retains paths without changing countPlans. */
function reconstructAmbiguityWitnesses(
  sets: readonly CandidateSet[],
  source: PlannerSource,
  hunks: readonly EffectiveHunk[],
  limits: PlannerLimits,
): Pick<PlannerFailure, 'completePlanWitnesses' | 'witnessReconstructionTruncated'> {
  const counters = newCounters({
    ...limits,
    maxDpTransitions: limits.maxWitnessTransitions,
    maxPredecessors: limits.maxWitnessNodes,
  })
  type WitnessState = NewlineFrontier & { nodes: Array<PlanNode | undefined> }
  let frontier: WitnessState[] = [{ previousEnd: -1, markerState: 'none', count: 1, nodes: [undefined] }]
  const witnesses: NonNullable<PlannerFailure['completePlanWitnesses']> = []
  try {
    for (const set of sets) {
      const next = new Map<string, WitnessState>()
      // Hint witnesses for the same coordinates are one placement choice.
      const placements = new Map(set.candidates.map(candidate => [
        `${candidate.sourceStart}:${candidate.sourceEnd}`, candidate,
      ]))
      for (const state of frontier) {
        for (const candidate of placements.values()) {
          charge(counters, 'dpTransitions')
          if (candidate.sourceStart < state.previousEnd) continue
          const newline = advanceNewlineFrontier(source, hunks, state, candidate, counters)
          if (newline.markerState === 'invalid' || newline.failure !== undefined) continue
          const key = `${candidate.sourceEnd}:${newline.markerState}`
          const target = next.get(key) ?? {
            previousEnd: candidate.sourceEnd, ...newline, count: 1 as const, nodes: [],
          }
          for (const previous of state.nodes) {
            if (target.nodes.length >= MAX_FILE_PATCH_COMPLETE_WITNESSES) break
            charge(counters, 'predecessorsStored')
            target.nodes.push({ candidate, ...(previous === undefined ? {} : { previous }) })
          }
          next.set(key, target)
        }
      }
      frontier = [...next.values()]
    }
    const distinct = new Set<string>()
    for (const state of frontier) {
      if (state.markerState === 'active' && state.previousEnd < source.lines.length) continue
      for (const node of state.nodes) {
        // Charge path traversal as well as the shared accepted-plan newline checks.
        charge(counters, 'dpTransitions', hunks.length)
        const path = reconstructPlan(node)
        if (path.length !== hunks.length) continue
        const key = path.map(candidate => `${candidate.sourceStart}:${candidate.sourceEnd}`).join(',')
        if (distinct.has(key)) continue
        if ('code' in validateNewlines(source, hunks, path, counters)) continue
        distinct.add(key)
        const coordinates = path.map(candidate => ({
          hunkIndex: candidate.hunkIndex, start: candidate.sourceStart, end: candidate.sourceEnd,
        }))
        const retained = sampleHunkCoordinates(coordinates, MAX_FILE_PATCH_WITNESS_PLACEMENTS)
        witnesses.push({ placements: retained, placementsOmitted: coordinates.length - retained.length })
        if (witnesses.length === MAX_FILE_PATCH_COMPLETE_WITNESSES) return { completePlanWitnesses: witnesses }
      }
    }
    return { completePlanWitnesses: witnesses }
  } catch (error) {
    if (!(error instanceof PlannerLimitError)) throw error
    return { completePlanWitnesses: witnesses, witnessReconstructionTruncated: true }
  }
}

function adjustedHunk(
  hunk: EffectiveHunk,
  from: string,
  to: string,
): EffectiveHunk | undefined {
  const lines: PlannerLine[] = []
  for (const line of hunk.lines) {
    const text = replaceLeadingWhitespace(line.text, { from, to })
    if (text === undefined) return undefined
    lines.push(text === line.text ? line : { ...line, text })
  }
  return { ...hunk, lines }
}

function discoverIndentedCandidates(
  hunk: EffectiveHunk,
  hunkIndex: number,
  source: PlannerSource,
  counters: PlannerCounters,
  totalCandidates: { value: number },
): HunkCandidate[] {
  const fp = fingerprint(hunk)
  const anchorOffset = fp.findIndex(line => !/^[\t ]*$/.test(line))
  if (anchorOffset < 0) return []
  const anchor = fp[anchorOffset]!
  const from = commonLeadingWhitespace(fp, () => charge(counters, 'sourcePositionsScanned'))!
  const candidates: HunkCandidate[] = []
  for (let start = 0; start <= source.lines.length - fp.length; start += 1) {
    charge(counters, 'sourcePositionsScanned')
    if (hunk.isEndOfFile && start + fp.length !== source.lines.length) continue
    const actual = source.lines[start + anchorOffset]!
    const adjustment = leadingWhitespaceAdjustment(anchor, actual, from)
    if (!adjustment) continue
    const { to } = adjustment
    charge(counters, 'sourcePositionsScanned', hunk.lines.length)
    const adjusted = adjustedHunk(hunk, from, to)
    if (!adjusted) continue
    const adjustedFp = fingerprint(adjusted)
    if (!adjustedFp.every((line, offset) =>
      matchesAdjustedIndentationLine(line, source.lines[start + offset]!))) continue
    const candidate = makeCandidate(
      hunkIndex, hunk, start, start + fp.length, source.lines, counters, totalCandidates,
    )
    if (!candidate) continue
    candidates.push({ ...candidate, indentationAdjustment: { from, to } })
    if (candidates.length > counters.limits.maxCandidatesPerHunk) {
      throw new PlannerLimitError('candidatesRetained')
    }
  }
  return candidates
}

function closingDelimiterFingerprint(set: CandidateSet): boolean {
  const text = set.fingerprint.join('\n')
  return /^[\s}\]),;]+$/.test(text) && /[}\])]/.test(text)
}

function resolveForwardPlan(
  sets: readonly CandidateSet[],
  source: PlannerSource,
  hunks: readonly EffectiveHunk[],
  counters: PlannerCounters,
): HunkCandidate[] | undefined {
  // Use exhaustive discovery, never bounded diagnostic coordinates or witnesses.
  // A context-free BOF insertion is not a unique exact source anchor.
  if (sets[0]!.fingerprintLength === 0 || sets[0]!.candidates.length !== 1) return undefined

  const restricted = sets.slice()
  const viableCandidates = (index: number): HunkCandidate[] =>
    restricted[index]!.candidates.filter(candidate => {
      const trial = restricted.slice()
      trial[index] = { ...trial[index]!, candidates: [candidate] }
      return countPlans(trial, source, hunks, counters).continuation.count > 0
    })

  // Reject real-code ambiguity across all complete plans before punctuation
  // choices can conceal it. Later constraints may still make raw matches unique.
  for (let index = 1; index < sets.length; index += 1) {
    if (!closingDelimiterFingerprint(sets[index]!) && viableCandidates(index).length > 1) {
      return undefined
    }
  }

  const chosen: HunkCandidate[] = [sets[0]!.candidates[0]!]
  for (let index = 1; index < sets.length; index += 1) {
    const viable = viableCandidates(index)
    if (viable.length === 0) return undefined
    const first = viable[0]!
    const candidate = viable.length > 1
      ? { ...first, forwardMatchCount: viable.length }
      : first
    chosen.push(candidate)
    restricted[index] = { ...restricted[index]!, candidates: [candidate] }
  }
  return chosen
}

function candidateEvidence(sets: CandidateSet[]): Partial<PlannerFailure> {
  const coordinates = sets.flatMap(set => set.candidates.map(candidate => ({
    hunkIndex: candidate.hunkIndex,
    start: candidate.sourceStart,
    end: candidate.sourceEnd,
  })))
  const retained = sampleHunkCoordinates(coordinates, 40)
  const omitted = coordinates.length - retained.length
  return {
    candidateCoordinates: retained,
    candidateCoordinatesOmitted: omitted,
    diagnosticsTruncated: omitted > 0,
  }
}

function addDiagnostics(
  failure: PlannerFailure,
  sourceLines: readonly string[],
  hunks: readonly EffectiveHunk[],
  counters: PlannerCounters,
): PlannerFailure {
  const diagnostics: PlannerDiagnostic[] = []
  let truncated = false
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const first = fingerprint(hunks[hunkIndex]!)[0]
    if (first === undefined) continue
    for (let sourceLine = 0; sourceLine < sourceLines.length; sourceLine += 1) {
      try {
        charge(counters, 'approximateComparisons')
      } catch (error) {
        if (error instanceof PlannerLimitError) {
          truncated = true
          break
        }
        throw error
      }
      if (sourceLines[sourceLine]!.trim() === first.trim() && sourceLines[sourceLine] !== first) {
        diagnostics.push({ hunkIndex, sourceLine, reason: 'trimmed-line-near-match' })
        if (diagnostics.length >= 20) {
          truncated = true
          break
        }
      }
    }
    if (truncated) break
  }
  return {
    ...failure,
    usage: snapshotUsage(counters),
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(truncated ? { diagnosticsTruncated: true } : {}),
  }
}

function limitFailure(
  error: PlannerLimitError,
  path: string,
  hunkCount: number,
  counters: PlannerCounters,
): PlannerFailure {
  return {
    code: 'PATCH_PLANNER_LIMIT',
    kind: 'limit',
    path,
    hunkCount,
    message: `Patch placement exceeded the ${error.counter} planning budget; no placement is authorized.`,
    usage: snapshotUsage(counters),
  }
}

/** Plan one complete update against one immutable source snapshot. */
export function planUpdateHunks(input: PlanUpdateInput): PlannerResult {
  const source = normalizeSource(input.source)
  const limits = mergedLimits(input.limits)
  const counters = newCounters(limits)
  const hunks = input.hunks.map(effectiveHunk)
  const totalCandidates = { value: 0 }

  if (hunks.length === 0) {
    return {
      ok: false,
      failure: {
        code: 'PATCH_ANCHOR_NOT_FOUND',
        kind: 'missing-fingerprint',
        path: input.path,
        hunkCount: 0,
        message: 'An update must contain at least one hunk.',
        usage: snapshotUsage(counters),
      },
    }
  }

  try {
    const exactStartIndex = createExactStartIndex(hunks)
    const candidateSets: CandidateSet[] = []
    let indentationAdjusted = false
    for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
      const set = discoverCandidates(
        hunks[hunkIndex]!,
        hunkIndex,
        hunks.length,
        source.lines,
        counters,
        totalCandidates,
        exactStartIndex,
      )
      // Existing exact matches, including ones blocked by hints/EOF, are not
      // permission to substitute indentation elsewhere.
      if (set.candidates.length === 0 && set.exactCoordinates.length === 0 && !set.invalidInsertion) {
        set.candidates = discoverIndentedCandidates(
          hunks[hunkIndex]!, hunkIndex, source, counters, totalCandidates,
        )
        if (set.candidates.length > 0) indentationAdjusted = true
      }
      const candidateFailure = failureFromCandidateSet(
        set,
        source.lines,
        hunks[hunkIndex]!.isEndOfFile,
        hunkIndex,
        hunks.length,
        input.path,
        counters,
      )
      if (candidateFailure) {
        return {
          ok: false,
          failure: input.diagnostics
            ? addDiagnostics(candidateFailure, source.lines, hunks, counters)
            : candidateFailure,
        }
      }
      candidateSets.push(set)
    }

    const counted = countPlans(candidateSets, source, hunks, counters)
    let continuation = counted.continuation
    let reordered = false
    let overlapping = false
    if (
      continuation.count === 0 &&
      counted.firstNewlineFailure === undefined &&
      !indentationAdjusted &&
      candidateSets.every(set => set.candidates.length === 1)
    ) {
      const sorted = candidateSets.slice().sort(
        (left, right) => left.candidates[0]!.sourceStart - right.candidates[0]!.sourceStart,
      )
      overlapping = sorted.some((set, index) => index > 0 &&
        set.candidates[0]!.sourceStart < sorted[index - 1]!.candidates[0]!.sourceEnd)
      if (!overlapping) {
        const sourceOrdered = countPlans(sorted, source, hunks, counters)
        if (sourceOrdered.continuation.count === 1) {
          continuation = sourceOrdered.continuation
          reordered = true
        }
      }
    }
    if (continuation.count === 0) {
      if (counted.firstNewlineFailure !== undefined) {
        const failure = withPath(counted.firstNewlineFailure, input.path)
        return {
          ok: false,
          failure: input.diagnostics
            ? addDiagnostics(failure, source.lines, hunks, counters)
            : failure,
        }
      }
      const failure = withPath(
        failureBase(
          'PATCH_ORDER_CONFLICT',
          overlapping ? 'overlap' : 'ordering',
          overlapping
            ? 'The uniquely matched hunks contain overlapping source ranges.'
            : 'The exact hunk candidates cannot form one ordered, non-overlapping plan in the immutable source snapshot.',
          undefined,
          hunks.length,
          counters,
          candidateEvidence(candidateSets),
        ),
        input.path,
      )
      return {
        ok: false,
        failure: input.diagnostics ? addDiagnostics(failure, source.lines, hunks, counters) : failure,
      }
    }
    if (continuation.count === 2 && !indentationAdjusted) {
      const forwardPath = resolveForwardPlan(candidateSets, source, hunks, counters)
      if (forwardPath) continuation = { count: 1, path: forwardPath }
    }
    if (continuation.count === 2 || !continuation.path) {
      const failure = withPath(
        failureBase(
          'PATCH_ANCHOR_AMBIGUOUS',
          'ambiguity',
          'The complete ordered update has more than one exact placement plan; no first candidate is selected.',
          undefined,
          hunks.length,
          counters,
          candidateEvidence(candidateSets),
        ),
        input.path,
      )
      const witnessEvidence = input.diagnostics
        ? reconstructAmbiguityWitnesses(candidateSets, source, hunks, limits)
        : {}
      return {
        ok: false,
        // Exact ambiguity already has candidate evidence; approximate scans add no authority.
        failure: {
          ...failure, ...witnessEvidence,
          ...(witnessEvidence.witnessReconstructionTruncated ||
            witnessEvidence.completePlanWitnesses?.some(witness => witness.placementsOmitted > 0)
            ? { diagnosticsTruncated: true } : {}),
        },
      }
    }

    const planHunks = continuation.path
    const effectiveHunks = hunks.slice()
    for (const candidate of planHunks) {
      const adjustment = candidate.indentationAdjustment
      if (adjustment) {
        effectiveHunks[candidate.hunkIndex] = adjustedHunk(
          hunks[candidate.hunkIndex]!, adjustment.from, adjustment.to,
        )!
      }
    }
    const newlineResult = validateNewlines(source, effectiveHunks, planHunks, counters)
    if ('code' in newlineResult) {
      const failure = withPath(newlineResult, input.path)
      return {
        ok: false,
        failure: input.diagnostics ? addDiagnostics(failure, source.lines, hunks, counters) : failure,
      }
    }

    return {
      ok: true,
      plan: {
        path: input.path, hunks: planHunks, output: newlineResult.output,
        ...(reordered ? { reordered: true as const } : {}),
      },
      usage: snapshotUsage(counters),
    }
  } catch (error) {
    if (!(error instanceof PlannerLimitError)) throw error
    return {
      ok: false,
      failure: limitFailure(error, input.path, hunks.length, counters),
    }
  }
}

/** Alias with a file-oriented name for callers that prefer the plan terminology. */
export const planFilePatchUpdate = planUpdateHunks
