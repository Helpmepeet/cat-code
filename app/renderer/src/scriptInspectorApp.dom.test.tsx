import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import type { HostEvent } from '../../shared/hostApi.js'
import { PROTOCOL_VERSION, type CatCodeBridge, type ServerFrame } from '../../shared/protocol.js'
import { App } from './App.js'
import { TranscriptModeContext } from './transcriptMode.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { sessionDescriptor } from './sessionDescriptorFixture.js'

const firstSession = '00000000-0000-4000-8000-000000000101'
const secondSession = '00000000-0000-4000-8000-000000000102'
const primarySource = 'return "first chat source"'
const privateSource = 'return "second chat source"'
const reviewed = 'reviewed completion for first chat'
const generation = '00000000-0000-4000-8000-000000000103'

let dom: DomTestHarness
beforeAll(async () => { dom = await createDomTestHarness() })
afterEach(async () => {
  await act(async () => { await dom.nextFrame() })
  await dom.unmountAll()
  Reflect.deleteProperty(window, 'catcode')
  window.localStorage.clear()
})
afterAll(async () => { await dom.teardown() })

function ready(sessionId: string): ServerFrame {
  return { kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId, engineSessionId: `engine-${sessionId}`,
    payload: { type: 'app.ready', protocolVersion: 1, activeTurn: false, inputEnabled: true,
      abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] } }
}

function event(sessionId: string, message: object, replay = false): ServerFrame {
  return { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId, ...(replay ? { replay: true as const } : {}),
    event: { type: 'message', message: { ...message, session_id: sessionId, parent_tool_use_id: null } as never } }
}

function script(sessionId: string, id: string, description: string, code: string, replay = false): ServerFrame {
  return event(sessionId, { type: 'assistant', uuid: `message-${id}`, message: { id: `message-${id}`, role: 'assistant',
    content: [{ type: 'tool_use', name: 'REPL', id, input: { description, code } }] } }, replay)
}

const receipt = { kind: 'code-mode', cellId: 'first', generation, description: 'First Script', code: primarySource,
  taskId: 'background-script', status: 'running', output: '', calls: [], changedFiles: [] }
const launch = event(firstSession, { type: 'user', uuid: 'launch', tool_use_result: receipt,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'first', content: '' }] } }, true)
const completion = event(firstSession, { type: 'user', uuid: 'completion', isSynthetic: true,
  tool_use_result: { ...receipt, status: 'completed', output: reviewed },
  origin: { kind: 'task-notification', taskType: 'code_mode', taskId: receipt.taskId, toolUseId: receipt.cellId,
    status: 'completed', summary: 'Background Script selected output' },
  message: { role: 'user', content: [{ type: 'text', text: reviewed }] } })

async function openPalette() {
  await act(async () => {
    dom.document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }))
  })
}

async function click(element: HTMLElement) {
  await act(async () => { element.click() })
}

async function mountApp(focused = false) {
  let receive!: (frames: ServerFrame[]) => void
  let receiveHost!: (event: HostEvent) => void
  const first = sessionDescriptor(firstSession, { title: 'First chat' })
  const second = sessionDescriptor(secondSession, { title: 'Second chat' })
  window.catcode = {
    subscribe: listener => { receive = listener; return () => {} },
    subscribeHost: listener => { receiveHost = listener; return () => {} },
    rendererReady: () => {}, recordRenderCommit: () => {},
    listSessions: async () => [first], readProjectRoutes: async () => [], readSessionsCatalog: async () => null,
    getSessionFolderState: async () => ({ ok: true, value: 'available' }),
    listWorkspaceBranches: async () => ({ ok: true, value: { current: null, branches: [], dirty: false } }),
  } satisfies Partial<CatCodeBridge> as unknown as CatCodeBridge
  const tree = await dom.mount(focused
    ? <TranscriptModeContext.Provider value={{ mode: 'focused', setMode() {} }}><App /></TranscriptModeContext.Provider>
    : <App />)
  return { tree, receive, receiveHost, second }
}

