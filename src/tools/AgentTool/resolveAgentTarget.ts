import { stat } from 'fs/promises'
import { getSdkBetas, getSessionId } from '../../bootstrap/state.js'
import { resolveWorkerAgentTarget } from '../../utils/workerState.js'
import type { AppState } from '../../state/AppStateStore.js'
import { isLocalAgentTask } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { isMainSessionTask } from '../../tasks/LocalMainSessionTask.js'
import type { Message } from '../../types/message.js'
import { asAgentId, toAgentId } from '../../types/ids.js'
import { getContextWindowForModel } from '../../utils/context.js'
import {
  getAgentTranscript,
  getAgentTranscriptForSession,
  getAgentTranscriptPath,
  listAgentMetadataForSession,
  readAgentMetadata,
  readAgentMetadataForSession,
} from '../../utils/sessionStorage.js'
import { getTokenCountFromUsage, getTokenUsage } from '../../utils/tokens.js'
import { parseLocalRecipient, recipientNameKey } from '../../utils/recipientIdentity.js'

export type ResolvedAgentTarget = {
  agentId: string
  sourceSessionId: string
}

type AgentTargetOptions = {
  agentId: string
  appState: Pick<AppState, 'agentNameRegistry' | 'tasks'>
  sourceSessionId?: string
}

function shortAgentId(agentId: string): string {
  return agentId.length <= 12 ? agentId : `${agentId.slice(0, 12)}...`
}

const HINT_FLOOR_TOKENS = 1000

function shouldRenderContextSize(contextTokens: number | undefined): boolean {
  if (typeof contextTokens !== 'number' || contextTokens < HINT_FLOOR_TOKENS) {
    return false
  }
  return true
}

function formatKTokens(tokens: number, approximate: boolean): string {
  return `${approximate ? '~' : ''}${Math.round(tokens / 1000)}k`
}

function formatContextSize(
  contextTokens: number,
  contextWindowTokens: number | undefined,
): string {
  const used = formatKTokens(contextTokens, true)
  if (typeof contextWindowTokens === 'number' && contextWindowTokens > 0) {
    const max = formatKTokens(contextWindowTokens, false)
    const percent = Math.round((contextTokens / contextWindowTokens) * 100)
    return `${used} / ${max} tokens (${percent}%)`
  }
  return `${used} tokens`
}

/**
 * Render a resolved target's context size as a short pre-action decision hint.
 * Empty string when the size is unknown OR small enough not to matter, so the
 * hint only fires when context size is actually decision-relevant and callers
 * can append it unconditionally.
 */
export function formatContextSizeHint(
  contextTokens: number | undefined,
  contextWindowTokens?: number,
): string {
  // Below this, replaying the transcript is cheap and the size shouldn't sway
  // resume-vs-spawn — surfacing "~2 tokens" would be noise, not signal.
  if (!shouldRenderContextSize(contextTokens)) return ''
  return ` Its context was ${formatContextSize(contextTokens, contextWindowTokens)}; if that's already large, a fresh agent may be cheaper than resuming.`
}

/**
 * Render a neutral post-action context note after ResumeAgent has already
 * scheduled the background run.
 */
export function formatResumedContextNotice(
  contextTokens: number | undefined,
  contextWindowTokens?: number,
): string {
  if (!shouldRenderContextSize(contextTokens)) return ''
  return ` Previous context: ${formatContextSize(contextTokens, contextWindowTokens)}.`
}

function normalizeAgentTarget(input: string): string {
  return parseLocalRecipient(input).target
}

/**
 * Case-insensitive lookup against the live name→agentId registry. New
 * allocations key collisions on `recipientNameKey`, so a registered display
 * name like "Turing" must still resolve when a caller types "@turing".
 */
function lookupAgentNameRegistry(
  registry: ReadonlyMap<string, string>,
  target: string,
): string | undefined {
  const direct = registry.get(target)
  if (direct) return direct
  const key = recipientNameKey(target)
  for (const [name, id] of registry) {
    if (recipientNameKey(name) === key) return id
  }
  return undefined
}

export async function displayNameForAgent({
  agentId,
  appState,
  sourceSessionId,
}: AgentTargetOptions): Promise<string> {
  for (const [name, id] of appState.agentNameRegistry) {
    if (id === agentId) return `@${name}`
  }

  const currentSessionId = getSessionId()
  const metadata =
    sourceSessionId && sourceSessionId !== currentSessionId
      ? await readAgentMetadataForSession(sourceSessionId, asAgentId(agentId))
      : await readAgentMetadata(asAgentId(agentId))
  if (metadata?.agentName) return `@${metadata.agentName}`
  if (metadata?.description) return metadata.description

  const task = appState.tasks[agentId]
  if (task && 'description' in task && typeof task.description === 'string') {
    return task.description
  }

  return shortAgentId(agentId)
}

