import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { PROTOCOL_VERSION, type ServerFrame } from '../../shared/protocol.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { TranscriptView } from './TranscriptView.js'
import { createToolCardExpansionStore } from './toolCardExpansion.js'
import { ToolsExpandedContext } from './toolsExpanded.js'
import { TranscriptModeContext, type TranscriptMode } from './transcriptMode.js'
import { createTranscriptState, projectServerFrame, selectNestedTranscriptRows, type TranscriptState } from './transcriptProjector.js'

let harness: DomTestHarness
beforeAll(async () => { harness = await createDomTestHarness() })
afterEach(async () => { await harness.unmountAll() })
afterAll(async () => { await harness.teardown() })

const appSession = 'browser-transcript'
const page = 'http://localhost:4173/intake'
const screenshot = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMTsAAAAASUVORK5CYII='
const caption = "Screenshot: 1 x 1 pixels. BrowserAct points use this image's pixel coordinates."
const readText = 'New intake\n\nRegistration\n<button>Save intake</button>'
const snapshot = 'g1r1 RootWebArea "New intake"\ng1r2 button "Save intake"\n'
const readOutput = JSON.stringify({ url: page, text: readText, snapshot, truncated: false, generation: 1,
  viewport: { width: 390, height: 844, horizontalOverflow: true } })

function event(state: TranscriptState, event: unknown) {
  return projectServerFrame(state, { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: appSession, event } as ServerFrame)
}
function message(state: TranscriptState, message: unknown) {
  return event(state, { type: 'message', message })
}
function start() {
  const state = projectServerFrame(createTranscriptState(), {
    kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: appSession, engineSessionId: 'engine',
    payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: true,
      abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] },
  })
  return message(state, { type: 'user', uuid: 'user', parent_tool_use_id: null, message: { role: 'user', content: 'Check the intake.' } })
}
function call(state: TranscriptState, id: string, name: string, input = {}) {
  return message(state, { type: 'assistant', uuid: id, parent_tool_use_id: null,
    message: { id, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
}
function result(state: TranscriptState, id: string, content: unknown, is_error = false) {
  return message(state, { type: 'user', uuid: id + '-result', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } })
}
function view(state: TranscriptState, { mode = 'focused', live = false, expanded = false, store = createToolCardExpansionStore() }: {
  mode?: TranscriptMode; live?: boolean; expanded?: boolean; store?: ReturnType<typeof createToolCardExpansionStore>
} = {}) {
  return <TranscriptModeContext.Provider value={{ mode, setMode() {} }}>
    <ToolsExpandedContext.Provider value={{ expanded, setExpanded() {} }}>
      <TranscriptView state={state} turnLive={live} activeSessionId={appSession} toolCardExpansionStore={store} />
    </ToolsExpandedContext.Provider>
  </TranscriptModeContext.Provider>
}
async function click(button: Element | null) {
  expect(button).not.toBeNull()
  await act(async () => { (button as HTMLElement).click() })
  await act(async () => { await harness.nextFrame() })
}

function inspection() {
  let state = result(call(start(), 'navigate', 'BrowserNavigate', { action: 'navigate', target: '/requested' }), 'navigate', JSON.stringify({ url: page }))
  state = result(call(state, 'failed-click', 'BrowserAct', { action: 'click', ref: 'g1r2' }), 'failed-click',
    JSON.stringify({ error: 'The page changed before the action completed' }), true)
  state = message(state, { type: 'assistant', uuid: 'reasoning', parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Checking where the click landed' }] } })
  state = result(call(state, 'read', 'BrowserRead'), 'read', readOutput)
  state = result(call(state, 'capture', 'BrowserScreenshot'), 'capture', [
    { type: 'text', text: caption },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshot } },
  ])
  return result(call(state, 'other', 'ReportHarnessFeedback'), 'other', 'Report retained')
}

for (const mode of ['focused', 'full'] as const) test(mode + ' keeps the four browser calls compact and displays only their meaningful results', async () => {
  let state = inspection()
  state = message(state, { type: 'assistant', uuid: 'answer', parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'text', text: 'The intake is ready.' }] } })
  state = message(state, { type: 'result', subtype: 'success', uuid: 'turn-end', is_error: false, result: 'The intake is ready.', duration_ms: 1000 })
  const store = createToolCardExpansionStore()
  const tree = await harness.mount(view(state, { mode, store }))
  const { container } = tree
  if (mode === 'focused') {
    const fold = container.querySelector('.focused-fold-head')!
    expect(fold.textContent).toContain('Used the browser')
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    await click(fold)
    // Each run of actions is one step, with what went wrong and the last picture in view.
    const steps = [...container.querySelectorAll('.focused-step')]
    expect(steps.map(step => step.querySelector('.focused-step-head')?.textContent)).toEqual([
      'Used the browser at localhost:41732 actions1 failed', 'Used the browser at intake2 actions', 'Used ReportHarnessFeedback'])
    expect(steps[0]!.querySelector('.focused-step-why')?.textContent).toBe('The page changed before the action completed')
    expect(steps[1]!.querySelector('.focused-shot img')?.getAttribute('src')).toBe('data:image/png;base64,' + screenshot)
    for (const step of steps.slice(0, 2)) await click(step.querySelector('.focused-step-head'))
    expect([...container.querySelectorAll('.focused-browser-rows')].map(run => run.querySelectorAll('[data-browser-tool]').length)).not.toContain(0)
  }
  const rows = [...container.querySelectorAll('[data-browser-tool]')]
  expect(rows.map(row => row.getAttribute('data-browser-tool'))).toEqual(['BrowserNavigate', 'BrowserAct', 'BrowserRead', 'BrowserScreenshot'])
  expect(rows.map(row => row.querySelector('.browser-tool-verb')?.textContent)).toEqual(['Opened', 'Click interrupted', 'Read', 'Captured screenshot'])
  const [navigate, failure, read, capture] = rows as [Element, Element, Element, Element]
  expect(navigate.querySelector('.browser-tool-path')?.textContent).toBe('localhost:4173/intake')
  expect(navigate.querySelector('button')).toBeNull()
  expect(failure.querySelector('button')).toBeNull()
  expect(failure.querySelector('.browser-tool-error')?.textContent).toBe('The page changed before the action completed')
  expect(failure.querySelector('.browser-tool-icon path')?.getAttribute('d')).toBe('M3 1.3 13.2 9H8.8l2.1 4.6-2.4 1.1-2.1-4.6L3 13.2Z')
  expect(read.querySelector('.browser-tool-label')?.textContent).toBe('“New intake”')
  expect(read.querySelector('.browser-tool-meta')?.textContent).toContain('390 × 844 CSS px')
  expect(read.querySelector('.browser-tool-overflow')?.textContent).toBe('Horizontal overflow')
  expect(read.querySelector('[role="region"]')).toBeNull()
  await click(read.querySelector('button'))
  expect(read.querySelector('[role="region"]')?.textContent).toBe(readText)
  expect(read.querySelectorAll('button')).toHaveLength(1)
  expect(capture.querySelector('.browser-tool-meta')?.textContent).toBe('1 × 1 px')
  expect(capture.querySelectorAll('button')).toHaveLength(1)
  expect(capture.querySelectorAll('img')).toHaveLength(1)
  const thumbnail = capture.querySelector<HTMLButtonElement>('button[aria-label="Open screenshot"]')!
  thumbnail.focus()
  await click(thumbnail)
  const modal = harness.document.querySelector('[role="dialog"][aria-label="Browser screenshot"]')!
  expect(modal.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,' + screenshot)
  await click(modal.querySelector('button[aria-label="Close image preview"]'))
  expect(harness.document.querySelector('[role="dialog"][aria-label="Browser screenshot"]')).toBeNull()
  expect(harness.document.activeElement).toBe(thumbnail)
  for (const text of ['g1r2', 'RootWebArea', '{"error":', 'BrowserAct points', '/requested']) {
    expect(container.textContent).not.toContain(text)
  }
  const projected = selectNestedTranscriptRows(state, appSession)
  expect(projected.find(row => row.kind === 'tool-use' && row.toolUseId === 'read')).toMatchObject({ result: { content: readOutput } })
  expect(projected.find(row => row.kind === 'tool-use' && row.toolUseId === 'capture')).toMatchObject({ result: { content: caption } })
})

