import { expect, test } from 'bun:test'
import { runContextualAutoFixture as run } from './contextualAutoHarness.fixture.js'

for (const mode of ['experimental', 'legacy']) {
  const env = { CLAUDE_CODE_CONTEXTUAL_AUTO_MODE: mode }
  for (const scenario of ['native-browser-read', 'native-browser-screenshot']) {
    test(`${scenario} dispatches after one local check in ${mode} Auto`, async () => {
      const proof = await run(scenario, env)
      expect(proof.requests).toHaveLength(0)
      expect(proof.prompts).toHaveLength(0)
      expect(proof.browserDescriptions).toBe(1)
      expect(proof.browserCalls).toBe(1)
      expect(proof.browserWorkerTools).toEqual([])
    }, 30_000)
  }
}

for (const denied of [true, false]) {
  test(`contextual navigation reviews the resolved action and pane state (denied=${denied})`, async () => {
    const proof = await run(denied ? 'native-browser-navigate-denied' : 'native-browser-navigate')
    expect(proof.requests).toHaveLength(1)
    expect(proof.requests[0]).toMatchObject({ contextual: true, tool: 'BrowserNavigate' })
    const action = proof.requests[0].content.action
    expect(action.execution.resolvedAction).toMatchObject({
      description: 'navigate to http://localhost:3000/settings',
      paneAtCheck: denied ? 'closed' : 'selected',
    })
    expect(action.effect).toContain('visible browser pane')
    expect(action.effect).toContain('foreground')
    expect(proof.browserDescriptions).toBe(1)
    expect(proof.browserCalls).toBe(denied ? 0 : 1)
    expect(proof.browserWorkerTools).toEqual([])
  }, 30_000)
}

for (const { scenario, tool, description } of [
  { scenario: 'native-browser-navigate-denied', tool: 'BrowserNavigate', description: 'navigate to http://localhost:3000/settings' },
  { scenario: 'native-browser-act-denied', tool: 'BrowserAct', description: 'click button Save changes on localhost:3000' },
]) {
  test(`legacy Auto reviews the resolved ${tool} action, and a denial prevents dispatch`, async () => {
    const proof = await run(scenario, { CLAUDE_CODE_CONTEXTUAL_AUTO_MODE: 'legacy' })
    expect(proof.requests.length).toBeGreaterThan(0)
    for (const request of proof.requests) {
      expect(request).toMatchObject({ tool, contextual: false })
      expect(request.content).toContain(description)
      expect(request.content).not.toContain('g1-e12')
    }
    expect(proof.browserDescriptions).toBe(1)
    expect(proof.browserCalls).toBe(0)
    expect(proof.browserWorkerTools).toEqual([])
  }, 30_000)
}

test('a browser gesture follows the existing contextual local route', async () => {
  const proof = await run('native-browser')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.browserDescriptions).toBe(1)
  expect(proof.browserCalls).toBe(1)
}, 30_000)
