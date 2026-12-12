import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'

export function contextualReviewFixtureText(content: BetaMessageParam['content'] | undefined): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || !content.length) throw new Error('Expected a JSON review request')
  return content.map(block => {
    if (block?.type !== 'text' || typeof block.text !== 'string') {
      throw new Error('Expected text in the JSON review request')
    }
    return block.text
  }).join('')
}