test('a browser run says on its one line what is prepared, waiting and running', async () => {
  const store = createToolCardExpansionStore()
  let state = result(call(start(), 'read', 'BrowserRead'), 'read', readOutput)
  const render = () => view(state, { live: true, store })
  const tree = await harness.mount(render())
  // One action keeps its own row.
  expect(tree.container.querySelector('.focused-step-head')).toBeNull()
  await click(tree.container.querySelector('[data-browser-tool="BrowserRead"] button'))
  expect(tree.container.querySelector('[role="region"]')?.textContent).toBe(readText)
  const stream = (event: unknown) => { state = message(state, { type: 'stream_event', parent_tool_use_id: null, event }) }
  stream({ type: 'message_start', message: { id: 'next' } })
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'next', name: 'BrowserNavigate', input: {} } })
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"action":"navigate","target":"/landing' } })
  await tree.render(render())
  expect(tree.container.querySelector('[data-browser-phase="preparing"] .browser-tool-path')?.textContent).toBe('/landing')
  state = call(state, 'next', 'BrowserNavigate', { action: 'navigate', target: '/landing' })
  state = event(state, { type: 'permission.requested', request: {
    requestId: 'approve-next', request: { subtype: 'can_use_tool', tool_name: 'BrowserNavigate', tool_use_id: 'next', input: {} },
  } })
  await tree.render(render())
  const head = () => tree.container.querySelector('.focused-step-head')!
  expect(head().textContent).toContain('2 actions')
  expect(head().textContent).toContain('Waiting for approval')
  state = event(state, { type: 'tool.activity', toolUseId: 'next', phase: 'executing', startedAt: 100 })
  await tree.render(render())
  expect(head().textContent).not.toContain('Waiting')
  expect(head().hasAttribute('data-running')).toBe(true)
  state = result(state, 'next', JSON.stringify({ url: page }))
  await tree.render(render())
  expect(head().hasAttribute('data-running')).toBe(false)
  await click(head())
  // What was open inside stays open.
  expect(tree.container.querySelector('[data-browser-tool="BrowserRead"] [role="region"]')?.textContent).toBe(readText)
  expect(tree.container.querySelector('[data-browser-tool="BrowserNavigate"]')?.getAttribute('data-browser-phase')).toBe('done')
  expect(tree.container.querySelector('.focused-fold-head')?.textContent).toContain('browser 2')
})
