import { expect, test } from 'bun:test'
import { runContextualAutoFixture as run } from './contextualAutoHarness.fixture.js'

for (const late of ['narration', 'message', 'withdrawal', 'stopped']) {
  test(`a linked worker with a follow-up operator reply handles later ${late}`, async () => {
    const proof = await run(`native-subagent-linked-follow-up-${late}`)
    const reviews = proof.requests.filter((request: { tool: string }) => request.tool === 'Bash')
    // A message during the review is read by a second one. Stop needs none.
    expect(reviews).toHaveLength(late === 'message' || late === 'withdrawal' ? 2 : 1)
    expect(reviews[0].content.action.script).toBeDefined()
    expect(reviews[0].content.assignment.parent).toContainEqual(expect.objectContaining({
      origin: 'operator', text: 'Yes, a brief summary.',
      proposal: expect.objectContaining({ text: 'Would you like a brief summary when the check finishes?' }),
    }))
    expect(proof.prompts).toHaveLength(0)
    expect(proof.effect).toBe(late === 'narration' || late === 'message' ? 'effect' : null)
  }, 30_000)
}