export type ContextStats = {
  contextTokens?: number
  contextWindowTokens?: number
}

function contextWindowTokensForModel(model: string | undefined): number | undefined {
  if (!model || model === 'inherit') return undefined
  const contextWindow = getContextWindowForModel(model, getSdkBetas())
  return contextWindow > 0 ? contextWindow : undefined
}

function contextStatsFromMessages(messages: Message[]): ContextStats {
  let i = messages.length - 1
  while (i >= 0) {
    const message = messages[i]
    const usage = message ? getTokenUsage(message) : undefined
    if (usage) {
      return {
        contextTokens: getTokenCountFromUsage(usage),
        contextWindowTokens:
          message?.type === 'assistant'
            ? contextWindowTokensForModel(message.message.model)
            : undefined,
      }
    }
    i--
  }
  return {}
}

/**
 * Best-effort current context size of an agent, in tokens. Prefers the live
 * task's progress counter (already in memory, no I/O); falls back to the last
 * API response in the on-disk transcript for evicted/terminated agents. Never
 * throws — returns empty stats when the size can't be determined.
 */
export async function contextStatsForAgent({
  agentId,
  appState,
  sourceSessionId,
  messages,
}: AgentTargetOptions & { messages?: Message[] }): Promise<ContextStats> {
  const task = appState.tasks[agentId]
  const transcriptStats = async (): Promise<ContextStats> => {
    try {
      // Resume already loaded the authoritative transcript after flushing.
      if (messages !== undefined) return contextStatsFromMessages(messages)
      const currentSessionId = getSessionId()
      const transcript =
        sourceSessionId && sourceSessionId !== currentSessionId
          ? await getAgentTranscriptForSession(sourceSessionId, asAgentId(agentId))
          : await getAgentTranscript(asAgentId(agentId))
      return transcript ? contextStatsFromMessages(transcript.messages) : {}
    } catch {
      return {}
    }
  }

  if (isLocalAgentTask(task) && !isMainSessionTask(task)) {
    // Full context size (input + cache + output of the last response) — the
    // amount that would be replayed on resume. NOT progress.tokenCount, which
    // is a display-oriented counter (drops cache reads, sums all output) and
    // can diverge ~2x from real context size.
    const tokens = task.progress?.contextTokenCount
    if (typeof tokens === 'number' && tokens > 0) {
      const contextWindowTokens = contextWindowTokensForModel(task.model)
      if (contextWindowTokens) {
        return {
          contextTokens: tokens,
          contextWindowTokens,
        }
      }
      const fallback = await transcriptStats()
      return {
        contextTokens: tokens,
        contextWindowTokens: fallback.contextWindowTokens,
      }
    }
  }

  return await transcriptStats()
}

async function transcriptExistsForCurrentSession(agentId: string): Promise<boolean> {
  try {
    await stat(getAgentTranscriptPath(asAgentId(agentId)))
    return true
  } catch {
    return false
  }
}

/** Resolve identity without loading a worker's conversation for display hints. */
export async function resolveAgentTarget({
  input,
  appState,
  sessionId,
}: {
  input: string
  appState: Pick<AppState, 'agentNameRegistry' | 'tasks'>
  sessionId: string
}): Promise<ResolvedAgentTarget | null> {
  const target = normalizeAgentTarget(input)
  if (target.length === 0) return null

  const registered = lookupAgentNameRegistry(appState.agentNameRegistry, target)
  if (registered) {
    return { agentId: registered, sourceSessionId: sessionId }
  }

  const durableTarget = await resolveWorkerAgentTarget(sessionId, target)
  if (durableTarget) {
    return {
      agentId: durableTarget.agentId,
      sourceSessionId: durableTarget.originSessionId,
    }
  }

  const targetKey = recipientNameKey(target)
  const metadataMatches = (await listAgentMetadataForSession(sessionId)).filter(
    entry =>
      entry.metadata.agentName !== undefined &&
      recipientNameKey(entry.metadata.agentName) === targetKey,
  )
  if (metadataMatches.length > 1) return null
  const metadataTarget = metadataMatches[0]
  if (metadataTarget) {
    return { agentId: metadataTarget.agentId, sourceSessionId: sessionId }
  }

  const rawAgentId = toAgentId(target)
  if (!rawAgentId) {
    return null
  }

  const liveTask = appState.tasks[rawAgentId]
  const hasLiveLocalAgentTask =
    isLocalAgentTask(liveTask) && !isMainSessionTask(liveTask)
  if (
    !hasLiveLocalAgentTask &&
    !(await transcriptExistsForCurrentSession(rawAgentId))
  ) {
    return null
  }

  return { agentId: rawAgentId, sourceSessionId: sessionId }
}
