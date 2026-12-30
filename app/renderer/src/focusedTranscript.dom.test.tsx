import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { FilePaneContext } from './filePaneContext.js'
import { TranscriptRowsView } from './TranscriptView.js'
import { TranscriptModeContext, type TranscriptMode } from './transcriptMode.js'
import { ToolsExpandedContext } from './toolsExpanded.js'
import { createToolCardExpansionStore } from './toolCardExpansion.js'
import { createTranscriptState, projectServerFrames, selectNestedTranscriptRows, type NestedTranscriptRow } from './transcriptProjector.js'
import type { SessionDescriptor } from '../../shared/hostApi.js'
import { PROTOCOL_VERSION, type ServerFrame } from '../../shared/protocol.js'
import { projectQuestionLifecycles } from './pendingQuestionsState.js'

let harness: DomTestHarness
beforeAll(async () => { harness = await createDomTestHarness() })
afterEach(async () => { await harness.unmountAll() })
afterAll(async () => { await harness.teardown() })
const source = (id: string) => ({ id, sessionId: 'focused-test', messageId: id, frameId: id, blockIndex: 0, parentToolUseId: null, children: [] })
const user: NestedTranscriptRow = { ...source('user'), kind: 'user-text', role: 'user', content: 'Check the loader', isReplay: false }
const text = (id: string, content: string): Extract<NestedTranscriptRow, { kind: 'assistant-text' }> => ({ ...source(id), kind: 'assistant-text', role: 'assistant', content })
const thinking: NestedTranscriptRow = { ...source('thought'), kind: 'thinking', reasoningKind: 'summary', content: 'Tracing the loader' }
const tool: NestedTranscriptRow = { ...source('tool'), kind: 'tool-use', toolUseId: 'call-1', toolName: 'Bash', toolFamily: 'bash', input: { command: 'bun test src/loader' }, status: 'success', agentCompletion: null, result: { content: '12 pass\n0 fail', isError: false, diff: null } }
const result: NestedTranscriptRow = { ...source('result'), kind: 'result', subtype: 'success', isError: false, errors: [], result: 'Fixed.', durationMs: 104000 }
const work = [user, text('update-1', 'I will trace the loader.'), thinking, tool, text('update-2', 'The tests pass. I will check the edge case.')]
const complete = [...work, text('answer', 'The loader is fixed.'), result]
function view(rows: NestedTranscriptRow[], live = false, expanded = false, mode: TranscriptMode = 'focused', store = createToolCardExpansionStore(), revealAgent?: { toolUseId: string; sequence: number }, contextTransitions?: SessionDescriptor['contextTransitions']) {
  return <TranscriptModeContext.Provider value={{ mode, setMode() {} }}><ToolsExpandedContext.Provider value={{ expanded, setExpanded() {} }}>
    <TranscriptRowsView rows={rows} turnLive={live} toolCardExpansionStore={store} revealAgent={revealAgent} contextTransitions={contextTransitions} />
  </ToolsExpandedContext.Provider></TranscriptModeContext.Provider>
}
async function click(button: Element | null) {
  expect(button).not.toBeNull()
  await act(async () => { (button as HTMLElement).click() })
  await act(async () => { await harness.nextFrame() })
}

test('Working keeps updates and reasoning in order, with tool rows behind their command summary', async () => {
  const tree = await harness.mount(view(work, true, true))
  const head = tree.container.querySelector('.focused-fold-head')!
  expect(head.textContent).toContain('Working')
  expect(head.getAttribute('aria-expanded')).toBe('true')
  expect([...tree.container.querySelectorAll('[data-focused-update]')].map(node => node.textContent)).toEqual(['I will trace the loader.', 'The tests pass. I will check the edge case.'])
  const step = tree.container.querySelector('.focused-step-head')!
  expect(step.textContent).toContain('Ran bun test src/loader')
  expect(step.getAttribute('aria-expanded')).toBe('false')
  expect(tree.container.querySelector('.focused-turn-body')?.textContent).toContain('Tracing the loader')
  await click(step)
  expect(tree.container.textContent).toContain('Tracing the loader')
  expect(tree.container.textContent).toContain('bun test src/loader')
  expect(tree.container.textContent).toContain('12 pass')
})

test('a step naming one finished command shows its output without repeating the command', async () => {
  const tree = await harness.mount(view(complete, false, false))
  await click(tree.container.querySelector('.focused-fold-head'))
  const step = tree.container.querySelector('.focused-step-head')!
  expect(step.textContent).toContain('Ran bun test src/loader')
  await click(step)
  const body = tree.container.querySelector('.focused-step-body')!
  expect(body.textContent).toContain('12 pass')
  expect(body.textContent).not.toContain('bun test src/loader')
  expect(body.querySelector('button')).toBeNull()
  // A second command in the stretch is counted by the head, so each card keeps its own header.
  const second: NestedTranscriptRow = { ...tool, id: 'tool-2', toolUseId: 'call-2', input: { command: 'bun test src/other' } }
  await tree.render(view([...work.slice(0, 4), second, ...complete.slice(4)], false, false))
  expect(tree.container.querySelector('.focused-step-head')?.textContent).toContain('Ran 2 commands')
  expect(tree.container.querySelector('.focused-step-body')?.textContent).toContain('bun test src/other')
})