test('the App palette opens Scripts for the active chat, retains selection, and never carries a drawer across chats', async () => {
  const { tree, receive, receiveHost, second } = await mountApp()
  const action = () => tree.container.querySelector<HTMLElement>('[aria-label="Inspect Scripts"]')
  const drawer = () => Array.from(tree.container.querySelectorAll('[role="dialog"]')).find(dialog => dialog.querySelector('h2')?.textContent === 'Inspect Scripts')
  const selectedTab = () => tree.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent
  await act(async () => {
    receiveHost({ type: 'session-status', session: second })
    receive([ready(firstSession), script(firstSession, 'first', 'First Script', primarySource, true), launch,
      script(firstSession, 'alternate', 'Another Script', 'return 2', true), ready(secondSession),
      script(secondSession, 'private', 'Private Script', privateSource)])
  })
  expect(selectedTab()).toContain('First chat')
  expect(drawer()).toBeUndefined()
  await openPalette()
  expect(action()).not.toBeNull()
  await click(action()!)
  expect(drawer()?.textContent).toContain('Another Script')
  expect(drawer()?.textContent).not.toContain(privateSource)
  const select = drawer()!.querySelector<HTMLSelectElement>('select')!
  const initialChoice = select.value
  await act(async () => { receive([script(firstSession, 'new', 'New Script', 'return 99')]) })
  expect(select.value).toBe(initialChoice)
  expect(drawer()?.textContent).toContain('return 2')
  expect(drawer()?.textContent).not.toContain('return 99')
  const firstChoice = [...select.options].find(option => option.textContent?.includes('First Script'))!
  await act(async () => {
    select.value = firstChoice.value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(drawer()?.textContent).toContain(primarySource)
  expect(drawer()?.textContent).toContain('The final result is pending.')
  const selectedSource = drawer()!.querySelector('pre')!
  const changes: MutationRecord[] = []
  const observer = new MutationObserver(records => changes.push(...records))
  observer.observe(selectedSource, { childList: true, characterData: true, subtree: true })
  try {
    await act(async () => {
      receive([event(firstSession, { type: 'assistant', uuid: 'unrelated-text', message: {
        id: 'unrelated-text', role: 'assistant', content: [{ type: 'text', text: 'Unrelated turn update' }],
      } }), script(secondSession, 'offscreen', 'Offscreen Script', 'return 4')])
    })
    expect(drawer()?.querySelector('pre')).toBe(selectedSource)
    expect(changes.concat(observer.takeRecords())).toEqual([])
    expect(drawer()?.textContent).not.toContain('Offscreen Script')
  } finally {
    observer.disconnect()
  }
  await act(async () => { receive([script(firstSession, 'latest', 'Later Script', 'return 3'), completion]) })
  expect(drawer()?.querySelector('select')?.value).toBe(firstChoice.value)
  expect(drawer()?.textContent).toContain(primarySource)
  expect(drawer()?.textContent).toContain(reviewed)
  expect(drawer()?.textContent).not.toContain('return 3')

  await act(async () => { receiveHost({ type: 'notification-open', appSessionId: secondSession, accounts: false }) })
  expect(selectedTab()).toContain('Second chat')
  expect(drawer()).toBeUndefined()
  await openPalette()
  await click(action()!)
  expect(drawer()?.textContent).toContain('Private Script')
  expect(drawer()?.textContent).toContain('return 4')
  expect(drawer()?.textContent).not.toContain(primarySource)
  expect(drawer()?.textContent).not.toContain(reviewed)

  await act(async () => { receiveHost({ type: 'notification-open', appSessionId: firstSession, accounts: true }) })
  expect(selectedTab()).toContain('Accounts')
  expect(drawer()).toBeUndefined()
  await openPalette()
  expect(action()).toBeNull()
  expect(tree.container.querySelector('[aria-label="Command palette"]')).not.toBeNull()
})

test('Bash activity updates the Focused line without rebinding inspector keyboard controls', async () => {
  const { tree, receive } = await mountApp(true)
  const startedAt = Date.now() - 3000
  const activity = (toolUseId: string, output?: string): ServerFrame => ({
    kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: firstSession,
    event: { type: 'tool.activity', phase: 'executing', toolUseId, startedAt, ...(output ? { output } : {}) },
  })
  const source = 'return $("npm run build")'
  await act(async () => { receive([
    ready(firstSession),
    { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: firstSession, event: { type: 'turn.status', activeTurn: true } },
    event(firstSession, { type: 'user', uuid: 'task', message: { role: 'user', content: 'Build' } }),
    script(firstSession, 'active', 'Build project', source),
    event(firstSession, { type: 'assistant', uuid: 'child', isVirtual: true, code_mode: { cellId: 'active', generation, line: 1 },
      message: { role: 'assistant', id: 'build', content: [{ type: 'tool_use', id: 'child', name: 'Bash', input: { command: 'npm run build' } }] } }),
    activity('active'), activity('child', 'Starting'),
  ]) })
  const ticker = () => tree.container.querySelector('.focused-live-out .focused-live-line')?.textContent
  expect(ticker()).toBe('Starting')
  const listeners = spyOn(dom.document, 'addEventListener')
  const stream = async (phase: string) => {
    listeners.mockClear()
    for (let i = 1; i <= 4; i++) {
      const text = phase + ' ' + i
      await act(async () => { receive([activity('child', text)]) })
      expect(ticker()).toBe(text)
    }
    return listeners.mock.calls.filter(([name]) => name === 'keydown').length
  }
  try {
    const closed = await stream('Building')
    await openPalette()
    await click(tree.container.querySelector<HTMLElement>('[aria-label="Inspect Scripts"]')!)
    const drawer = tree.container.querySelector('[role="dialog"]')!
    expect(drawer.textContent).toContain(source)
    expect(await stream('Bundling')).toBe(closed)
    expect(drawer.textContent).not.toContain('Bundling')
    await act(async () => {
      dom.document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(drawer.isConnected).toBe(false)
  } finally {
    listeners.mockRestore()
  }
})
