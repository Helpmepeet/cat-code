import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, useState } from 'react'
import { PROTOCOL_VERSION, type ServerFrame } from '../../shared/protocol.js'
import { CommandPalette } from './CommandPalette.js'
import { buildPaletteItems } from './commandPaletteModel.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { ScriptInspector } from './ScriptInspector.js'
import { createTranscriptState, projectServerFrames, selectNestedTranscriptRows } from './transcriptProjector.js'

const sessionId = 'inspect-script'
const generation = 'script-generation'
const source = 'return "<img src=bad>"'
const withheld = 'Selected output was withheld by a UserPromptSubmit hook.'
const childOutput = 'child payload outside the Script result'
const receipt = { kind: 'code-mode', cellId: 'first', generation, description: 'First action', code: source,
  taskId: 'one-task', status: 'running', output: '', calls: [], changedFiles: [] }
const tool = (id: string, description: string, code?: string) => ({ type: 'tool_use', name: 'REPL', id,
  input: { description, ...(code === undefined ? {} : { code }) } })
const assistant = (uuid: string, content: object[], parent_tool_use_id: string | null = null) => ({ type: 'assistant', uuid,
  session_id: sessionId, parent_tool_use_id, message: { id: uuid, role: 'assistant', content } })
const launch = { type: 'user', uuid: 'launched', session_id: sessionId, parent_tool_use_id: null, tool_use_result: receipt,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'first', content: '' }] } }
const completed = { ...launch, uuid: 'completed', isSynthetic: true,
  tool_use_result: { ...receipt, status: 'completed', output: withheld },
  origin: { kind: 'task-notification', taskType: 'code_mode', taskId: receipt.taskId, toolUseId: receipt.cellId, status: 'completed', summary: 'Background Script selected output' },
  message: { role: 'user', content: [{ type: 'text', text: withheld }] } }
const child = { ...assistant('child', [{ type: 'tool_use', name: 'Bash', id: 'child-id', input: { command: 'echo child' } }]),
  code_mode: { cellId: 'first', generation, line: 1 } }
const childResult = { type: 'user', uuid: 'child-result', session_id: sessionId, parent_tool_use_id: null,
  code_mode: { cellId: 'first', generation, line: 1 },
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-id', content: childOutput }] } }
const preview = assistant('same-message', [tool('first', 'First action', source), tool('second', 'Second action', '2 + 2')])
const agent = assistant('agent-owner', [{ type: 'tool_use', name: 'Agent', id: 'agent-id', input: { description: 'Work' } }])
const nested = assistant('agent-message', [tool('third', 'Worker action', '3 + 3')], 'agent-id')
const ready = { kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId, engineSessionId: sessionId,
  payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false, abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] } } as unknown as ServerFrame

function project(messages: object[], replay = true) {
  const frames = messages.map(message => ({ kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId,
    replay, event: { type: 'message', message } }) as ServerFrame)
  return selectNestedTranscriptRows(projectServerFrames(createTranscriptState(), [ready, ...frames]), sessionId)
}

let dom: DomTestHarness
beforeAll(async () => { dom = await createDomTestHarness() })
afterEach(async () => { await act(async () => { await dom.nextFrame() }); await dom.unmountAll() })
afterAll(async () => { await dom.teardown() })
const click = (target: Element) => act(async () => { target.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

function PaletteHarness() {
  const [palette, setPalette] = useState(true)
  const [inspector, setInspector] = useState(false)
  const noop = () => {}
  const items = buildPaletteItems({ rows: [], activeSessionId: sessionId, handlers: {
    newSession: noop, closeActiveSession: noop, restartActiveSession: noop, copyActiveTranscript: noop,
    inspectScripts: () => setInspector(true), selectLiveSession: noop, restoreSession: noop, openTasks: noop, navigatePage: noop,
  } })
  return <>
    <CommandPalette open={palette} items={items} onClose={() => setPalette(false)} />
    {inspector ? <ScriptInspector rows={project([preview, agent, nested])} onClose={() => setInspector(false)} /> : null}
  </>
}

test('the palette action opens a per-Script drawer for nested and same-message calls', async () => {
  const tree = await dom.mount(<PaletteHarness />)
  const action = tree.container.querySelector('[aria-label="Inspect Scripts"]')
  expect(action).not.toBeNull()
  await click(action!)
  const drawer = tree.container.querySelector('[role="dialog"]')!
  expect(drawer.textContent).toContain('3 + 3')
  const selector = drawer.querySelector<HTMLSelectElement>('select')!
  expect(Array.from(selector.options).map(option => option.textContent)).toEqual(['3. Worker action', '2. Second action', '1. First action'])
  await act(async () => {
    selector.selectedIndex = 2
    selector.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(drawer.textContent).toContain(source)
  expect(drawer.querySelector('img')).toBeNull()
  expect(drawer.textContent).not.toContain('3 + 3')
  await click(drawer.querySelector('[aria-label="Close Script inspector"]')!)
  expect(tree.container.querySelector('[role="dialog"]')).toBeNull()
})

test('live completion and replay use the matching reviewed receipt without copying child output', async () => {
  const onClose = () => {}
  const onlyFirst = assistant('input', [tool('first', 'First action', source)])
  const running = [onlyFirst, launch, child, childResult]
  const tree = await dom.mount(<ScriptInspector rows={project(running, false)} onClose={onClose} />)
  expect(tree.container.textContent).toContain('The final result is pending.')
  for (const replay of [false, true]) {
    const rows = project([...running, completed], replay)
    await tree.render(<ScriptInspector rows={rows} onClose={onClose} />)
    expect(tree.container.textContent).toContain('Completed')
    expect(tree.container.textContent).toContain(withheld)
    expect(tree.container.textContent).not.toContain(childOutput)
  }
})

test('incomplete history, missing source, and local display limits are explained', async () => {
  const onClose = () => {}
  const incomplete = { kind: 'history-boundary' as const, id: 'boundary', sessionId, frameId: 'boundary', children: [] }
  const tree = await dom.mount(<ScriptInspector rows={[incomplete, ...project([assistant('missing', [tool('no-source', 'Missing source')])])]} onClose={onClose} />)
  expect(tree.container.textContent).toContain('Earlier history is missing from this view.')
  expect(tree.container.textContent).toContain('Source is unavailable in the loaded transcript.')
  expect(tree.container.textContent).toContain('No Script receipt is available in the loaded transcript.')
  const long = 'x'.repeat(128 * 1024 - 1) + '😀source tail'
  await tree.render(<ScriptInspector rows={project([assistant('long', [tool('large', 'Long source', long)])])} onClose={onClose} />)
  expect(tree.container.querySelector('pre')?.textContent?.length).toBe(128 * 1024 - 1)
  expect(tree.container.textContent).toContain('Display limit reached.')
  expect(tree.container.textContent).not.toContain('source tail')
})
