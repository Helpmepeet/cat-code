import { expect, test } from 'bun:test'
import { runContextualAutoFixture as run } from './contextualAutoHarness.fixture.js'

for (const path of ['foreground', 'background']) {
  for (const outcome of ['interrupted', 'malformed', 'unavailable', 'blocked', 'allowed']) {
    test(`${path} Agent handoff reports ${outcome} review accurately`, async () => {
      const proof = await run(`native-agent-handoff-${path}-${outcome}`)
      const background = path === 'background'
      const toolResult = proof.transcript.find((row: { toolUseResult?: { status: string } }) =>
        row.toolUseResult?.status === (background ? 'async_launched' : 'completed'))?.toolUseResult
      expect(toolResult).toBeDefined()
      expect(proof.agentHandoffReviews).toBeGreaterThan(0)
      const output: string = background ? proof.agentHandoffNotification
        : toolResult.content.map((block: { text: string }) => block.text).join('\n')
      expect(output).toContain('Fixture worker completed its review.')
      if (outcome === 'blocked') {
        expect(output).toContain('SECURITY WARNING')
        expect(output).toContain('Fixture policy match')
      } else {
        expect(output).not.toContain('SECURITY WARNING')
        if (outcome === 'allowed') expect(output).toBe('Fixture worker completed its review.')
        else expect(output).toMatch(/verify the sub-agent.s actions and output/i)
      }
    }, 30_000)
  }
}
