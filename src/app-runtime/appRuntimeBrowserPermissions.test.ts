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

for (const { suffix, paneAtCheck, dispatches } of [
  { suffix: '', paneAtCheck: 'selected', dispatches: 1 },
  { suffix: '-hidden', paneAtCheck: 'hidden', dispatches: 1 },
  { suffix: '-denied', paneAtCheck: 'closed', dispatches: 0 },
]) {
  test(`contextual navigation distinguishes ${paneAtCheck} sidebar visibility from screen takeover`, async () => {
    const proof = await run(`native-browser-navigate${suffix}`)
    expect(proof.requests).toHaveLength(1)
    expect(proof.requests[0]).toMatchObject({ contextual: true, tool: 'BrowserNavigate' })
    const action = proof.requests[0].content.action
    expect(action.execution.resolvedAction).toMatchObject({
      description: 'navigate to http://localhost:3000/settings',
      paneAtCheck,
    })
    expect(action.effect).toContain('right sidebar of the existing Cat Code window')
    expect(action.effect).toContain('reveal a visible browser pane')
    expect(action.effect).toContain('does not control the personal browser, move the system cursor, raise or activate a window, or request foreground keyboard focus')
    expect(proof.browserDescriptions).toBe(1)
    expect(proof.browserCalls).toBe(dispatches)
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
