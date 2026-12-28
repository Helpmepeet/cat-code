import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { SubagentWorkspace } from './SubagentWorkspace.js'
import { TranscriptRowsView } from './TranscriptView.js'
import { applyBrowserPaneEvent } from './browserPaneState.js'
import { closeFilePane, disposeFilePaneSession, getFilePaneSession, showSlotOccupant, updateFilePaneSession } from './filePaneState.js'
import { rememberOpenedFile } from './filePaneOpened.js'
import type { NestedToolUseRow, NestedTranscriptRow } from './transcriptProjector.js'
import { disposeComputerWindowCaptures } from './useComputerWindowCaptures.js'
import type { ComputerWindowCapture } from '../../shared/computerWindowCapture.js'
import type { BrowserPaneLayout, BrowserPaneSnapshot } from '../../shared/browserPanePresentation.js'

let harness: DomTestHarness
let bridge: Window['catcode']
const id = 'screen-workspace'
const other = 'other-screen-workspace'
const image = { mediaType: 'image/png' as const, data: 'iVBORw0KGgo=' }
let commands: string[] = []
let layouts: BrowserPaneLayout[] = []
beforeAll(async () => { harness = await createDomTestHarness(); bridge = window.catcode })
afterEach(async () => { await harness.unmountAll(); disposeFilePaneSession(id); disposeFilePaneSession(other); disposeComputerWindowCaptures(id); disposeComputerWindowCaptures(other); commands = []; layouts = []; window.catcode = bridge })
afterAll(async () => { await harness.teardown() })
function setup() {
  window.catcode = {
    getFilePreviewApplications: async () => ({ applications: [], selected: 'default' }), refreshFilePreview: async () => null,
    subscribeFilePreview: () => () => {}, releaseFilePreview: () => {},
    browserPaneCommand: async ({ command }: { command: string }) => { commands.push(command); return { ok: true } },
    reportBrowserPaneLayout: (layout: BrowserPaneLayout) => layouts.push(layout),
  } as unknown as Window['catcode']
}
function step(key: string, status: 'success' | 'pending' = 'success'): NestedToolUseRow {
  return { id: key, sessionId: id, frameId: key, messageId: key, blockIndex: 0, parentToolUseId: null,
    kind: 'tool-use', toolUseId: key, toolName: 'mcp__codex-computer-use__js', toolFamily: 'computer',
    input: { title: `Step ${key}`, code: 'screenshot()' }, status, agentCompletion: null,
    result: status === 'pending' ? null : { content: '', isError: false, diff: null, images: [image] }, children: [] }
}
function view(rows: NestedTranscriptRow[], runKey = 'turn-1', running = true) {
  return <SubagentWorkspace appSessionId={id} running={running} runKey={runKey} rows={rows} cwd={null}
    dock={{ active: [], finished: [], chipFaces: [], nextUpdateAt: null }} collapsed={false} onCollapsedChange={() => {}}
    onClearFinished={() => {}} onDetailsVisibleChange={() => {}} onFallback={() => {}} onOpenWorkers={() => {}}>
    <TranscriptRowsView rows={rows} />
  </SubagentWorkspace>
}
const browser: BrowserPaneSnapshot = { appSessionId: id, url: 'http://localhost:3000/', displayUrl: 'localhost:3000',
  controller: 'agent', canGoBack: false, canGoForward: false, still: null, agentUseSequence: 1 }