test('successful work folds at turn end and reopens with all updates, independent of expanded tool detail', async () => {
  const tree = await harness.mount(view(complete, false, true))
  const head = tree.container.querySelector('.focused-fold-head')!
  expect(head.textContent).toBe('Ran tests 1m 44s')
  expect(head.textContent).toContain('1m 44s')
  expect(head.getAttribute('aria-expanded')).toBe('false')
  expect(tree.container.textContent).toContain('The loader is fixed.')
  expect(tree.container.textContent).not.toContain('I will trace the loader.')
  await click(head)
  expect(tree.container.querySelectorAll('[data-focused-update]').length).toBe(2)
  expect(tree.container.querySelector('.focused-step-head')?.getAttribute('aria-expanded')).toBe('false')
})

test('a live Working row closes automatically on successful finish without losing the answer', async () => {
  const store = createToolCardExpansionStore()
  const tree = await harness.mount(view(work, true, false, 'focused', store))
  await tree.render(view(complete, false, false, 'focused', store))
  expect(tree.container.querySelector('.focused-fold-head')?.getAttribute('aria-expanded')).toBe('false')
  expect(tree.container.querySelector('[aria-hidden="true"][inert]')).not.toBeNull()
  expect(tree.container.textContent).toContain('The loader is fixed.')
  // The settle fades the work before its height closes, so it stays mounted past the old 260ms exit.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
  expect(tree.container.querySelectorAll('[data-focused-update]').length).toBe(2)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 220)) })
  expect(tree.container.querySelectorAll('[data-focused-update]').length).toBe(0)
  await click(tree.container.querySelector('.focused-fold-head'))
  expect(tree.container.querySelectorAll('[data-focused-update]').length).toBe(2)
})

test('workspace dividers preserve whole-turn auto-collapse and manual disclosure on both sides', async () => {
  const transitions: SessionDescriptor['contextTransitions'] = [{
    id: 'move', afterFrameId: 'jump', cwd: '/repo', binding: { kind: 'project' },
  }]
  const jump: NestedTranscriptRow = { ...tool, ...source('jump'), toolUseId: 'jump-call', toolName: 'JumpWorkspace' }
  const withJump = (rows: NestedTranscriptRow[]) => [...rows.slice(0, 2), jump, ...rows.slice(2)]
  const store = createToolCardExpansionStore()
  const render = (rows: NestedTranscriptRow[], live: boolean) =>
    view(withJump(rows), live, false, 'focused', store, undefined, transitions)
  const tree = await harness.mount(render(work, true))
  const heads = () => [...tree.container.querySelectorAll('.focused-fold-head')]
  const ids = () => [...tree.container.querySelectorAll('[data-focused-turn]')].map(node => node.getAttribute('data-focused-turn'))
  expect(heads().map(head => head.getAttribute('aria-expanded'))).toEqual(['true', 'true'])
  const liveIds = ids()
  await tree.render(render(complete, false))
  expect(ids()).toEqual(liveIds)
  expect(heads().map(head => head.getAttribute('aria-expanded'))).toEqual(['false', 'false'])
  expect(tree.container.querySelectorAll('[data-focused-completed]')).toHaveLength(2)
  expect(tree.container.querySelector('[data-context-transition="move"]')).not.toBeNull()
  expect(tree.container.textContent).toContain('The loader is fixed.')
  expect([...tree.container.querySelectorAll('.focused-turn')].some(node => node.textContent?.includes('The loader is fixed.'))).toBe(false)
  expect(tree.container.querySelector('.focused-fold-detail')?.textContent).not.toContain('1m 44s')
  await click(heads()[0]!)
  await click(heads()[1]!)
  expect([...tree.container.querySelectorAll('[data-focused-update]')].map(node => node.textContent))
    .toEqual(['I will trace the loader.', 'The tests pass. I will check the edge case.'])
  const order = [...tree.container.querySelectorAll('[data-focused-turn], [data-context-transition]')]
  expect(order.map(node => node.hasAttribute('data-context-transition') ? 'move' : 'work')).toEqual(['work', 'move', 'work'])
  await click(heads()[0]!)
  await click(heads()[1]!)
  expect(heads().map(head => head.getAttribute('aria-expanded'))).toEqual(['false', 'false'])
})

