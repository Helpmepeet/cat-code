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

test('contextual Auto skips review only with a restricted same-origin dispatch', async () => {
  const proof = await run('native-browser-navigate')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.browserDescriptions).toBe(1)
  expect(proof.browserDispatches).toEqual([{ action: 'navigate', target: 'http://localhost:3000/settings', scoped: true }])
  expect(proof.browserWorkerTools).toEqual([])
}, 30_000)

for (const { suffix, paneAtCheck, dispatches, description } of [
  { suffix: '-hidden', paneAtCheck: 'hidden', dispatches: 1, description: 'navigate to http://localhost:3000/settings' },
  { suffix: '-denied', paneAtCheck: 'closed', dispatches: 0, description: 'navigate to http://localhost:3000/settings' },
  { suffix: '-cross-origin', paneAtCheck: 'selected', dispatches: 1, description: 'navigate to http://localhost:3001/settings' },
  { suffix: '-history', paneAtCheck: 'selected', dispatches: 1, description: 'reload on http://localhost:3000/current' },
]) {
  test(`contextual navigation reviews ${suffix.slice(1)} and distinguishes the sidebar from screen takeover`, async () => {
    const proof = await run(`native-browser-navigate${suffix}`)
    expect(proof.requests).toHaveLength(1)
    expect(proof.requests[0]).toMatchObject({ contextual: true, tool: 'BrowserNavigate' })
    const action = proof.requests[0].content.action
    expect(action.execution.resolvedAction).toMatchObject({
      description, paneAtCheck,
    })
    expect(action.effect).toContain('right sidebar of the existing Cat Code window')
    expect(action.effect).toContain('reveal a visible browser pane')
    expect(action.effect).toContain('does not control the personal browser, move the system cursor, raise or activate a window, or request foreground keyboard focus')
    expect(proof.browserDescriptions).toBe(1)
    expect(proof.browserCalls).toBe(dispatches)
    expect(proof.browserDispatches.every(({ scoped }: { scoped: boolean }) => !scoped)).toBe(true)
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

for (const mode of ['legacy', 'shadow']) {
  test('selected same-origin navigation retains ordinary review and dispatch in ' + mode + ' Auto', async () => {
    const proof = await run('native-browser-navigate', { CLAUDE_CODE_CONTEXTUAL_AUTO_MODE: mode })
    expect(proof.requests.some((request: { contextual: boolean }) => !request.contextual)).toBe(true)
    expect(proof.requests.some((request: { contextual: boolean }) => request.contextual)).toBe(mode === 'shadow')
    expect(proof.browserDispatches).toEqual([{ action: 'navigate', target: 'http://localhost:3000/settings', scoped: false }])
  }, 30_000)
}

for (const [suffix, prompts, descriptions] of [['manual', 1, 1], ['rule-ask', 1, 1], ['rule-deny', 0, 0]] as const) {
  test('same-origin navigation still honors ' + suffix + ' permissions', async () => {
    const proof = await run('native-browser-navigate-' + suffix)
    expect(proof.requests).toHaveLength(0)
    expect(proof.prompts).toHaveLength(prompts)
    expect(proof.browserDescriptions).toBe(descriptions)
    expect(proof.browserCalls).toBe(0)
  }, 30_000)
}

test('a withdrawal arriving during the browser description goes through Auto review', async () => {
  const proof = await run('native-browser-navigate-queued')
  expect(proof.requests).toHaveLength(1)
  expect(proof.requests[0].content.conversation).toContainEqual(expect.objectContaining({ text: 'Do not navigate the browser. Leave the current page open.' }))
  expect(proof.browserCalls).toBe(0)
}, 30_000)

test('a changed final navigation input never dispatches with or without the restriction', async () => {
  const proof = await run('native-browser-navigate-mutated')
  expect(proof.requests).toHaveLength(0)
  expect(proof.browserDescriptions).toBe(1)
  expect(proof.browserCalls).toBe(0)
  expect(JSON.stringify(proof.transcript)).toContain('The navigation or instructions changed before it could run.')
}, 30_000)

test('a browser gesture follows the existing contextual local route', async () => {
  const proof = await run('native-browser')
  expect(proof.requests).toHaveLength(0)
  expect(proof.prompts).toHaveLength(0)
  expect(proof.browserDescriptions).toBe(1)
  expect(proof.browserCalls).toBe(1)
}, 30_000)