test('Computer auto-opens once, stays hidden through later steps, and the chip reopens latest', async () => {
  setup()
  const tree = await harness.mount(view([]))
  await tree.render(view([step('one')]))
  expect(getFilePaneSession(id).visible).toBe('computer')
  expect(tree.container.querySelector('.computer-pane-step[aria-current]')?.textContent).toBe('Step one')
  await act(async () => tree.container.querySelector<HTMLButtonElement>('[aria-label="Close computer panel"]')!.click())
  expect(getFilePaneSession(id).visible).toBeNull()
  await tree.render(view([step('one'), step('two')]))
  expect(getFilePaneSession(id).visible).toBeNull()
  expect(tree.container.querySelector('.subagent-shared-slot')?.hasAttribute('hidden')).toBe(true)
  expect(tree.container.querySelector('.screen-activity-chips')).toBeNull()
  expect(tree.container.querySelector('.subagent-slot-strip')).toBeNull()
  await act(async () => tree.container.querySelector<HTMLButtonElement>('.dock-slot[aria-label="Computer"]')!.click())
  expect(getFilePaneSession(id).visible).toBe('computer')
  expect(tree.container.querySelector('.computer-pane-step[aria-current]')?.textContent).toBe('Step two')
  await act(async () => tree.container.querySelector<HTMLButtonElement>('.computer-pane-step')!.click())
  await tree.render(view([step('one'), step('two'), step('three')]))
  expect(tree.container.querySelector('.computer-pane-step[aria-current]')?.textContent).toBe('Step one')
  expect(tree.container.querySelectorAll('[aria-label="Show screenshot in Computer panel"][aria-current="true"]')).toHaveLength(1)
  await act(async () => tree.container.querySelector<HTMLButtonElement>('.computer-pane-latest')!.click())
  expect(tree.container.querySelector('.computer-pane-step[aria-current]')?.textContent).toBe('Step three')
  expect(getFilePaneSession(other).visible).toBeNull()
})

test('historical screenshots open on click without auto-opening and hide/reveal follows run boundaries', async () => {
  setup()
  const rows = [step('history')]
  const tree = await harness.mount(view(rows, 'old', false))
  expect(getFilePaneSession(id).visible).toBeNull()
  await act(async () => tree.container.querySelector<HTMLButtonElement>('[aria-label="Show screenshot in Computer panel"]')!.click())
  expect(getFilePaneSession(id).computer?.selectedId).toBe('history')
  await act(async () => tree.container.querySelector<HTMLButtonElement>('[aria-label="Close computer panel"]')!.click())
  await tree.render(view(rows, 'turn-2'))
  expect(getFilePaneSession(id).visible).toBeNull()
  await tree.render(view([...rows, step('new')], 'turn-2'))
  expect(getFilePaneSession(id).visible).toBe('computer')
})

test('text-only computer results reach the panel and update without taking another observation', async () => {
  setup()
  const text = (key: string, content: string): NestedToolUseRow => ({
    ...step(key), result: { content, isError: false, diff: null },
  })
  const first = text('one', 'Browser tab: 12, Title: "Drive"\n42 button Share')
  const tree = await harness.mount(view([first]))
  expect(getFilePaneSession(id).visible).toBe('computer')
  expect(tree.container.textContent).not.toContain('42 button Share')
  expect(tree.container.querySelector('.computer-pane-screen')).toBeNull()
  await tree.render(view([first, text('two', '+ 45 text Restricted')]))
  expect(tree.container.querySelector('.computer-pane-step[aria-current]')?.textContent).toBe('Step two')
  expect(tree.container.textContent).not.toContain('Restricted')
  await act(async () => tree.container.querySelector<HTMLButtonElement>('.computer-pane-step')!.click())
  expect(tree.container.querySelector('.computer-pane-step[aria-current]')?.textContent).toBe('Step one')
  expect(commands).toEqual([])
})

test('housekeeping completions do not reveal Computer or request capture', async () => {
  setup()
  const captured: string[] = []
  window.catcode.captureComputerWindow = async ({ app }) => {
    captured.push(app)
    return { status: 'denied' }
  }
  const tree = await harness.mount(view([]))
  const calls = ['computer_use_status', 'js_reset', 'js_complete'].map(name => ({
    ...step(name), toolName: `mcp__codex-computer-use__${name}`, input: { code: 'cua.getApp("Reminders")' },
  }))
  await tree.render(view(calls.slice(0, 2)))
  expect(getFilePaneSession(id).visible).toBeNull()
  expect(tree.container.querySelector('.computer-pane-step')).toBeNull()
  expect(captured).toEqual([])
  await tree.render(view(calls))
  expect(getFilePaneSession(id).visible).toBe('computer')
  expect(tree.container.querySelectorAll('.computer-pane-step')).toHaveLength(1)
  expect(captured).toEqual(['Reminders'])
})