test('workspace divider fragments preserve explicit disclosure choices when the turn finishes', async () => {
  const transitions: SessionDescriptor['contextTransitions'] = [{
    id: 'move', afterFrameId: 'update-1', cwd: '/repo', binding: { kind: 'project' },
  }]
  const store = createToolCardExpansionStore()
  const render = (rows: NestedTranscriptRow[], live: boolean) => view(rows, live, false, 'focused', store, undefined, transitions)
  const tree = await harness.mount(render(work, true))
  await click(tree.container.querySelector('.focused-fold-head'))
  await click(tree.container.querySelector('.focused-fold-head'))
  await tree.render(render(complete, false))
  expect([...tree.container.querySelectorAll('.focused-fold-head')].map(head => head.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
})

test('failed and stopped turns do not hide their updates behind a completed fold', async () => {
  for (const subtype of ['error_during_execution', 'interrupted']) {
    const tree = await harness.mount(view([...work, { ...result, subtype, isError: true, errors: ['Turn stopped'] }]))
    expect(tree.container.querySelector('.focused-fold-head')?.getAttribute('aria-expanded')).toBe('true')
    expect(tree.container.querySelector('[data-focused-completed]')).toBeNull()
    expect(tree.container.querySelectorAll('[data-focused-update]').length).toBe(2)
    await tree.unmount()
  }
})

test('a turn failure remains visible when its ordinary tool diagnostics are closed', async () => {
  const failed = { ...tool, status: 'error', result: { content: 'Exit code 1\nInternal retry output', isError: true, diff: null } } as NestedTranscriptRow
  const failure = { ...result, subtype: 'error_during_execution', isError: true, errors: ['Verification ended unexpectedly.'] }
  for (const mode of ['focused', 'full'] as const) {
    const tree = await harness.mount(view([user, failed, failure], false, false, mode))
    expect(tree.container.querySelector('.border-tone-danger\\/30')?.textContent).toContain('This turn could not finish')
    expect(tree.container.textContent).not.toContain('Internal retry output')
    expect(tree.container.textContent).not.toContain('1 failed')
    await tree.unmount()
  }
})

test('Full keeps the original transcript and switching modes remembers explicit focused disclosures', async () => {
  const store = createToolCardExpansionStore()
  const tree = await harness.mount(view(complete, false, false, 'full', store))
  expect(tree.container.querySelector('.focused-fold-head')).toBeNull()
  expect(tree.container.textContent).toContain('I will trace the loader.')
  await tree.render(view(complete, false, false, 'focused', store))
  await click(tree.container.querySelector('.focused-fold-head'))
  await click(tree.container.querySelector('.focused-step-head'))
  await tree.render(view(complete, false, false, 'full', store))
  await tree.render(view(complete, false, false, 'focused', store))
  expect(tree.container.querySelector('.focused-fold-head')?.getAttribute('aria-expanded')).toBe('true')
  expect(tree.container.querySelector('.focused-step-head')?.getAttribute('aria-expanded')).toBe('true')
})

test('an explicit worker reveal opens the containing work and command line', async () => {
  const tree = await harness.mount(<TranscriptModeContext.Provider value={{ mode: 'focused', setMode() {} }}>
    <TranscriptRowsView rows={complete} revealAgent={{ toolUseId: 'call-1', sequence: 1 }} />
  </TranscriptModeContext.Provider>)
  await act(async () => { await harness.nextFrame() })
  expect(tree.container.querySelector('.focused-fold-head')?.getAttribute('aria-expanded')).toBe('true')
  expect(tree.container.querySelector('.focused-step-head')?.getAttribute('aria-expanded')).toBe('true')
})

test('opening a long tool stretch bounds mounted rows while its summary counts all work', async () => {
  const tools: NestedTranscriptRow[] = Array.from({ length: 300 }, (_, index) => ({
    ...tool, id: `tool-${index}`, toolUseId: `call-${index}`, input: { command: `printf check-${index}` },
  }))
  const rows = [user, text('update', 'Checking commands.'), ...tools]
  const store = createToolCardExpansionStore()
  const sheet = document.createElement('style')
  sheet.textContent = '.focused-test-scroll { overflow-y: auto; }'
  document.head.append(sheet)
  const render = (reveal?: { toolUseId: string; sequence: number }) => <div className="focused-test-scroll">{view(rows, true, false, 'focused', store, reveal)}</div>
  const tree = await harness.mount(render())
  try {
    const step = tree.container.querySelector('.focused-step-head')!
    expect(step.textContent).toContain('Ran 300 commands')
    expect(tree.container.querySelectorAll('[data-tool-row]').length).toBe(0)
    await click(step)
    const mounted = tree.container.querySelectorAll('[data-tool-row]').length
    expect(mounted).toBeGreaterThan(0)
    expect(mounted).toBeLessThanOrEqual(80)
    const scroller = tree.container.querySelector<HTMLElement>('.focused-test-scroll')!
    const list = tree.container.querySelector<HTMLElement>('.focused-step-rows')!
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 })
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 800, 500)
    list.getBoundingClientRect = () => new DOMRect(0, -scroller.scrollTop, 800, 14400)
    await tree.render(render({ toolUseId: 'call-299', sequence: 1 }))
    await act(async () => { await harness.nextFrame() })
    await act(async () => { await harness.nextFrame() })
    expect(tree.container.textContent).toContain('printf check-299')
    expect(tree.container.querySelectorAll('[data-tool-row]').length).toBeLessThanOrEqual(80)
  } finally { sheet.remove() }
})

