import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { APIConnectionError, APIConnectionTimeoutError } from '@anthropic-ai/sdk'
import { getCacheControl, getPromptCachingEnabled } from '../../services/api/claude.js'
import { CodexResponseFailedError, withCodexReviewDiagnostics, type CodexReviewDiagnostics } from '../../services/api/codex-fetch-adapter.js'
import { getConfiguredAnthropicProvider, resolveRequestProvider, type APIProvider } from '../model/providers.js'
import { normalizeModelStringForAPI, parseUserSpecifiedModel } from '../model/model.js'
import { buildSideQueryRequest, sideQuery, type SideQueryOptions } from '../sideQuery.js'
import { logForDebugging } from '../debug.js'
import { sleep } from '../sleep.js'
import { selectScriptHistory } from './contextualScriptHistory.js'
import { MAX_PROPOSAL_CHARS } from './priorAssistantContext.js'
import {
  CONTEXTUAL_REVIEW_MAX_BYTES,
  CONTEXTUAL_REVIEW_MAX_OUTPUT,
  CONTEXTUAL_REVIEW_VERSION,
  contextualReviewSystem,
  parseContextualVerdict,
  type ContextualEvidence,
  type ContextualScriptHistory,
  type ContextualVerdict,
  type ContextualVerdictRejection,
} from './contextualReviewPrompt.js'

export function contextualReviewerProfile(configuredModel: string) {
  const provider = resolveRequestProvider(configuredModel, getConfiguredAnthropicProvider())
  const model = normalizeModelStringForAPI(parseUserSpecifiedModel(configuredModel, provider))
  return { provider, model, effort: 'provider-default' as const }
}

type Entry = ContextualEvidence['conversation'][number]
type ScriptHistory = ContextualScriptHistory

function reviewHistory(entries: ContextualEvidence['conversation'], submissionIds: Map<string, string>, recipient?: string) {
  const delivered = new Map<string, Entry>()
  return entries.flatMap(entry => {
    // Selected-option entries are assistant prose. Coordinator correspondence
    // shares that origin but is identified separately by the engine.
    if (entry.origin === 'assistant' && entry.actor !== 'coordinator') return []
    const { submittedId, text, ...fields } = entry
    // Label both ends of host peer messages without rewriting the speaker's words.
    const target = entry.origin === 'operator' && entry.actor && !entry.recipient ? recipient : undefined
    const row = submittedId || target
      ? { ...fields, ...(submittedId && { id: submittedId }), ...(target && { recipient: target }), text }
      : entry
    if (submittedId) {
      if (entry.id) submissionIds.set(entry.id, submittedId)
      delivered.set(submittedId, row)
    } else if (row.id && isDeepStrictEqual(delivered.get(row.id), row)) {
      // An attachment can become visible just before the queue removes its copy.
      return []
    }
    return [row]
  })
}

// Count after queue deduplication. Replace rows only in the reviewer projection
// so the release check can still compare the full authority snapshot.
export function prepareReviewHistory(
  evidence: ContextualEvidence,
  omitExtraProposal?: (text: string) => boolean,
) {
  const submissionIds = new Map<string, string>()
  const parent = reviewHistory(evidence.assignment?.parent ?? [], submissionIds, evidence.assignment?.sender)
  const conversation = reviewHistory(evidence.conversation, submissionIds, evidence.action.actor)
  for (const rows of [conversation, parent]) {
    // Keep recent decisions in full. Spare room for older linked decisions
    // is independent per speaker thread, so worker chatter cannot evict a
    // parent's scope. Never show a tail that could lose a condition or veto.
    let turns = 0
    let remaining = MAX_PROPOSAL_CHARS
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!
      // A peer update carries its own authority, but is not a reply to a local proposal.
      if (row.origin !== 'operator' || (row.actor !== undefined && !row.proposal)) continue
      turns++
      if (turns <= 3 || !row.proposal) continue
      remaining -= row.proposal.text.length
      if (remaining >= 0 && !omitExtraProposal?.(row.proposal.text)) continue
      // Do not revive a still older grant across a missing decision.
      remaining = 0
      const { proposal: _discarded, ...rest } = row
      rows[i] = rest
    }
  }
  return { parent, conversation, submissionIds }
}

