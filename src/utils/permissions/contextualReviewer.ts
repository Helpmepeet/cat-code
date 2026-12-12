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
import {
  CONTEXTUAL_REVIEW_MAX_BYTES,
  CONTEXTUAL_REVIEW_MAX_OUTPUT,
  CONTEXTUAL_REVIEW_VERSION,
  contextualReviewSystem,
  parseContextualVerdict,
  type ContextualEvidence,
  type ContextualVerdict,
  type ContextualVerdictRejection,
} from './contextualReviewPrompt.js'

export function contextualReviewerProfile(configuredModel: string) {
  const provider = resolveRequestProvider(configuredModel, getConfiguredAnthropicProvider())
  const model = normalizeModelStringForAPI(parseUserSpecifiedModel(configuredModel, provider))
  return { provider, model, effort: 'provider-default' as const }
}

type Entry = ContextualEvidence['conversation'][number]
type ScriptEvidence = NonNullable<ContextualEvidence['action']['script']>

function reviewHistory(entries: ContextualEvidence['conversation'], submissionIds: Map<string, string>) {
  const delivered = new Map<string, Entry>()
  return entries.flatMap(entry => {
    // Selected-option entries are assistant prose. Coordinator correspondence
    // shares that origin but is identified separately by the engine.
    if (entry.origin === 'assistant' && entry.actor !== 'coordinator') return []
    const { submittedId, ...fields } = entry
    const row = submittedId ? { ...fields, id: submittedId } : entry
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
export function prepareReviewHistory(evidence: ContextualEvidence) {
  const submissionIds = new Map<string, string>()
  const parent = reviewHistory(evidence.assignment?.parent ?? [], submissionIds)
  const conversation = reviewHistory(evidence.conversation, submissionIds)
  let turns = 0
  for (const rows of [conversation, parent]) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!
      if (row.origin !== 'operator') continue
      turns++
      if (turns <= 3 || !row.proposal) continue
      const { proposal: _discarded, ...rest } = row
      rows[i] = rest
    }
  }
  return { parent, conversation, submissionIds }
}

// Scan retained proposals for credentials before shortening them. Cutting off
// an opening key marker could otherwise expose the tail of a private key.
function shortenProposal(row: Entry): Entry {
  const { proposal } = row
  if (!proposal || proposal.text.length <= 2_000) return row
  return { ...row, proposal: { ...proposal, text: proposal.text.slice(-2_000), truncated: true } }
}

function fitEarlierScriptCells(script: ScriptEvidence, budget: number): ScriptEvidence {
  if (Buffer.byteLength(JSON.stringify(script)) <= budget) return script
  const { earlierSources = [], earlierCells = [], ...current } = script
  const total = earlierSources.length + earlierCells.length
  if (!total) return script

  function trim(count: number) {
    // Source goes first. A receipt can still establish what actually ran.
    const sourcesDropped = Math.min(count, earlierSources.length)
    const receiptsDropped = count - sourcesDropped
    return {
      ...current,
      ...(sourcesDropped < earlierSources.length && { earlierSources: earlierSources.slice(sourcesDropped) }),
      ...(sourcesDropped > 0 && { earlierSourcesOmitted: sourcesDropped }),
      ...(receiptsDropped < earlierCells.length && { earlierCells: earlierCells.slice(receiptsDropped) }),
      ...(receiptsDropped > 0 && { earlierCellsOmitted: true as const }),
    }
  }

  let min = 1
  let max = total
  while (min < max) {
    const count = Math.floor((min + max) / 2)
    if (Buffer.byteLength(JSON.stringify(trim(count))) <= budget) max = count
    else min = count + 1
  }
  return trim(min)
}

function fitReviewEvidence(
  evidence: ContextualEvidence, budget: number, history: ReturnType<typeof prepareReviewHistory>,
): string | undefined {
  const { workspaceInstructions, assignment, toolDescription, agentStatedPurpose,
    recentShellRuns, priorDecisions } = evidence
  const { submissionIds } = history
  const parent = history.parent.map(shortenProposal)
  const conversation = history.conversation.map(shortenProposal)
  const entries = [...parent, ...conversation]
  const reviewId = (id: string | undefined) => id === undefined ? undefined : submissionIds.get(id) ?? id
  const parentAnchor = reviewId(assignment?.parentAnchor)
  const isAnchor = (row: Entry) => parentAnchor !== undefined && row.origin === 'operator' && row.id === parentAnchor
  const anchorBytes = parentAnchor ? Buffer.byteLength(JSON.stringify({ parentAnchor })) - 1 : 0
  const shellRuns = recentShellRuns?.map(run => ({ ...run, afterOperatorId: reviewId(run.afterOperatorId) }))

  function serialize(
    parentRows: ContextualEvidence['conversation'],
    rows: ContextualEvidence['conversation'],
    omittedHistoryEntries: number,
    action: ContextualEvidence['action'],
  ) {
    return JSON.stringify({
      workspaceInstructions: workspaceInstructions ?? '',
      conversation: rows,
      omittedHistoryEntries,
      assignment: assignment && {
        ...assignment,
        parent: assignment.parent && parentRows,
        parentAnchor: parentRows.some(isAnchor) ? parentAnchor : undefined,
      },
      action, toolDescription, agentStatedPurpose,
      recentShellRuns: shellRuns, priorDecisions,
    })
  }

  const full = serialize(parent, conversation, 0, evidence.action)
  const overflow = Buffer.byteLength(full) - budget
  if (overflow <= 0) return full

  const script = evidence.action.script
  let action = script ? { ...evidence.action,
    script: fitEarlierScriptCells(script, Buffer.byteLength(JSON.stringify(script)) - overflow),
  } : evidence.action
  let omitted = entries.length
  let remaining = budget - Buffer.byteLength(serialize([], [], omitted, action))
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
  if (script && action.script && action.script !== script && remaining > 0) {
    const finalScriptBudget = Buffer.byteLength(JSON.stringify(action.script)) + remaining
    action = { ...action, script: fitEarlierScriptCells(script, finalScriptBudget) }
  }

  return serialize(
    parent.filter((_, index) => retained.has(index)),
    conversation.filter((_, index) => retained.has(parent.length + index)),
    omitted,
    action,
  )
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
  const content = fitReviewEvidence(evidence, budget, history)
  if (content === undefined) return undefined
  const workspacePrefix = `{"workspaceInstructions":${JSON.stringify(evidence.workspaceInstructions ?? '')},`
  const useCache = profile.provider !== 'openai' && getPromptCachingEnabled(profile.model)
  const options: SideQueryOptions = {
    ...profile,
    system,
    messages: [{
      role: 'user',
      content: useCache ? [
        { type: 'text', text: workspacePrefix, cache_control: getCacheControl({ querySource: 'auto_mode' }) },
        { type: 'text', text: content.slice(workspacePrefix.length) },
      ] : content,
    }],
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
      return ['server_error', 'internal_server_error', 'overloaded_error', 'service_unavailable']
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