test('live completions request app captures even while Computer is hidden', async () => {
  setup()
  const captured: string[] = []
  Object.defineProperty(window.catcode, 'captureComputerWindow', { configurable: true, value: async ({ app }: { app: string }) => {
    captured.push(app)
    return { status: 'captured', dataUrl: 'data:image/jpeg;base64,Y2F0', fingerprint: [1] }
  } })
  const complete = (key: string): NestedToolUseRow => ({ ...step(key), input: { title: key, code: 'cua.getApp("Reminders")' } })
  const old = complete('historical')
  const tree = await harness.mount(view([old], 'history', false))
  expect(captured).toEqual([])
  const done = complete('live')
  await tree.render(view([old, { ...done, status: 'pending', result: null }], 'live'))
  await act(async () => tree.container.querySelector<HTMLButtonElement>('[aria-label="Close computer panel"]')!.click())
  await tree.render(view([old, done], 'live'))
  expect(getFilePaneSession(id).visible).toBeNull()
  expect(captured).toEqual(['Reminders'])
  await act(async () => tree.container.querySelector<HTMLButtonElement>('.dock-slot[aria-label="Computer"]')!.click())
  expect(tree.container.querySelector('.computer-pane-screen img')?.getAttribute('src')).toBe('data:image/jpeg;base64,Y2F0')
  await act(async () => disposeComputerWindowCaptures(id))
  expect(tree.container.querySelector('.computer-pane-screen img')?.getAttribute('src')).toBe(`data:${image.mediaType};base64,${image.data}`)
})

test('disposing captures invalidates in-flight and queued work across session ID reuse', async () => {
  setup()
  const captured: string[] = []
  const resolutions: Array<(capture: ComputerWindowCapture) => void> = []
  window.catcode.captureComputerWindow = ({ app }) => {
    captured.push(app)
    return new Promise(resolve => resolutions.push(resolve))
  }
  const complete = (key: string, app: string): NestedToolUseRow => ({
    ...step(key), input: { title: key, code: `cua.getApp("${app}")` },
  })
  const first = await harness.mount(view([]))
  await first.render(view([complete('one', 'Reminders'), complete('two', 'Notes')]))
  expect(captured).toEqual(['Reminders'])

  await harness.unmountAll()
  disposeComputerWindowCaptures(id)
  disposeFilePaneSession(id)
  const reused = await harness.mount(view([]))
  const row = complete('one', 'Calendar')
  await reused.render(view([row]))
  expect(captured).toEqual(['Reminders'])

  await act(async () => resolutions[0]!({ status: 'captured', dataUrl: 'data:image/jpeg;base64,b2xk', fingerprint: [1] }))
  expect(captured).toEqual(['Reminders', 'Calendar'])
  expect(reused.container.querySelector('.computer-pane-screen img')?.getAttribute('src')).toBe(`data:${image.mediaType};base64,${image.data}`)

  await act(async () => resolutions[1]!({ status: 'captured', dataUrl: 'data:image/jpeg;base64,bmV3', fingerprint: [2] }))
  expect(reused.container.querySelector('.computer-pane-screen img')?.getAttribute('src')).toBe('data:image/jpeg;base64,bmV3')

  await reused.render(view([row, complete('three', 'Photos')]))
  expect(captured).toEqual(['Reminders', 'Calendar', 'Photos'])
  await act(async () => resolutions[2]!({ status: 'captured', dataUrl: 'data:image/jpeg;base64,bGF0ZXI=', fingerprint: [3] }))
  expect(reused.container.querySelector('.computer-pane-screen img')?.getAttribute('src')).toBe('data:image/jpeg;base64,bGF0ZXI=')
})