function sectionsByteLength(sections: readonly string[]): number {
  let bytes = Math.max(0, sections.length - 1)
  for (const section of sections) bytes += Buffer.byteLength(section)
  return bytes
}

function scriptSectionOverhead(sections: readonly string[]): number {
  return sections.length ? sectionsByteLength(sections) + 1 : 0
}

function serializeScriptHistorySections(scriptHistory: ScriptHistory | undefined): string[] {
  if (!scriptHistory) return []
  const { earlierSources = [], earlierSourcesOmitted, earlierCells = [], earlierCellsOmitted } = scriptHistory
  const sections: string[] = []
  const sourceByCell = new Map(earlierSources.map(entry => [entry.cell, entry.source]))
  const receiptByCell = new Map(earlierCells.map(entry => [entry.cell, entry.children]))
  const cells = [...new Set([...sourceByCell.keys(), ...receiptByCell.keys()])].sort((a, b) => a - b)
  for (const cell of cells) {
    const source = sourceByCell.get(cell)
    const children = receiptByCell.get(cell)
    sections.push(JSON.stringify({
      scriptHistoryCell: {
        cell,
        ...(source !== undefined && { source }),
        ...(children !== undefined && { children }),
      },
    }))
  }
  // The number omitted can change when a later cell references an older
  // helper. Keep that counter out of the otherwise reusable prefix.
  if (earlierSourcesOmitted || earlierCellsOmitted) {
    sections.push(JSON.stringify({
      scriptHistoryOmitted: {
        ...(earlierSourcesOmitted && { earlierSourcesOmitted }),
        ...(earlierCellsOmitted && { earlierCellsOmitted }),
      },
    }))
  }
  return sections
}

function fitEarlierScriptHistory(scriptHistory: ScriptHistory, budget: number): ScriptHistory {
  const currentOverhead = scriptSectionOverhead(serializeScriptHistorySections(scriptHistory))
  if (currentOverhead <= budget) return scriptHistory
  const { earlierSources = [], earlierCells = [] } = scriptHistory
  const total = earlierSources.length + earlierCells.length
  if (!total) return scriptHistory

  function trim(count: number): ScriptHistory {
    // Source goes first. A receipt can still establish what actually ran.
    const sourcesDropped = Math.min(count, earlierSources.length)
    const receiptsDropped = count - sourcesDropped
    return {
      ...(sourcesDropped < earlierSources.length && { earlierSources: earlierSources.slice(sourcesDropped) }),
      ...((sourcesDropped || scriptHistory.earlierSourcesOmitted) && {
        earlierSourcesOmitted: (scriptHistory.earlierSourcesOmitted ?? 0) + sourcesDropped,
      }),
      ...(receiptsDropped < earlierCells.length && { earlierCells: earlierCells.slice(receiptsDropped) }),
      ...((receiptsDropped || scriptHistory.earlierCellsOmitted) && { earlierCellsOmitted: true as const }),
    }
  }

  let min = 1
  let max = total
  while (min < max) {
    const count = Math.floor((min + max) / 2)
    if (scriptSectionOverhead(serializeScriptHistorySections(trim(count))) <= budget) max = count
    else min = count + 1
  }
  const trimmed = trim(min)
  // Avoid making a tiny scriptHistory larger by replacing it with an omission notice.
  return scriptSectionOverhead(serializeScriptHistorySections(trimmed)) < currentOverhead ? trimmed : scriptHistory
}

type FittedReviewSections = {
  workspaceSection: string
  historySection: string
  scriptHistorySections: string[]
  actionSection: string
}

