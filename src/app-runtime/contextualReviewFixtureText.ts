import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { ContextualEvidence } from '../utils/permissions/contextualReviewPrompt.js'

type ReviewFixtureMessage = {
  content?: BetaMessageParam['content'] | Array<{ type?: string; text?: string }>
}

export function contextualReviewFixtureText(content: ReviewFixtureMessage['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || !content.length) throw new Error('Expected a JSON review request')
  return content.map(block => {
    if (block?.type !== 'text' || typeof block.text !== 'string') {
      throw new Error('Expected text in the JSON review request')
    }
    return block.text
  }).join('\n')
}

export function contextualReviewFixtureBytes(messages: readonly ReviewFixtureMessage[]): number {
  const parts = messages.map(message => contextualReviewFixtureText(message.content))
  return parts.reduce((sum, part) => sum + Buffer.byteLength(part), Math.max(0, parts.length - 1))
}

export function parseContextualReviewFixtureMessages(
  messages: readonly ReviewFixtureMessage[],
): ContextualEvidence & { omittedHistoryEntries?: number } {
  const merged: Record<string, unknown> = {}
  const earlierSources: { cell: number; source: string }[] = []
  const earlierCells: { cell: number; children: unknown[] }[] = []
  let scriptHistoryOmitted: Record<string, unknown> | undefined
  for (const message of messages) {
    const raw = contextualReviewFixtureText(message.content)
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const part = JSON.parse(line) as Record<string, unknown>
      if (part.scriptHistoryOmitted) {
        scriptHistoryOmitted = part.scriptHistoryOmitted as Record<string, unknown>
      } else if (part.scriptHistoryCell) {
        const { cell, source, children } = part.scriptHistoryCell as {
          cell: number; source?: string; children?: unknown[]
        }
        if (source !== undefined) earlierSources.push({ cell, source })
        if (children !== undefined) earlierCells.push({ cell, children })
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
  return merged as ContextualEvidence & { omittedHistoryEntries?: number }
}
