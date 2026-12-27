import { expect, test } from 'bun:test'
import { runContextualAutoFixture as run } from './contextualAutoHarness.fixture.js'

for (const withdrawn of [false, true]) {
  const suffix = withdrawn ? 'withdrawal' : 'narration'
  test(`a linked worker with a follow-up operator reply handles later ${suffix}`, async () => {
    const proof = await run(`native-subagent-linked-follow-up-${suffix}`)
    const [review] = proof.requests.filter((request: { tool: string }) => request.tool === 'Bash')
    expect(review?.content.action.script).toBeDefined()
    expect(review.content.assignment.parent).toContainEqual(expect.objectContaining({
      origin: 'operator', text: 'Yes, a brief summary.',
      proposal: expect.objectContaining({ text: 'Would you like a brief summary when the check finishes?' }),
    }))
    expect(proof.prompts).toHaveLength(0)
    expect(proof.effect).toBe(withdrawn ? null : 'effect')
  }, 30_000)
}