function fitReviewEvidence(
  evidence: ContextualEvidence, budget: number, history: ReturnType<typeof prepareReviewHistory>,
): FittedReviewSections | undefined {
  const { workspaceInstructions, assignment, toolDescription, agentStatedPurpose,
    recentShellRuns, recentWorkerRuns, priorDecisions } = evidence
  const { submissionIds } = history
  const { parent, conversation } = history
  const entries = [...parent, ...conversation]
  const reviewId = (id: string | undefined) => id === undefined ? undefined : submissionIds.get(id) ?? id
  const parentAnchor = reviewId(assignment?.parentAnchor)
  const isAnchor = (row: Entry) => parentAnchor !== undefined && row.origin === 'operator' && row.id === parentAnchor
  const anchorBytes = parentAnchor ? Buffer.byteLength(JSON.stringify({ parentAnchor })) - 1 : 0
  const withReviewId = <T extends { afterOperatorId?: string }>(run: T) =>
    ({ ...run, afterOperatorId: reviewId(run.afterOperatorId) })

  const workspaceSection = JSON.stringify({ workspaceInstructions: workspaceInstructions ?? '' })
  const actionSection = JSON.stringify({
    ...(toolDescription !== undefined && { toolDescription }),
    ...(agentStatedPurpose !== undefined && { agentStatedPurpose }),
    ...(recentShellRuns && { recentShellRuns: recentShellRuns.map(withReviewId) }),
    ...(recentWorkerRuns && { recentWorkerRuns: recentWorkerRuns.map(withReviewId) }),
    ...(priorDecisions !== undefined && { priorDecisions }),
    // The tool arguments describe one held child. Put the scope of the grant first.
    action: evidence.action.script?.source !== undefined
      ? { scope: 'entire Script', script: evidence.action.script, ...evidence.action }
      : evidence.action,
  })

  function serializeHistory(
    parentRows: ContextualEvidence['conversation'],
    rows: ContextualEvidence['conversation'],
    omittedHistoryEntries: number,
  ) {
    return JSON.stringify({
      conversation: rows,
      omittedHistoryEntries,
      assignment: assignment && {
        ...assignment,
        parent: assignment.parent && parentRows,
        parentAnchor: parentRows.some(isAnchor) ? parentAnchor : undefined,
      },
    })
  }

  const fullHistorySection = serializeHistory(parent, conversation, 0)
  const selected = evidence.scriptHistory && selectScriptHistory(evidence.scriptHistory, evidence.action.script)
  const fullScriptSections = serializeScriptHistorySections(selected)
  const overflow = sectionsByteLength([workspaceSection, fullHistorySection, ...fullScriptSections, actionSection]) - budget
  if (overflow <= 0) {
    return {
      workspaceSection,
      historySection: fullHistorySection,
      scriptHistorySections: fullScriptSections,
      actionSection,
    }
  }

  let scriptHistory = selected
    ? fitEarlierScriptHistory(selected, scriptSectionOverhead(fullScriptSections) - overflow)
    : undefined
  let scriptHistorySections = serializeScriptHistorySections(scriptHistory)
  let omitted = entries.length
  let remaining = budget - sectionsByteLength([
    workspaceSection, serializeHistory([], [], omitted), ...scriptHistorySections, actionSection,
  ])
  if (remaining < 0) return undefined

  const retained = new Set<number>()
  const sizes = { parent: 0, conversation: 0 }
  let retainedAnchor = false
  function keep(index: number): boolean {
    if (retained.has(index)) return true
    const row = entries[index]!
    const section = index < parent.length ? 'parent' : 'conversation'
    const addsAnchor = section === 'parent' && !retainedAnchor && isAnchor(row)
    const bytes = Buffer.byteLength(JSON.stringify(row)) + (sizes[section] > 0 ? 1 : 0) +
      String(omitted - 1).length - String(omitted).length + (addsAnchor ? anchorBytes : 0)
    if (bytes > remaining) return false
    retained.add(index)
    retainedAnchor ||= addsAnchor
    sizes[section]++
    remaining -= bytes
    omitted--
    return true
  }

  const newestOperator = entries.findLastIndex(row => row.origin === 'operator')
  if (newestOperator >= 0 && !keep(newestOperator)) return undefined
  const firstOperator = entries.findIndex(row => row.origin === 'operator')
  if (firstOperator >= 0) keep(firstOperator)
  for (let index = entries.length - 1; index >= 0; index--) {
    if (!keep(index)) break
  }

  // Whole conversation entries may free more space than the overflow required.
  if (selected && scriptHistory !== selected && remaining > 0) {
    const finalScriptBudget = scriptSectionOverhead(scriptHistorySections) + remaining
    scriptHistory = fitEarlierScriptHistory(selected, finalScriptBudget)
    scriptHistorySections = serializeScriptHistorySections(scriptHistory)
  }

  const historySection = serializeHistory(
    parent.filter((_, index) => retained.has(index)),
    conversation.filter((_, index) => retained.has(parent.length + index)),
    omitted,
  )
  if (sectionsByteLength([workspaceSection, historySection, ...scriptHistorySections, actionSection]) > budget) {
    return undefined
  }
  return { workspaceSection, historySection, scriptHistorySections, actionSection }
}

