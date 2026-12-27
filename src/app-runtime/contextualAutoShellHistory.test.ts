import { expect, test } from 'bun:test'
import { runContextualAutoFixture as run } from './contextualAutoHarness.fixture.js'

test('a held Script receives the paired terminal state of a background Bash task', async () => {
  const proof = await run('native-shell-task-review')
  const review = proof.requests.find((request: { content: { action: { script?: unknown } } }) => request.content.action.script)
  expect(review?.content.recentShellRuns).toContainEqual(expect.objectContaining({
    attempt: 'action-0', outcome: 'background', backgroundStatus: 'failed',
  }))
  expect(JSON.stringify(review.content)).not.toContain('PRIVATE_SHELL_LOG')
  expect(proof.prompts).toHaveLength(0)
  expect(proof.effect).toBe('effect')
}, 30_000)
