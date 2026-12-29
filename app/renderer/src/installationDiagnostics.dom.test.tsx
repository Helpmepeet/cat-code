import { expect, test } from 'bun:test'
import type { DiagnosticsFacts, DiagnosticsSnapshot } from '../../shared/protocol.js'
import { createDomTestHarness } from './domTestHarness.js'
import { MetadataInspector } from './MetadataInspector.js'
import { buildSessionMetadataView } from './messageMetadata.js'
import { buildSessionInspectorState } from './sessionInspectorState.js'

const facts: DiagnosticsFacts = {
  version: 'fixture', mainLoopModel: null, mainLoopModelForSession: null,
  fastMode: false, reasoningEffort: null, sandboxEnabled: true,
  memoryWarnings: [], gitBranch: 'work',
}

function inspect(sessionId: string, diagnostics: DiagnosticsFacts | DiagnosticsSnapshot | null) {
  return <MetadataInspector
    session={buildSessionMetadataView({ sessionId, row: null, permissionMode: null, threadGoal: null })}
    log={{ inputEnabled: true, messages: [], retainedBytes: 0, truncated: false, error: null, messageBytes: [] }}
    sessionState={buildSessionInspectorState({
      cwd: null, settings: null, permissionContext: null, workspaceTrust: null, diagnostics, runControls: null,
    })}
  />
}

test('the inspector requests missing installation checks per attachment and reuses completed results', async () => {
  const harness = await createDomTestHarness()
  const bridge = window.catcode
  const requests: string[] = []
  try {
    window.catcode = {
      ...bridge,
      getInstallationDiagnostics: async id => {
        requests.push(id)
        return id !== 'stale'
      },
    }
    const tree = await harness.mount(inspect('a', null))
    expect(requests).toEqual([])
    await tree.render(inspect('a', facts))
    await tree.render(inspect('a', facts))
    expect(requests).toEqual(['a'])
    expect(tree.container.textContent).toContain('when this chat is idle')
    const complete = { ...facts, installationWarnings: ['Check your PATH'], healthWarnings: [] }
    await tree.render(inspect('a', complete))
    expect(tree.container.textContent).toContain('Check your PATH')
    await tree.render(inspect('stale', facts))
    expect(tree.container.textContent).toContain('Reopen session details')
    await tree.render(inspect('b', facts))
    expect(tree.container.textContent).not.toContain('Reopen session details')
    await tree.render(inspect('b', null))
    await tree.render(inspect('b', { ...facts }))
    await tree.render(inspect('a', complete))
    expect(requests).toEqual(['a', 'stale', 'b', 'b'])
  } finally {
    window.catcode = bridge
    await harness.teardown()
  }
})