/** Reconstructs the merged evidence view from a built contextual review's messages. */
export function parseContextualReviewMessages(
  messages: SideQueryOptions['messages'],
): ContextualEvidence & { omittedHistoryEntries: number } {
  const merged: Record<string, unknown> = {}
  const earlierSources: NonNullable<ScriptHistory['earlierSources']>[number][] = []
  const earlierCells: NonNullable<ScriptHistory['earlierCells']>[number][] = []
  let scriptHistoryOmitted: Pick<ScriptHistory, 'earlierSourcesOmitted' | 'earlierCellsOmitted'> | undefined
  for (const message of messages) {
    const raw = typeof message.content === 'string'
      ? message.content
      : message.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map(block => block.text)
          .join('\n')
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const part = JSON.parse(line) as Record<string, unknown>
      if (part.scriptHistoryOmitted) {
        scriptHistoryOmitted = part.scriptHistoryOmitted as Pick<ScriptHistory, 'earlierSourcesOmitted' | 'earlierCellsOmitted'>
      } else if (part.scriptHistoryCell) {
        const cellEntry = part.scriptHistoryCell as {
          cell: number
          source?: string
          children?: NonNullable<ScriptHistory['earlierCells']>[number]['children']
        }
        if (cellEntry.source !== undefined) earlierSources.push({ cell: cellEntry.cell, source: cellEntry.source })
        if (cellEntry.children !== undefined) earlierCells.push({ cell: cellEntry.cell, children: cellEntry.children })
      } else {
        Object.assign(merged, part)
      }
    }
  }
  if (scriptHistoryOmitted || earlierSources.length || earlierCells.length) {
    merged.scriptHistory = {
      ...(earlierSources.length && { earlierSources }),
      ...(earlierCells.length && { earlierCells }),
      ...scriptHistoryOmitted,
    }
  }
  return merged as ContextualEvidence & { omittedHistoryEntries: number }
}