test('new update and command blocks open their height without replaying restored or growing segments', async () => {
  const store = createToolCardExpansionStore()
  const tree = await harness.mount(view(work, true, false, 'focused', store))
  expect([...tree.container.querySelectorAll('.focused-segment')].every(element => element.hasAttribute('data-open'))).toBe(true)
  const frames = new Map<number, FrameRequestCallback>()
  let sequence = 0
  const request = spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++sequence, callback)
    return sequence
  })
  const cancel = spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id) })
  try {
    const update = text('new-update', 'I will check the other entry point.')
    const pending: NestedTranscriptRow = { ...tool, id: 'new-tool', toolUseId: 'new-call', status: 'pending', result: null }
    await tree.render(view([...work, update, pending], true, false, 'focused', store))
    const updateBlock = [...tree.container.querySelectorAll('[data-focused-update]')]
      .find(element => element.textContent === update.content)!.closest('.focused-segment')!
    const commandBlock = [...tree.container.querySelectorAll('.focused-step-head')]
      .find(element => element.textContent?.includes('Running bun test'))!.closest('.focused-segment')!
    expect(updateBlock.hasAttribute('data-open')).toBe(false)
    expect(commandBlock.hasAttribute('data-open')).toBe(false)
    await act(async () => {
      const batch = [...frames.values()]
      frames.clear()
      for (const callback of batch) callback(performance.now())
    })
    expect(updateBlock.hasAttribute('data-open')).toBe(true)
    expect(commandBlock.hasAttribute('data-open')).toBe(true)
    await tree.render(view([...work, { ...update, content: `${update.content} It shares the same loader.` }, pending], true, false, 'focused', store))
    expect(tree.container.contains(updateBlock)).toBe(true)
    expect(updateBlock.hasAttribute('data-open')).toBe(true)
  } finally {
    request.mockRestore()
    cancel.mockRestore()
  }
})

test('reasoning is one quiet block with every step shown, live only while it is the newest work', async () => {
  const tree = await harness.mount(view([...work, { ...thinking, id: 'thought-2', content: 'Checking the edge case' }], true))
  const blocks = [...tree.container.querySelectorAll('.focused-reasoning')]
  expect(blocks.map(block => block.textContent)).toEqual(['Tracing the loader', 'Checking the edge case'])
  expect(tree.container.querySelector('.focused-turn-body')?.textContent).not.toContain('Reasoning')
  expect(blocks.map(block => block.hasAttribute('data-live'))).toEqual([false, true])
})

test('a finished turn keeps intermediate failures local and closed by default', async () => {
  const failed = { ...tool, status: 'error', result: { content: '1 fail', isError: true, diff: null } } as NestedTranscriptRow
  const tree = await harness.mount(view([user, text('update-1', 'I will trace the loader.'), failed, text('answer', 'The loader is fixed.'), result]))
  const head = tree.container.querySelector('.focused-fold-head')!
  expect(head.querySelector('.focused-fail-note')).toBeNull()
  await click(head)
  const step = tree.container.querySelector('.focused-step-head')!
  expect(step.querySelector('.focused-meta')?.textContent).toBe('Failed')
  expect(step.getAttribute('aria-expanded')).toBe('false')
  expect(tree.container.textContent).not.toContain('1 fail')
  await click(step)
  expect(tree.container.querySelector('.focused-step-body')?.textContent).toContain('1 fail')
})

test('only the newest update is marked latest while working, and none once finished', async () => {
  const tree = await harness.mount(view(work, true))
  expect([...tree.container.querySelectorAll('[data-focused-update]')].map(node => node.hasAttribute('data-latest'))).toEqual([false, true])
  await tree.render(view(complete, false))
  expect(tree.container.querySelector('[data-latest]')).toBeNull()
})