test('browser hiding keeps its session, never steals a file, and reopens without sending a close command', async () => {
  setup()
  updateFilePaneSession(id, { open: true, file: { id: 'image', appSessionId: id, path: '/plan.png', displayPath: 'plan.png', kind: 'image', url: 'cat-preview://test/image', revision: 1 } })
  showSlotOccupant(id, 'file')
  const tree = await harness.mount(view([]))
  await act(async () => applyBrowserPaneEvent({ appSessionId: id, state: browser }))
  expect(getFilePaneSession(id).visible).toBe('file')
  await act(async () => tree.container.querySelector<HTMLButtonElement>('.dock-slot[aria-label="Browser"]')!.click())
  expect(getFilePaneSession(id).visible).toBe('browser')
  await act(async () => tree.container.querySelector<HTMLButtonElement>('[aria-label="Hide browser"]')!.click())
  expect(getFilePaneSession(id).visible).toBeNull()
  expect(getFilePaneSession(id).browser).toEqual(browser)
  expect(layouts.at(-1)?.rect).toBeNull()
  await act(async () => closeFilePane(id))
  expect(getFilePaneSession(id).visible).toBeNull()
  await act(async () => applyBrowserPaneEvent({ appSessionId: id, state: { ...browser, agentUseSequence: 2 } }))
  expect(getFilePaneSession(id).visible).toBeNull()
  await act(async () => tree.container.querySelector<HTMLButtonElement>('.dock-slot[aria-label="Browser"]')!.click())
  expect(getFilePaneSession(id).visible).toBe('browser')
  expect(commands).toEqual([])
})

test('mentioned, generated and read files do not create a dock or a Files group before the user opens a file', async () => {
  setup()
  const mention: NestedTranscriptRow = {
    id: 'mention', sessionId: id, frameId: 'mention', messageId: 'mention', blockIndex: 0, parentToolUseId: null,
    kind: 'assistant-text', role: 'assistant', content: '[Additional notes](/repo/additional.md)', children: [],
  }
  const generated: NestedTranscriptRow = {
    ...step('generated'), toolName: 'Write', toolFamily: 'write', input: { file_path: '/repo/generated.md' },
    result: { content: 'Created file', isError: false, diff: null },
  }
  const read: NestedTranscriptRow = {
    ...step('read'), toolName: 'Read', toolFamily: 'read', input: { file_path: '/repo/read.md' },
    result: { content: 'File contents', isError: false, diff: null },
  }
  const tree = await harness.mount(view([mention, generated, read], 'history', false))
  expect(tree.container.querySelector('.subagent-dock') === null).toBe(true)
  expect(getFilePaneSession(id).opened.size).toBe(0)
})

test('the dock lists and counts only user-opened files, even when additional files are mentioned', async () => {
  setup()
  let opened = getFilePaneSession(id).opened
  for (let index = 0; index < 12; index++) opened = rememberOpenedFile(opened, `/repo/file-${index}.md`, { x: 0, y: 0 })
  updateFilePaneSession(id, { opened })
  const tree = await harness.mount(view([], 'history', false))
  expect(tree.container.querySelectorAll('.subagent-dock-panel .dock-file')).toHaveLength(12)
  expect(tree.container.querySelector('.dock-count')?.textContent).toBe('12')
  const mention: NestedTranscriptRow = {
    id: 'mention', sessionId: id, frameId: 'mention', messageId: 'mention', blockIndex: 0, parentToolUseId: null,
    kind: 'assistant-text', role: 'assistant', content: '[Additional notes](/repo/additional.md)', children: [],
  }
  await tree.render(view([mention], 'history', false))
  expect(tree.container.querySelectorAll('.subagent-dock-panel .dock-file')).toHaveLength(12)
  expect(tree.container.querySelector('.dock-count')?.textContent).toBe('12')
  const files = tree.container.querySelector('.subagent-dock-panel')?.textContent
  expect(files).not.toContain('additional.md')
  expect(files).not.toContain('All files')
})