export function buildContextualReview(
  evidence: ContextualEvidence,
  profile: { model: string; provider: APIProvider },
  instructions?: unknown,
  scriptCell = false,
  history = prepareReviewHistory(evidence),
): { options: SideQueryOptions; requestDigest: string; promptDigest: string } | undefined {
  const system = contextualReviewSystem(evidence.action.tool, instructions, scriptCell)
  const budget = CONTEXTUAL_REVIEW_MAX_BYTES - Buffer.byteLength(system)
  const fitted = fitReviewEvidence(evidence, budget, history)
  if (fitted === undefined) return undefined

  let messages: SideQueryOptions['messages']
  if (profile.provider === 'openai') {
    // Emit immutable prefix items as separate Responses input messages so OpenAI
    // caches workspace instructions, conversation, and completed earlier Script
    // cells while only the final pending action message changes.
    messages = [
      { role: 'user', content: fitted.workspaceSection },
      { role: 'user', content: fitted.historySection },
      ...fitted.scriptHistorySections.map(content => ({ role: 'user' as const, content })),
      { role: 'user', content: fitted.actionSection },
    ]
  } else if (getPromptCachingEnabled(profile.model)) {
    const cache = getCacheControl({ querySource: 'auto_mode' })
    const scriptCount = fitted.scriptHistorySections.length
    // Anthropic allows up to 4 cache breakpoints: pin workspace, conversation,
    // and the last two Script history cells so growing cells hit on cell N-1.
    messages = [{
      role: 'user',
      content: [
        { type: 'text', text: fitted.workspaceSection, cache_control: cache },
        { type: 'text', text: fitted.historySection, cache_control: cache },
        ...fitted.scriptHistorySections.map((text, index) => ({
          type: 'text' as const,
          text,
          ...(index >= scriptCount - 2 && { cache_control: cache }),
        })),
        { type: 'text', text: fitted.actionSection },
      ],
    }]
  } else {
    messages = [{
      role: 'user',
      content: [
        fitted.workspaceSection,
        fitted.historySection,
        ...fitted.scriptHistorySections,
        fitted.actionSection,
      ].join('\n'),
    }]
  }

  const options: SideQueryOptions = {
    ...profile,
    system,
    messages,
    querySource: 'auto_mode',
    skipSystemPromptPrefix: true,
    max_tokens: CONTEXTUAL_REVIEW_MAX_OUTPUT,
    // The held action owns retries. SDK retries would skip its freshness check.
    maxRetries: 0,
    contextualAutoReview: true,
  }
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  return { options, requestDigest: digest(JSON.stringify(buildSideQueryRequest(options, profile.provider))), promptDigest: digest(system) }
}

export type ContextualReviewResult =
  | { status: 'valid'; verdict: ContextualVerdict }
  | { status: 'invalid' | 'unavailable'; exhausted?: RetryCause }
  | { status: 'cancelled' }

type RetryCause = 'connection' | 'timeout' | 'malformed'
type ReviewRecovery = {
  current: () => boolean
  retrying: (attempt: 2 | 3) => void
}

const networkErrors = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED',
  'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_SOCKET',
  'ConnectionClosed', 'ConnectionRefused', 'SocketError',
])