test('changed step text keeps the outgoing line hidden from assistive tech while it leaves', async () => {
  const running = { ...tool, status: 'pending', result: null } as NestedTranscriptRow
  const tree = await harness.mount(view([user, running], true))
  expect(tree.container.querySelector('.focused-step-head')?.textContent).toContain('Running bun test src/loader')
  await tree.render(view([user, tool], true))
  const outgoing = tree.container.querySelector('.focused-step-text .focused-tick-out')
  expect(outgoing?.getAttribute('aria-hidden')).toBe('true')
  expect(outgoing?.textContent).toContain('Running')
  expect(tree.container.querySelector('.focused-step-text .focused-tick-in')?.textContent).toBe('Ran bun test src/loader')
  // Cleared after its animation even when no animationend arrives.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 260)) })
  expect(tree.container.querySelector('.focused-tick-out')).toBeNull()
  expect(tree.container.querySelector('.focused-step-text')?.textContent).toBe('Ran bun test src/loader')
})

test('the head holds its live wording briefly when the turn finishes, then shows the duration', async () => {
  const store = createToolCardExpansionStore()
  const tree = await harness.mount(view(work, true, false, 'focused', store))
  await tree.render(view(complete, false, false, 'focused', store))
  expect(tree.container.querySelector('.focused-fold-head')?.textContent).toContain('Working')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)) })
  expect(tree.container.querySelector('.focused-fold-head .focused-fold-label')?.textContent).toBe('Working')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 140)) })
  const head = tree.container.querySelector('.focused-fold-head')!
  expect(head.textContent).toBe('Ran tests 1m 44s')
  expect(head.textContent).toContain('1m 44s')
})

test('diff totals omit a side with nothing to count', async () => {
  const edit = { ...source('edit'), kind: 'tool-use', toolUseId: 'call-edit', toolName: 'Edit', toolFamily: 'edit', input: { file_path: '/repo/loader.ts' }, status: 'success', agentCompletion: null,
    result: { content: 'ok', isError: false, diff: { filePath: '/repo/loader.ts', hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2, lines: ['+a', '+b'] }] } } } as unknown as NestedTranscriptRow
  const tree = await harness.mount(view([user, edit], true))
  const diff = tree.container.querySelector('.focused-step-head .focused-diff')
  expect(diff?.textContent).toBe('+2')
})

test('a failure inside a still-running agent stays on its child call', async () => {
  const child = { ...source('child'), parentToolUseId: 'call-agent', kind: 'tool-use', toolUseId: 'child-1', toolName: 'Bash', toolFamily: 'bash',
    input: { command: 'bun test' }, status: 'error', agentCompletion: null, result: { content: '1 fail', isError: true, diff: null } } as NestedTranscriptRow
  const agent = { ...source('agent'), kind: 'tool-use', toolUseId: 'call-agent', toolName: 'Agent', toolFamily: 'agent',
    input: { description: 'Check the loader' }, status: 'pending', agentCompletion: null, result: null, children: [child] } as unknown as NestedTranscriptRow
  const tree = await harness.mount(view([user, agent], true))
  expect(tree.container.querySelector('.focused-step-head .focused-fail-note')).toBeNull()
  expect(tree.container.querySelector('.focused-fold-head .focused-fail-note')).toBeNull()
  expect(tree.container.querySelector('.focused-call-row .focused-meta')?.textContent).toBe('Failed')
})

test('reasoning stops reading as live once the answer has started outside the work', async () => {
  const answer = { ...text('answer', 'The loader is fixed.'), phase: 'final_answer' } as NestedTranscriptRow
  const tree = await harness.mount(view([user, thinking], true))
  expect(tree.container.querySelector('.focused-reasoning')?.hasAttribute('data-live')).toBe(true)
  await tree.render(view([user, thinking, answer], true))
  expect(tree.container.querySelector('.focused-reasoning')?.hasAttribute('data-live')).toBe(false)
})

test('settled reasoning made only of titles takes the faint tone marker', async () => {
  const tree = await harness.mount(view(work, true))
  expect(tree.container.querySelector('.focused-reasoning')?.hasAttribute('data-title-only')).toBe(true)
})

test('opening a finished turn cascades its parts, except under reduced motion', async () => {
  const original = globalThis.matchMedia
  try {
    const tree = await harness.mount(view(complete))
    await click(tree.container.querySelector('.focused-fold-head'))
    expect(tree.container.querySelector('.focused-turn-body')?.hasAttribute('data-cascade')).toBe(true)
    await tree.unmount()
    globalThis.matchMedia = ((query: string) => ({ matches: query.includes('reduce') })) as unknown as typeof matchMedia
    const reduced = await harness.mount(view(complete))
    await click(reduced.container.querySelector('.focused-fold-head'))
    expect(reduced.container.querySelector('.focused-turn-body')?.hasAttribute('data-cascade')).toBe(false)
  } finally { globalThis.matchMedia = original }
})

const image = (status: 'pending' | 'success'): NestedTranscriptRow => ({ ...source('image'), kind: 'tool-use', toolUseId: 'image-1', toolName: 'GenerateImage', toolFamily: 'imagegen',
  input: { prompt: 'A neon city portrait' }, status, agentCompletion: null,
  result: status === 'pending' ? null : { content: 'Saved image', isError: false, diff: null,
    generatedImage: { filePath: '/tmp/portrait.png', model: 'gpt-image-1', size: '1024x1024', outputFormat: 'png', bytes: 4, preview: { mediaType: 'image/png', data: 'AAAA' } } } })

for (const lifecycle of ['blocking', 'nonblocking'] as const) test(`${lifecycle} answers stay with their original question as work continues and history is restored`, async () => {
  const question = { question: 'Go ahead with the four fixes?', options: [], multiSelect: false }
  const answer = 'Implement the four fixes'
  const note = 'Leave the asset workflow unchanged'
  const frame = (message: unknown): ServerFrame => ({
    kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'focused-test',
    event: { type: 'message', message: message as never },
  })
  const ask = frame({ type: 'assistant', uuid: 'ask-source', session_id: 'engine', parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ask', name: 'AskUserQuestion', input: { questions: [question] } }] } })
  const answered = frame({ type: 'user', uuid: 'ask-result', session_id: 'engine', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ask', content: lifecycle === 'blocking' ? 'User has answered your questions.' : 'Question shown to the user. No answer yet; it will arrive as a separate message.' }] },
    tool_use_result: lifecycle === 'blocking'
      ? { questions: [question], answers: { [question.question]: answer }, annotations: { [question.question]: { notes: note } } }
      : { questions: [question], shown: true } })
  const continuation = frame({ type: 'assistant', uuid: 'continuation', session_id: 'engine', parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'text', text: 'I will implement the fixes now.' }, { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/repo/file.ts' } }] } })
  const frames: ServerFrame[] = [{
    kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 'focused-test', engineSessionId: 'engine',
    payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: false, activeTurn: true, abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] },
  }, ask]
  const rows = (resolved = false) => {
    const projected = selectNestedTranscriptRows(projectServerFrames(createTranscriptState(), frames), 'focused-test')
    return lifecycle === 'blocking' ? projected : projectQuestionLifecycles(projected, resolved ? {
      pending: [], resolved: [{ ...question, toolUseId: 'ask', sourceMessageUuid: 'ask-source', questionIndex: 0, state: 'answered', answer, notes: note }],
    } : { pending: [{ ...question, toolUseId: 'ask', sourceMessageUuid: 'ask-source', questionIndex: 0 }], resolved: [] })
  }
  const store = createToolCardExpansionStore()
  const render = (resolved: boolean, live = true, mode: TranscriptMode = 'focused') => view(rows(resolved), live, false, mode, store)
  const tree = await harness.mount(render(false))
  await click(tree.container.querySelector('.focused-step-head'))
  const originalStep = tree.container.querySelector('.focused-step')!
  const checkAnswer = () => {
    expect(tree.container.querySelector('.focused-image-preview') === null).toBe(true)
    const body = tree.container.querySelector('.focused-step-body')!
    expect(body.textContent).toContain(question.question)
    expect(body.textContent).toContain(answer)
    expect(body.textContent).toContain(note)
    expect(originalStep.contains(body)).toBe(true)
  }
  frames.push(answered)
  await tree.render(render(true))
  checkAnswer()
  frames.push(continuation)
  await tree.render(render(true))
  checkAnswer()
  const update = tree.container.querySelector('[data-focused-update]')!
  expect(originalStep.compareDocumentPosition(update) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  // A fresh mount reprojects saved frames, without relying on live component state.
  await tree.unmount()
  const restored = await harness.mount(render(true, false))
  const restoredStep = restored.container.querySelector('.focused-step')!
  expect(restoredStep.querySelector('.focused-step-body')?.textContent).toContain(note)
  expect(restoredStep.compareDocumentPosition(restored.container.querySelector('[data-focused-update]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(restored.container.querySelector('.focused-image-preview') === null).toBe(true)
  await restored.render(render(true, false, 'full'))
  expect(restored.container.textContent?.split(answer)).toHaveLength(2)
  await restored.render(render(true, false))
  expect(restored.container.querySelector('.focused-step-body')?.textContent).toContain(note)
  expect(restored.container.querySelector('.focused-image-preview') === null).toBe(true)
})

test('a finished generated image stays visible when work folds and is shown only once', async () => {
  const done = [user, text('update-1', 'I will make the image.'), image('success'), text('answer', 'Here is the portrait.'), result]
  const tree = await harness.mount(view(done))
  expect(tree.container.querySelector('.focused-fold-head')?.getAttribute('aria-expanded')).toBe('false')
  const previews = () => [...tree.container.querySelectorAll('img[alt="Generated image"]')]
  expect(previews()).toHaveLength(1)
  const preview = previews()[0]!
  expect(preview.closest('[inert]')).toBeNull()
  expect(tree.container.querySelector('[data-focused-update]')).toBeNull()
  await click(tree.container.querySelector('.focused-fold-head'))
  const step = tree.container.querySelector('.focused-step-head')!
  expect(step.textContent).toContain('A neon city portrait')
  await click(step)
  expect(previews()).toEqual([preview])
  await click(tree.container.querySelector('.focused-fold-head'))
  expect(previews()).toEqual([preview])
  expect(preview.closest('[inert]')).toBeNull()
})

test('a live generated image appears at its step and stays there as more work arrives', async () => {
  const store = createToolCardExpansionStore()
  const intro = text('intro', 'I will make the image.')
  const finished = image('success')
  const render = (rows: NestedTranscriptRow[]) => view([user, intro, ...rows], true, false, 'focused', store)
  const tree = await harness.mount(render([image('pending')]))
  const previews = () => [...tree.container.querySelectorAll('img[alt="Generated image"]')]
  expect(previews()).toHaveLength(0)
  await tree.render(render([finished]))
  expect(tree.container.querySelector('.focused-step-head')?.getAttribute('aria-expanded')).toBe('false')
  expect(previews()).toHaveLength(1)
  const first = previews()[0]!
  const second = { ...finished, ...source('image-2'), toolUseId: 'image-2' }
  await tree.render(render([finished, thinking, tool, text('update-2', 'The checks passed.'), second]))
  expect(previews()).toHaveLength(2)
  expect(previews()[0]).toBe(first)
  const follows = (a: Element, b: Element) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
  const steps = tree.container.querySelectorAll('.focused-step-head')
  expect(steps[1]?.textContent).toContain('Ran bun test src/loader')
  expect(follows(first, steps[1]!)).toBeTruthy()
  const update = tree.container.querySelectorAll('[data-focused-update]')[1]!
  expect(follows(first, update)).toBeTruthy()
  expect(follows(update, previews()[1]!)).toBeTruthy()
})

const computer = (id: string, title: string, status: 'success' | 'pending', image = false): NestedTranscriptRow => ({
  ...source(id), kind: 'tool-use', toolUseId: id, toolName: 'mcp__codex-computer-use__js', toolFamily: 'computer',
  input: { code: 'await safari.click(451)', title }, status, agentCompletion: null,
  result: status === 'pending' ? null : { content: '', isError: false, diff: null, ...(image ? { images: [{ mediaType: 'image/png' as const, data: 'iVBORw0KGgo=' }] } : {}) },
})

test('computer steps read as their own titles, with the latest screenshot under the closed step', async () => {
  const live = [user, computer('cu-1', 'Opening the order page', 'success', true), computer('cu-2', 'Checking the banner', 'pending')]
  const tree = await harness.mount(view(live, true))
  const step = tree.container.querySelector('.focused-step-head')!
  expect(step.textContent).toContain('⌖')
  expect(step.textContent).toContain('Used 1 computer step')
  const calls = [...tree.container.querySelectorAll('.focused-call-row')].map(row => row.textContent ?? '')
  expect(calls.some(line => line.includes('Opening the order page'))).toBe(true)
  expect(calls.some(line => line.includes('Checking the banner'))).toBe(true)
  expect(calls.every(line => !/Us(ed|ing) /.test(line))).toBe(true)
  expect(tree.container.querySelector('.focused-shot img')).not.toBeNull()

  await tree.render(view([user, computer('cu-1', 'Opening the order page', 'success', true), text('answer', 'Done.'), result], false))
  await click(tree.container.querySelector('.focused-fold-head'))
  const named = tree.container.querySelector('.focused-step-head')!
  expect(named.textContent).toContain('Opening the order page')
  expect(named.textContent).not.toContain('Used Opening')
  await click(tree.container.querySelector('.focused-shot'))
  expect(tree.container.querySelector('.focused-step-head')?.getAttribute('aria-expanded')).toBe('true')
  expect(tree.container.querySelector('.focused-shot')).toBeNull()
})

test('a finished turn boxes the files it changed under the answer, and each opens in the file pane', async () => {
  const edits = Array.from({ length: 9 }, (_, index) => ({ ...source(`edit-${index}`), kind: 'tool-use', toolUseId: `edit-${index}`, toolName: 'Edit', toolFamily: 'edit',
    input: { file_path: `/repo/part-${index}.ts` }, status: 'success', agentCompletion: null,
    result: { content: 'ok', isError: false, diff: { filePath: `/repo/part-${index}.ts`, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+a', '-b'] }] } } }) as unknown as NestedTranscriptRow)
  const opened: string[] = []
  const opener = (async (_session: string, path: string) => { opened.push(path); return { ok: true } }) as never
  const render = (rows: NestedTranscriptRow[], live: boolean) => <FilePaneContext.Provider value={opener}>{view(rows, live)}</FilePaneContext.Provider>
  const tree = await harness.mount(render([user, ...edits], true))
  expect(tree.container.querySelector('.focused-files')).toBeNull()
  await tree.unmount()
  const done = await harness.mount(render([user, ...edits, text('answer', 'Done.'), result], false))
  expect(done.container.querySelector('.focused-fold-head')?.getAttribute('aria-expanded')).toBe('false')
  expect(done.container.querySelector('.focused-fold-head')?.textContent).toBe('Edited 9 files 1m 44s')
  const box = done.container.querySelector<HTMLElement>('.focused-files')!
  const entries = [...done.container.querySelectorAll('[data-transcript-entry]')]
  expect(entries[entries.findIndex(entry => entry.contains(box)) - 1]?.textContent).toContain('Done.')
  const head = box.querySelector<HTMLElement>('.focused-files-head')!
  const files = () => [...box.querySelectorAll<HTMLElement>('.focused-file')]
  expect(head.textContent).toBe('part-0.ts, part-1.tsand 7 more+9−9')
  expect(files()).toHaveLength(0)
  await click(head)
  expect(head.getAttribute('aria-expanded')).toBe('true')
  expect(head.textContent).toBe('9 files+9−9')
  expect(files().map(file => file.textContent)).toEqual(Array.from({ length: 9 }, (_, index) => `part-${index}.ts+1−1`))
  await click(files()[1]!)
  expect(opened).toEqual(['/repo/part-1.ts'])
})

test('a refused step leads with its shield instead of a tool icon', async () => {
  const refused = { ...tool, status: 'error', result: { content: 'Denied', isError: true, diff: null }, autoModeReview: { outcome: 'blocked', reason: 'Deletes build output', startedAt: 0, completedAt: 1 } } as unknown as NestedTranscriptRow
  const tree = await harness.mount(view([user, refused, text('answer', 'Skipped.'), result]))
  await click(tree.container.querySelector('.focused-fold-head'))
  const head = tree.container.querySelector('.focused-step-head')!
  expect(head.querySelectorAll('.auto-mode-review')).toHaveLength(1)
  expect(head.querySelector('.focused-step-gutter .auto-mode-review')).not.toBeNull()
  expect(head.querySelector('.focused-step-gutter')?.hasAttribute('aria-hidden')).toBe(false)
  expect(head.querySelector('[data-script-icon]')).toBeNull()
})

test('a step opened while working stays open when the finished turn separates its Scripts', async () => {
  const script = (id: string, description: string) => ({ ...source(id), kind: 'tool-use', toolUseId: id, toolName: 'REPL', toolFamily: 'other', input: { description, code: '1' }, status: 'success', agentCompletion: null,
    result: { content: '', isError: false, diff: null, codeMode: { kind: 'code-mode', cellId: id, generation: 'g', description, code: '1', status: 'completed', output: '', calls: [], changedFiles: [] } } }) as unknown as NestedTranscriptRow
  const store = createToolCardExpansionStore()
  const rows = [user, tool, script('one', 'Inspect loader'), script('two', 'Verify fix')]
  const tree = await harness.mount(view(rows, true, false, 'focused', store))
  await click(tree.container.querySelector('.focused-step-head'))
  await tree.render(view([...rows, text('answer', 'Fixed.'), result], false, false, 'focused', store))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 560)) })
  const heads = () => [...tree.container.querySelectorAll<HTMLElement>('.focused-step-head')]
  expect(heads().map(head => head.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true'])
  // From here each is its own step.
  await click(heads()[0]!)
  expect(heads().map(head => head.getAttribute('aria-expanded'))).toEqual(['false', 'true', 'true'])
})

test('one changed file needs no fold, and files in different folders name them', async () => {
  const edit = (path: string) => ({ ...source(path), kind: 'tool-use', toolUseId: path, toolName: 'Edit', toolFamily: 'edit', input: { file_path: path }, status: 'success', agentCompletion: null,
    result: { content: 'ok', isError: false, diff: { filePath: path, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+a'] }] } } }) as unknown as NestedTranscriptRow
  const one = await harness.mount(view([user, edit('/repo/a/index.ts'), text('answer', 'Done.'), result]))
  expect(one.container.querySelector('.focused-files-head')).toBeNull()
  expect(one.container.querySelector('.focused-files')?.textContent).toBe('index.ts/repo/a+1')
  await one.unmount()
  const tree = await harness.mount(view([user, edit('/repo/a/index.ts'), edit('/repo/b/index.ts'), text('answer', 'Done.'), result]))
  const head = tree.container.querySelector('.focused-files-head')!
  expect(head.textContent).toBe('a/index.ts, b/index.ts+2')
  await click(head)
  expect([...tree.container.querySelectorAll('.focused-file')].map(file => file.textContent)).toEqual(['index.ts/repo/a+1', 'index.ts/repo/b+1'])
})