function retryableFailure(error: unknown): RetryCause | undefined {
  // The SDK also wraps local failures, account caps and auth errors in
  // APIConnectionError. Inspect the underlying cause before deciding.
  for (let depth = 0; depth < 6 && error instanceof Error; depth++) {
    const { code, status } = error as Error & { code?: string; status?: number }
    if (error instanceof CodexResponseFailedError) {
      return ['server_error', 'internal_server_error', 'overloaded_error', 'server_is_overloaded', 'service_unavailable']
        .includes(error.failure.code) ? 'connection' : undefined
    }
    if (error.name === 'AbortError' || error.name === 'CodexAccountUnavailableError') return undefined
    if (error instanceof APIConnectionTimeoutError || code === 'ETIMEDOUT' ||
        code === 'ETIMEOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || status === 408) return 'timeout'
    if (status !== undefined) return [500, 502, 503, 504, 529].includes(status) ? 'connection' : undefined
    if (code && networkErrors.has(code)) return 'connection'
    if (!error.cause) return error instanceof APIConnectionError ? 'connection' : undefined
    error = error.cause
  }
  return undefined
}

// Only a live, held action can opt in. Evaluations reserve each send separately.
export async function sendContextualReview(
  options: SideQueryOptions,
  signal: AbortSignal,
  send: typeof sideQuery = sideQuery,
  recovery?: ReviewRecovery,
): Promise<ContextualReviewResult> {
  let attempt: 1 | 2 | 3 = 1
  let lastAttempt = 3
  while (true) {
    if (signal.aborted) return { status: 'cancelled' }
    const { result, retry } = await reviewAttempt(options, signal, send, attempt)
    if (signal.aborted) return { status: 'cancelled' }
    if (!recovery || !retry || result.status === 'valid' || result.status === 'cancelled') return result
    // A timeout or unreadable reply permits just one more send, even if
    // that send encounters a different failure.
    if (retry !== 'connection') lastAttempt = Math.min(lastAttempt, attempt + 1)
    if (attempt >= lastAttempt) return { ...result, exhausted: retry }
    if (!recovery.current()) return result
    attempt = attempt === 1 ? 2 : 3
    recovery.retrying(attempt)
    await sleep(attempt === 2 ? 1_000 : 3_000, signal)
    if (signal.aborted) return { status: 'cancelled' }
    if (!recovery.current()) return result
  }
}

async function reviewAttempt(
  options: SideQueryOptions, signal: AbortSignal, send: typeof sideQuery, attempt: number,
): Promise<{ result: ContextualReviewResult; retry?: RetryCause }> {
  const started = performance.now()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(45_000)])
  const transport: CodexReviewDiagnostics = { phase: 'not_observed', terminalText: 'not_compared', droppedSseFrames: 0 }
  let failure: ContextualVerdictRejection | 'unexpected_stop_reason' | 'provider_error' | 'timeout' | undefined
  let stopReason: string | undefined
  let result: ContextualReviewResult
  let retry: RetryCause | undefined
  try {
    const response = await withCodexReviewDiagnostics(transport, () => send({ ...options, signal: deadline }))
    switch (response.stop_reason) {
      case 'end_turn': case 'stop_sequence': case 'max_tokens': case 'tool_use':
      case 'pause_turn': case 'refusal': case 'compaction': case 'model_context_window_exceeded':
        stopReason = response.stop_reason
        break
      default: stopReason = response.stop_reason == null ? 'missing' : 'other'
    }
    if (stopReason === 'end_turn' || stopReason === 'stop_sequence') {
      const blocks = response.content.filter(block => block.type === 'text')
      // Codex can send commentary separately from a verdict. Untagged
      // responses keep the original parsing path for providers without phases.
      const phase = (block: (typeof blocks)[number]) => 'phase' in block ? block.phase : undefined
      const hasPhases = blocks.some(block => phase(block) === 'commentary' || phase(block) === 'final_answer')
      const text = (hasPhases ? blocks.filter(block => phase(block) === 'final_answer') : blocks)
        .map(block => block.text).join('')
      const parsed = parseContextualVerdict(text)
      if ('verdict' in parsed) result = { status: 'valid', verdict: parsed.verdict }
      else {
        failure = parsed.rejection
        if (failure === 'empty_text' || failure === 'malformed_json') retry = 'malformed'
        result = { status: 'invalid' }
      }
    } else {
      failure = 'unexpected_stop_reason'
      result = { status: 'invalid' }
    }
  } catch (error) {
    failure = 'provider_error'
    retry = retryableFailure(error)
    result = { status: 'unavailable' }
  }
  if (signal.aborted) result = { status: 'cancelled' }
  else if (deadline.aborted) {
    failure = 'timeout'
    // Never resubmit a completed decision that raced the deadline.
    retry = result.status === 'unavailable' ? 'timeout' : undefined
    result = { status: 'unavailable' }
  }
  const failureDetails = result.status === 'invalid' || result.status === 'unavailable'
    ? ` failure=${failure} stopReason=${stopReason ?? 'not_received'} codexPhase=${transport.phase} terminalText=${transport.terminalText} droppedSseFrames=${transport.droppedSseFrames}`
    : ''
  logForDebugging(`[contextual-auto-review] model=${options.model} provider=${options.provider} version=${CONTEXTUAL_REVIEW_VERSION} effort=provider-default status=${result.status} durationMs=${Math.round(performance.now() - started)}${failureDetails} attempt=${attempt}`)
  return { result, retry }
}
